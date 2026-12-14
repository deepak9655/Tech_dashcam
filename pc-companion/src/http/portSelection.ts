/**
 * Choosing the dashboard port at startup.
 *
 * "Port 3000 is already in use" is the most common thing that stops a
 * double-clicked FleetCam from working, and until now the only cure was an
 * environment variable — which is exactly the command-prompt knowledge the
 * installed app is supposed to remove. Three situations look identical to a
 * failed `listen` and must be told apart before reacting:
 *
 *  1. **FleetCam is already running** — the app that holds the port answers
 *     `/health` with our own marker. The right behaviour is not a second
 *     gateway (it would fight over the JT/T ports), it is to *reveal the
 *     running one*: open the window on it and exit quietly. The user's mental
 *     model is "my click didn't work", not "port collision".
 *  2. **Some unrelated program holds the port** — a corporate agent, a dev
 *     server, another product on 3000. FleetCam must still start; it just picks
 *     the next free port and tells the operator which one it got.
 *  3. **Something else is wrong** (permission denied, no network) — report it.
 *
 * A short bounded search keeps the chosen port predictable: 3000..3010, then a
 * wider fallback. Picking a *random* ephemeral port would break firewall rules
 * and the saved dashboard URL, so the search is deliberately near the default.
 */
import net from 'node:net';

export type PortOwner =
  | { kind: 'free' }
  | { kind: 'fleetcam'; dataDir?: string }
  | { kind: 'other' }
  | { kind: 'unavailable'; code?: string; message: string };

export interface PortProbeOptions {
  /** Host to probe on; matches what the server will bind. */
  host?: string;
  /** How long to wait for `/health` before calling the owner "other". */
  fetchTimeoutMs?: number;
  /** Injectable fetch, so tests can simulate every owner without sockets. */
  fetchImpl?: typeof fetch;
}

/** Can a port be bound right now on this host? */
export function canBind(port: number, host = '0.0.0.0'): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => {
      probe.close(() => resolve(true));
    });
  });
}

/** Parse a `/health` JSON body into an owner verdict. Exported for tests. */
export function classifyHealth(body: unknown): PortOwner {
  if (typeof body !== 'object' || body === null) return { kind: 'other' };
  const record = body as Record<string, unknown>;
  if (record.app === 'fleetcam-companion') {
    return {
      kind: 'fleetcam',
      dataDir: typeof record.dataDir === 'string' ? record.dataDir : undefined,
    };
  }
  return { kind: 'other' };
}

/**
 * Work out who holds a port, or that it is free.
 *
 * Order matters and is cheapest-first: a bind attempt settles "free" without
 * any HTTP traffic, which is the overwhelmingly common case.
 */
