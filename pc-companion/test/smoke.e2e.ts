/**
 * End-to-end smoke test: boots the real gateway on ephemeral ports, drives it
 * with the T98 simulator over actual TCP sockets, and asserts that
 * registration → auth → telemetry → media → playback → params all work.
 *
 *   npm run smoke
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config';
import { GatewayState } from '../src/state';
import { bus } from '../src/bus';
import { Jt808Server } from '../src/jt808Server';
import { Jt1078Server } from '../src/jt1078Server';
import { CommandService } from '../src/commands';
import { NetworkManager } from '../src/net/networkManager';
import { TunnelManager } from '../src/net/tunnelManager';
import { PairingService } from '../src/pairing/pairingService';
import { MediaMtxManager } from '../src/media/mediamtxManager';
import { MediaBridge } from '../src/media/mediaBridge';
import { Recorder } from '../src/media/recorder';
import { buildApi } from '../src/http/api';
import { WsHub } from '../src/http/wsHub';
import { T98Simulator } from '../src/tools/deviceSimulator';

const COLORS = { ok: '\x1b[32m', bad: '\x1b[31m', dim: '\x1b[90m', reset: '\x1b[0m' };
let passed = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++;
    console.log(`${COLORS.ok}  ✓${COLORS.reset} ${name}`);
  } else {
    console.log(`${COLORS.bad}  ✗${COLORS.reset} ${name} ${detail}`);
    process.exitCode = 1;
  }
}

/**
 * Ask the OS for a port by binding, and keep it bound.
 *
 * The naive version (listen on 0, read the port, close) is a time-of-check /
 * time-of-use race: once released, the kernel may hand the same ephemeral port
 * to a concurrent connect() — the simulator dials out constantly — and the later
 * listen() dies with EADDRINUSE. That is how a main-branch run went red on Linux
 * while the identical commit was green on the PR.
 *
 * Holding the socket until the caller needs the port shrinks the window to the
 * gap between close() and the real listen(), which is the best a test can do.
 * The HTTP/WS port is different: it is handed straight to express, so no release
 * is needed at all.
 */
async function holdPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    release: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}


function get(port: number, pathname: string): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(body) as Record<string, unknown> });
        } catch {
          resolve({ status: res.statusCode ?? 0, json: {} });
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
  });
}

function post(port: number, pathname: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } },
      (res) => {
        let out = '';
        res.on('data', (d: Buffer) => (out += d.toString()));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(out) as Record<string, unknown> });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: {} });
          }
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('timeout')));
    req.end(data);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 8000, everyMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(everyMs);
  }
  return cond();
}

function subscribeWs(port: number): Promise<{ ws: WebSocket; events: Array<Record<string, unknown>> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const events: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => {
      try {
        events.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    });
    ws.on('open', () => resolve({ ws, events }));
    ws.on('error', reject);
  });
}

