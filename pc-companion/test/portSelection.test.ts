/**
 * "Port 3000 is already in use" is the single most likely reason a freshly
 * installed FleetCam does not open, so the behaviour around it is pinned here:
 * who holds the port, and what the app does about it.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import {
  bindWithFallback,
  canBind,
  classifyHealth,
  portCandidates,
  selectPort,
  type BindableServer,
  type PortOwner,
} from '../src/http/portSelection';

test('health is classified by our own marker, not by "something answered"', () => {
  assert.deepEqual(classifyHealth({ ok: true, app: 'fleetcam-companion' }), {
    kind: 'fleetcam',
    dataDir: undefined,
  });
  assert.deepEqual(classifyHealth({ ok: true, app: 'fleetcam-companion', dataDir: '/var/fleetcam' }), {
    kind: 'fleetcam',
    dataDir: '/var/fleetcam',
  });
  // Any other server that happens to serve /health must NOT be mistaken for us.
  assert.equal(classifyHealth({ ok: true }).kind, 'other');
  assert.equal(classifyHealth({ status: 'ok' }).kind, 'other');
  assert.equal(classifyHealth('ok').kind, 'other');
  assert.equal(classifyHealth(null).kind, 'other');
});

test('port candidates stay near the configured port', () => {
  assert.deepEqual(portCandidates(3000, 3), [3000, 3001, 3002, 3003]);
  // A deliberate non-default port must be respected as the starting point.
  assert.equal(portCandidates(4321, 0)[0], 4321);
  // Bounds: never propose something unlistenable.
  assert.equal(portCandidates(65533, 5).at(-1), 65535);
});

test('a free port is used as-is', async () => {
  const result = await selectPort({ preferred: 3000, probe: async () => ({ kind: 'free' }) });
  assert.equal(result.port, 3000);
  assert.equal(result.changed, false);
  assert.equal(result.existing, undefined);
});

test('another program on the port moves FleetCam to the next free one', async () => {
  const owners: Record<number, PortOwner> = {
    3000: { kind: 'other' },
    3001: { kind: 'other' },
    3002: { kind: 'free' },
  };
  const result = await selectPort({ preferred: 3000, probe: async (p) => owners[p] ?? { kind: 'free' } });
  assert.equal(result.port, 3002);
  assert.equal(result.changed, true);
  assert.deepEqual(result.skipped, [3000, 3001]);
  assert.equal(result.existing, undefined);
});

test('a running FleetCam on the preferred port is reported, not port-skipped', async () => {
  const result = await selectPort({
    preferred: 3000,
    probe: async () => ({ kind: 'fleetcam', dataDir: 'C:/ProgramData/FleetCam' }),
  });
  // The caller opens THIS url rather than starting a second gateway.
  assert.equal(result.port, 3000);
  assert.equal(result.existing?.url, 'http://localhost:3000');
  assert.equal(result.existing?.dataDir, 'C:/ProgramData/FleetCam');
  assert.equal(result.changed, false);
});

test('a FleetCam on a fallback port does not hijack a deliberate HTTP_PORT', async () => {
  // If the operator asked for 3001 and a stale instance is on 3001, we must not
  // silently "activate" it: they asked for their own gateway.
  const result = await selectPort({
    preferred: 3001,
    detectExisting: false,
    probe: async (p) =>
      p === 3001 ? { kind: 'fleetcam', dataDir: '/x' } : { kind: 'free' },
  });
  assert.equal(result.port, 3002);
  assert.equal(result.changed, true);
  assert.equal(result.existing, undefined);
});

test('exhausting every candidate reports an actionable error', async () => {
  const result = await selectPort({
    preferred: 3000,
    extra: 2,
    probe: async () => ({ kind: 'other' }),
  });
  assert.ok(result.error, 'must explain why it failed');
  assert.match(result.error!, /3000 to 3002/);
  assert.deepEqual(result.skipped, [3000, 3001, 3002]);
});

test('an unavailable port (permissions etc.) is not silently skipped', async () => {
  const result = await selectPort({
    preferred: 80,
    probe: async () => ({ kind: 'unavailable', message: 'EACCES: permission denied' }),
  });
  assert.equal(result.error, 'EACCES: permission denied');
  assert.equal(result.port, 80);
  assert.deepEqual(result.skipped, []);
});

/** Minimal BindableServer backed by a real socket, for the bind-path tests. */
function realServer(): { server: BindableServer; close: () => void } {
  const sockets: net.Server[] = [];
  let errorListeners: Array<(err: NodeJS.ErrnoException) => void> = [];
  const server: BindableServer = {
    listen(port, host, cb) {
      const s = net.createServer();
      sockets.push(s);
      s.once('error', (err) => {
        // http.Server emits 'error' asynchronously; mirror that.
        setImmediate(() => errorListeners.slice().forEach((fn) => fn(err as NodeJS.ErrnoException)));
      });
      s.listen(port, host, cb);
    },
    once(_event, cb) {
      errorListeners.push(cb);
    },
    removeListener(_event, cb) {
      const i = errorListeners.indexOf(cb);
      if (i >= 0) errorListeners.splice(i, 1);
    },
    close(cb) {
      for (const s of sockets) s.close();
      cb?.();
    },
  };
  return { server, close: () => sockets.forEach((s) => s.close()) };
}