export async function probePort(port: number, opts: PortProbeOptions = {}): Promise<PortOwner> {
  const host = opts.host ?? '0.0.0.0';
  if (await canBind(port, host)) return { kind: 'free' };

  const fetchImpl = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.fetchTimeoutMs ?? 1500);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/health`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { kind: 'other' };
    const body: unknown = await res.json();
    return classifyHealth(body);
  } catch {
    // Bound, but not speaking our health endpoint: another product.
    return { kind: 'other' };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The ordered list of ports to try, starting at the configured one.
 *
 * Kept a pure function so the search policy is testable and so the banner can
 * explain what was tried.
 */
export function portCandidates(preferred: number, extra = 10, fallbackSpan = 0): number[] {
  const ports: number[] = [];
  for (let i = 0; i <= extra; i++) ports.push(preferred + i);
  // Beyond the narrow window, allow a much wider search if the caller wants one
  // (used as a last resort on machines with a lot of software on 3000-range).
  if (fallbackSpan > 0) {
    for (let i = extra + 1; i <= extra + fallbackSpan; i++) ports.push(preferred + i);
  }
  return ports.filter((p) => p > 0 && p <= 65535);
}

export interface SelectionResult {
  /** Port the gateway should bind. */
  port: number;
  /** True when the configured port was not used. */
  changed: boolean;
  /** Set when another FleetCam instance already owns the configured port. */
  existing?: { url: string; dataDir?: string };
  /** Ports that were skipped because another program held them. */
  skipped: number[];
  /** Reason the search gave up, when it did. */
  error?: string;
}

export interface SelectionOptions {
  preferred: number;
  /**
   * If true, an already-running FleetCam on the preferred port is reported as
   * `existing` instead of falling through to another port. This is what makes a
   * second double-click reveal the first window rather than start a rival
   * gateway.
   */
  detectExisting?: boolean;
  probe?: (port: number) => Promise<PortOwner>;
  extra?: number;
  fallbackSpan?: number;
}

/**
 * Pick the dashboard port, distinguishing "already running" from "taken".
 *
 * Note the asymmetry: only the *preferred* port is checked for an existing
 * FleetCam. A running instance on a fallback port is still just "taken" —
 * otherwise a stale instance on 3001 would hijack a deliberate HTTP_PORT=3001.
 */
export async function selectPort(opts: SelectionOptions): Promise<SelectionResult> {
  const probe = opts.probe ?? ((p: number) => probePort(p));
  const candidates = portCandidates(opts.preferred, opts.extra ?? 10, opts.fallbackSpan ?? 0);
  const skipped: number[] = [];

  for (const port of candidates) {
    const owner = await probe(port);
    if (owner.kind === 'free') {
      return {
        port,
        changed: port !== opts.preferred,
        skipped,
      };
    }
    if (owner.kind === 'fleetcam' && port === opts.preferred && opts.detectExisting !== false) {
      return {
        port,
        changed: false,
        existing: { url: `http://localhost:${port}`, dataDir: owner.dataDir },
        skipped,
      };
    }
    if (owner.kind === 'unavailable') {
      return {
        port: opts.preferred,
        changed: false,
        skipped,
        error: owner.message,
      };
    }
    skipped.push(port);
  }

  return {
    port: opts.preferred,
    changed: false,
    skipped,
    error: `every port from ${opts.preferred} to ${candidates[candidates.length - 1]} is in use`,
  };
}

/** Shape we need from an http.Server; kept loose so this stays unit-testable. */
export interface BindableServer {
  listen(port: number, host: string, cb: () => void): void;
  once(event: 'error', cb: (err: NodeJS.ErrnoException) => void): void;
  removeListener(event: 'error', cb: (err: NodeJS.ErrnoException) => void): void;
  close(cb?: () => void): void;
}

export interface BindResult {
  port: number;
  changed: boolean;
  existing?: { url: string; dataDir?: string };
  skipped: number[];
  error?: string;
}

/**
 * Bind the dashboard server, falling back to the next free port when another
 * *program* holds the preferred one.
 *
 * This is deliberately listen-first rather than probe-then-bind: probing and
 * then binding is a TOCTOU race (the port can be taken in between, which is the
 * same class of bug that made the smoke harness flaky before). Here the bind
 * attempt is the decision, and the probe only runs to explain a failure.
 */
export async function bindWithFallback(
  server: BindableServer,
  opts: {
    preferred: number;
    host?: string;
    extra?: number;
    probe?: (port: number) => Promise<PortOwner>;
    /** Called for each port that could not be used, for logging. */
    onSkip?: (port: number, owner: PortOwner) => void;
    /** When false, never treat an existing FleetCam as "already running". */
    detectExisting?: boolean;
  },
): Promise<BindResult> {
  const host = opts.host ?? '0.0.0.0';
  const probe = opts.probe ?? ((p: number) => probePort(p, { host }));
  const candidates = portCandidates(opts.preferred, opts.extra ?? 10);
  const skipped: number[] = [];

  for (const port of candidates) {
    const attempt = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('error', onError);
        resolve(err);
      };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        resolve(null);
      });
    });

    if (attempt === null) {
      return { port, changed: port !== opts.preferred, skipped };
    }

    // Only "someone else has it" is worth trying the next port for. EACCES or
    // anything else is a real problem with a real fix; report it immediately.
    if (attempt.code !== 'EADDRINUSE') {
      return { port, changed: false, skipped, error: attempt.message };
    }

    const owner = await probe(port);
    opts.onSkip?.(port, owner);

    if (owner.kind === 'fleetcam' && port === opts.preferred && opts.detectExisting !== false) {
      return {
        port,
        changed: false,
        existing: { url: `http://localhost:${port}`, dataDir: owner.dataDir },
        skipped,
      };
    }
    skipped.push(port);
  }

  return {
    port: opts.preferred,
    changed: false,
    skipped,
    error: `every port from ${opts.preferred} to ${candidates[candidates.length - 1]} is in use`,
  };
}