async function main(): Promise<void> {
  console.log(`\n${COLORS.dim}FleetCam gateway end-to-end smoke test${COLORS.reset}\n`);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetcam-smoke-'));

  // Hold each port until the moment it is bound: releasing early lets the OS
  // reuse it and the real listen() then fails with EADDRINUSE.
  const httpHold = await holdPort();
  const jt808Hold = await holdPort();
  const jt1078Hold = await holdPort();
  const httpPort = httpHold.port;
  const jt808Port = jt808Hold.port;
  const jt1078Port = jt1078Hold.port;

  // Media ports are only advertised in the pairing payload; nothing in this
  // test binds them, so a plain probe is enough.
  const mediaPort = async (): Promise<number> => {
    const hold = await holdPort();
    await hold.release();
    return hold.port;
  };

  const config = loadConfig({
    httpPort,
    jt808Port,
    jt1078Port,
    rtspPort: await mediaPort(),
    webrtcPort: await mediaPort(),
    hlsPort: await mediaPort(),
    dataDir,
    mediamtxPath: path.join(dataDir, 'missing-mediamtx'),
    ffmpegPath: 'ffmpeg-not-installed',
    advertise: false,
    tunnelMode: 'none',
    authToken: 'SMOKE-TEST-TOKEN',
  });

  const state = new GatewayState(config, config.authToken);
  bus.on('telemetry', ({ terminalId, location }) => state.devices.get(terminalId) && (state.devices.get(terminalId)!.location = location));

  const network = new NetworkManager({
    serviceName: 'Smoke Companion',
    apiPort: httpPort,
    jt808Port,
    jt1078Port,
    webrtcPort: config.webrtcPort,
    advertise: false,
  });
  state.network = network.refresh();
  const tunnel = new TunnelManager(config);
  const pairing = new PairingService(config, network, tunnel);
  const mediamtx = new MediaMtxManager(config);
  const bridge = new MediaBridge(config, state);
  const recorder = new Recorder(config, state);
  const jt808 = new Jt808Server(config, state);
  const jt1078 = new Jt1078Server(config, state);
  const commands = new CommandService(config, state, jt808);
  bridge.start();

  // Released immediately before each bind.
  await jt808Hold.release();
  await jt808.listen(jt808Port);
  await jt1078Hold.release();
  await jt1078.listen(jt1078Port);

  const app = buildApi({ config, state, commands, pairing, jt808, jt1078, mediamtx, bridge, recorder, network, tunnel });
  const server = http.createServer(app);
  const wsHub = new WsHub(state, commands, pairing);
  wsHub.attach(server);
  await httpHold.release();
  await new Promise<void>((resolve) => server.listen(httpPort, '127.0.0.1', resolve));

  // ---- REST surface ----
  const health = await get(httpPort, '/health');
  check('GET /health responds ok', health.status === 200 && health.json.ok === true);

  // Onboarding is what a technician sees first, so it must be correct on a box
  // where the binaries are deliberately absent (this harness points at a
  // non-existent mediamtx/ffmpeg).
  const onboard = await get(httpPort, '/api/onboarding');
  const report = onboard.json.checklist as
    | { steps: Array<{ id: string; status: string; payload?: string }>; done: number; total: number; nextAction: { id: string } | null }
    | undefined;
  check('GET /api/onboarding returns a checklist', onboard.status === 200 && !!report && report.steps.length > 0);
  check('onboarding flags the missing media engine first', report?.nextAction?.id === 'media-engine');
  check(
    'onboarding hands over a ready-to-send SMS',
    report?.steps.find((s) => s.id === 'camera-address')?.payload?.startsWith('*TCP1#') === true,
  );
  check('onboarding progress never exceeds the total', !!report && report.done <= report.total);

  const pairingRes = await get(httpPort, '/api/pairing');
  const payload = pairingRes.json.payload as Record<string, unknown> | undefined;
  check('GET /api/pairing returns a QR + payload', typeof pairingRes.json.qr === 'string' && (pairingRes.json.qr as string).startsWith('data:image/png'));
  check('pairing payload carries ports', payload?.jt808Port === jt808Port && payload?.jt1078Port === jt1078Port);
  check('SMS template is *TCP1#host,port*', String((pairingRes.json.sms as Record<string, unknown>)?.tcpServer).startsWith('*TCP1#'));

  const qrPng = await new Promise<number>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: httpPort, path: '/api/pairing/qr.png' }, (res) => {
      check('GET /api/pairing/qr.png is a PNG', res.headers['content-type'] === 'image/png');
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    }).on('error', reject);
  });
  check('QR PNG served with 200', qrPng === 200);

  // ---- WebSocket ----
  const { ws, events } = await subscribeWs(httpPort);
  check('WebSocket hello + snapshot on connect', await waitFor(() => events.some((e) => e.type === 'snapshot'), 4000));

  // ---- Device lifecycle ----
  const sim = new T98Simulator({
    host: '127.0.0.1',
    port: jt808Port,
    mediaPort: jt1078Port,
    terminalId: '866402080570',
    heartbeatMs: 1000,
    gpsMs: 300,
    media: true,
    alarms: new Set<string>(),
    clipsPerChannel: 4,
  });
  sim.connect();

  const online = await waitFor(() => state.devices.get('866402080570')?.state === 'ONLINE', 10_000);
  check('device registers, authenticates and goes ONLINE', online);

  const dev = state.devices.get('866402080570');
  check('registration decoded manufacturer/model', dev?.manufacturer === 'BSJKJ' && dev?.model === 'T98-4G', JSON.stringify({ m: dev?.manufacturer, mo: dev?.model }));
  check('plate decoded from 0x0100', dev?.plate === 'SU32A9999', String(dev?.plate));
  check('auth token stored on session', dev?.token === 'SMOKE-TEST-TOKEN');

  const gotLocation = await waitFor(() => !!state.devices.get('866402080570')?.location, 6000);
  const loc = state.devices.get('866402080570')?.location;
  check('0x0200 telemetry decoded (lat/lon/speed)', gotLocation && Math.abs(loc!.latitude - 13.08) < 0.5 && Math.abs(loc!.longitude - 80.27) < 0.5 && loc!.speedKmh > 0, JSON.stringify({ lat: loc?.latitude, lon: loc?.longitude, spd: loc?.speedKmh }));
  check('ACC ignition state decoded', loc?.statusFlags.accOn === true);
  check('telemetry reached WebSocket clients', await waitFor(() => events.some((e) => e.event === 'telemetry'), 4000));

  const tel = await get(httpPort, '/api/telemetry');
  check('GET /api/telemetry mirrors device state', (tel.json.location as Record<string, unknown> | null)?.speedKmh !== undefined);

  // ---- Parameters (round-trip against the sim) ----
  const params = await jt808.queryParams('866402080570').catch((err: Error) => err);
  check('0x8104 → 0x0104 parameter round-trip', !(params instanceof Error) && (params as Record<string, unknown>).apn === 'internet', params instanceof Error ? params.message : JSON.stringify(params));

  const writeRes = await post(httpPort, '/api/params', { serverPort: 7808, lowVoltage: 23.2, heartbeatInterval: 30 });
  check('POST /api/params applies 0x8103', writeRes.json.ok === true && (writeRes.json.applied as string[]).length === 3);

  // ---- Media (1078) ----
  const mediaStart = await post(httpPort, '/api/stream/start', { quality: 'main' });
  check('POST /api/stream/start sends 0x9101', mediaStart.json.ok === true);

  const mediaUp = await waitFor(() => jt1078.describe().length > 0, 8000);
  check('device opens JT/T 1078 media sockets', mediaUp, JSON.stringify(jt1078.describe()));

  const framesSeen = await waitFor(() => state.stats.framesIn > 10, 8000);
  check('1078 frames demuxed into the bridge', framesSeen, `frames=${state.stats.framesIn}`);
  check('both channels detected', await waitFor(() => state.media.every((m) => m.frames > 0), 6000), JSON.stringify(state.media.map((m) => m.frames)));
  check('codec sniffed as H.265', state.media.some((m) => m.codec === 'h265'), JSON.stringify(state.media.map((m) => m.codec)));
  check('keyframe buffer available for snapshots', state.lastFrameFor(1) !== undefined);

  // ---- Resource list / playback ----
  const clips = await commands.listResources({ channel: 1, date: '2026-12-13' });
  check('0x9205 → 0x1205 returns SD clips', clips.items.length === 4, `got ${clips.items.length}`);
  check('clips carry sane sizes', clips.items.every((c) => c.fileSizeBytes > 1_000_000));

  const clipsRest = await get(httpPort, `/api/resources?channel=2&date=2026-12-13`);
  check('GET /api/resources works over REST', ((clipsRest.json.items as unknown[]) ?? []).length === 4);

  const playback = await post(httpPort, '/api/playback/start', { channel: 1, start: '2026-12-13T03:00:00Z', end: '2026-12-13T03:05:00Z' });
  check('POST /api/playback/start sends 0x9201', playback.json.ok === true);
  const pbControl = await post(httpPort, '/api/playback/control', { channel: 1, action: 'ff', speed: 4 });
  check('POST /api/playback/control sends 0x9202', pbControl.json.ok === true);

  // ---- WS command channel ----
  const ackPromise = new Promise<Record<string, unknown>>((resolve) => {
    const t = setInterval(() => {
      const ack = events.find((e) => e.type === 'ack' && e.id === 'smoke-1');
      if (ack) {
        clearInterval(t);
        resolve(ack);
      }
    }, 100);
  });
  ws.send(JSON.stringify({ type: 'command', id: 'smoke-1', action: 'device.diagnostics', payload: {} }));
  const ack = await Promise.race([ackPromise, sleep(8000).then(() => ({ type: 'timeout' }))]);
  check('WS command → ack (diagnostics)', ack.type === 'ack', JSON.stringify(ack));

  // ---- Errors are surfaced, not thrown ----
  const badAction = await new Promise<Record<string, unknown>>((resolve) => {
    const before = events.length;
    ws.send(JSON.stringify({ type: 'command', id: 'smoke-2', action: 'nope', payload: {} }));
    const t = setInterval(() => {
      const err = events.slice(before).find((e) => e.type === 'error' && e.id === 'smoke-2');
      if (err) {
        clearInterval(t);
        resolve(err);
      }
    }, 100);
    setTimeout(() => clearTimeout(t), 5000);
  });
  check('unknown WS action returns an error envelope', badAction.type === 'error');

  check('GET /api/media/health reports bridge state', (await get(httpPort, '/api/media/health')).json.ok === true);
  check('GET /api/network lists interfaces', (((await get(httpPort, '/api/network')).json.network as Record<string, unknown>)?.addresses as unknown[]).length > 0);

  // ---- Offline transition ----
  sim.stop();
  check('device marked OFFLINE when the socket drops', await waitFor(() => state.devices.get('866402080570')?.state === 'OFFLINE', 8000));

  ws.close();
  wsHub.close();
  bridge.stop();
  jt808.close();
  jt1078.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dataDir, { recursive: true, force: true });

  console.log(`\n${process.exitCode ? COLORS.bad : COLORS.ok}${passed} checks passed${COLORS.reset}\n`);
}

main().catch((err: Error) => {
  console.error(`${COLORS.bad}smoke test crashed: ${err.stack ?? err.message}${COLORS.reset}`);
  process.exit(1);
});