test('bindWithFallback: takes the next free port when another program holds the first', async () => {
  // Occupy a real port, then ask to bind it and its neighbours.
  const blocker = net.createServer();
  const blockedPort = await new Promise<number>((resolve) => {
    blocker.listen(0, '0.0.0.0', () => {
      const addr = blocker.address() as net.AddressInfo;
      resolve(addr.port);
    });
  });

  const { server, close } = realServer();
  try {
    const result = await bindWithFallback(server, {
      preferred: blockedPort,
      host: '0.0.0.0',
      extra: 10,
      // The occupied port answers nothing useful, i.e. an unrelated program.
      probe: async (p) => (p === blockedPort ? { kind: 'other' } : { kind: 'free' }),
    });
    assert.ok(!result.error, result.error);
    assert.ok(result.port > blockedPort, `expected a port above ${blockedPort}, got ${result.port}`);
    assert.equal(result.changed, true);
    assert.deepEqual(result.skipped, [blockedPort]);
  } finally {
    close();
    blocker.close();
  }
});

test('bindWithFallback: reports an existing FleetCam instead of taking another port', async () => {
  const blocker = net.createServer();
  const port = await new Promise<number>((resolve) => {
    blocker.listen(0, '0.0.0.0', () => resolve((blocker.address() as net.AddressInfo).port));
  });
  const { server, close } = realServer();
  try {
    const result = await bindWithFallback(server, {
      preferred: port,
      host: '0.0.0.0',
      probe: async () => ({ kind: 'fleetcam', dataDir: '/data' }),
    });
    assert.equal(result.existing?.url, `http://localhost:${port}`);
    assert.equal(result.existing?.dataDir, '/data');
    assert.equal(result.port, port);
  } finally {
    close();
    blocker.close();
  }
});

test('bindWithFallback: does not retry on a non-EADDRINUSE error', async () => {
  // EACCES means "needs admin", not "try the next port": falling back would hide
  // the real problem and bind a port the firewall does not allow.
  let attempts = 0;
  let errorListener: ((err: NodeJS.ErrnoException) => void) | null = null;
  const server: BindableServer = {
    listen() {
      attempts++;
      const err = Object.assign(new Error('listen EACCES: permission denied'), { code: 'EACCES' });
      setImmediate(() => errorListener?.(err as NodeJS.ErrnoException));
    },
    once(_event, cb) {
      errorListener = cb;
    },
    removeListener() {
      errorListener = null;
    },
    close(cb) {
      cb?.();
    },
  };
  const result = await bindWithFallback(server, { preferred: 80, probe: async () => ({ kind: 'free' }) });
  assert.equal(attempts, 1, 'must not try other ports after a permission error');
  assert.equal(result.port, 80);
  assert.match(result.error ?? '', /EACCES/);
});

test('canBind reflects a real occupied socket', async () => {
  const blocker = net.createServer();
  const port = await new Promise<number>((resolve) => {
    blocker.listen(0, '0.0.0.0', () => resolve((blocker.address() as net.AddressInfo).port));
  });
  try {
    assert.equal(await canBind(port), false);
    // A freshly chosen port held by nobody is bindable.
    assert.equal(await canBind(port + 1), true);
  } finally {
    blocker.close();
  }
});
