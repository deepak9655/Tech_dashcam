import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import net from 'node:net';
import type { GatewayConfig } from '../config';
import { bus } from '../bus';
import { Logger } from '../util/logger';

const log = new Logger('tunnel');

/** URL patterns exposed by the supported tunnel providers. */
const URL_PATTERNS: RegExp[] = [
  /https?:\/\/[a-z0-9-]+\.[a-z0-9.-]*(?:ngrok-free\.app|ngrok\.io|ngrok\.app)[^\s]*/i,
  /https?:\/\/[a-z0-9-]+\.(?:playit\.gg|cloudflare|trycloudflare\.com)[^\s]*/i,
  /tcp:\/\/[^\s]+/i,
  /[a-z0-9-]+\.trycloudflare\.com[^\s]*/i,
];

export interface TunnelStatus {
  mode: GatewayConfig['tunnelMode'];
  status: 'disabled' | 'starting' | 'running' | 'error' | 'stopped';
  url: string | null;
  /** host:port the dashcam should be configured with (TCP 808 tunnel). */
  tcpEndpoint: string | null;
  detail?: string;
  startedAt?: number;
}

/**
 * Wraps `playit`, `ngrok` or `cloudflared` so a dashcam on a 4G SIM can reach
 * the gateway even behind CGNAT.  Only TCP works for JT/T 808, which is why the
 * default commands force `tcp <port>`; the HTTP tunnel is optional and used for
 * the pairing QR / REST API when the phone is off-LAN.
 */
export class TunnelManager {
  private proc: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private restartTimer?: NodeJS.Timeout;
  private stopping = false;
  private retryAttempt = 0;
  status: TunnelStatus;

  constructor(private readonly config: GatewayConfig) {
    this.status = {
      mode: config.tunnelMode,
      status: config.tunnelMode === 'none' ? 'disabled' : 'stopped',
      url: null,
      tcpEndpoint: null,
    };
  }

  private command(): string[] | null {
    if (this.config.tunnelCommand) return this.config.tunnelCommand.split(/\s+/).filter(Boolean);
    switch (this.config.tunnelMode) {
      case 'playit':
        return ['playit', '--tcp', `127.0.0.1:${this.config.jt808Port}`];
      case 'ngrok':
        return ['ngrok', 'tcp', String(this.config.jt808Port), '--log', 'stdout'];
      case 'cloudflared':
        // Quick tunnels are HTTP only; TCP needs a named tunnel in config.yml.
        return ['cloudflared', 'tunnel', '--url', `tcp://localhost:${this.config.jt808Port}`, '--no-autoupdate'];
      default:
        return null;
    }
  }

  start(): void {
    this.stopping = false;
    if (this.proc) return;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const argv = this.command();
    if (!argv) {
      this.update({ status: 'disabled', mode: 'none', detail: 'no tunnel configured' });
      return;
    }
    this.update({ status: 'starting', mode: this.config.tunnelMode, detail: argv.join(' '), startedAt: Date.now() });
    log.info(`starting tunnel: ${argv.join(' ')}`);
    try {
      const [cmd, ...args] = argv as [string, ...string[]];
      this.proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      this.update({ status: 'error', detail: (err as Error).message });
      return;
    }
    const proc = this.proc;
    if (!proc) return;
    proc.stdout.on('data', (d: Buffer) => this.scan(d.toString()));
    proc.stderr.on('data', (d: Buffer) => this.scan(d.toString()));
    proc.on('exit', (code) => {
      log.warn(`tunnel exited with code ${code}`);
      this.proc = null;
      if (this.stopping) return;
      this.update({ status: 'error', detail: `exit code ${code}` });
      this.scheduleRestart();
    });
    proc.on('error', (err) => {
      this.update({ status: 'error', detail: `spawn failed: ${err.message}` });
      log.error(`tunnel spawn failed: ${err.message}. Install the provider CLI or set TUNNEL_COMMAND.`);
      this.proc = null;
      this.scheduleRestart();
    });
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) return;
    // Fast recovery for transient WAN drops, with a cap so a missing CLI or
    // disabled account does not create a tight crash/restart loop.
    const delay = Math.min(60_000, 5_000 * 2 ** Math.min(this.retryAttempt, 4));
    this.retryAttempt += 1;
    log.info(`retrying tunnel in ${Math.round(delay / 1000)}s`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.start();
    }, delay);
    this.restartTimer.unref();
  }

  private scan(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = URL_PATTERNS.map((re) => line.match(re)?.[0]).find(Boolean);
      if (match) {
        const endpoint = this.normalize(match);
        if (endpoint) {
          this.retryAttempt = 0;
          this.update({ status: 'running', url: endpoint.url, tcpEndpoint: endpoint.tcp });
          log.info(`tunnel up: ${endpoint.url} (TCP ${endpoint.tcp})`);
        }
      }
      if (/ERR|error|failed/i.test(line) && !this.status.url) {
        this.update({ detail: line.trim().slice(0, 300) });
      }
      log.debug(line.trim().slice(0, 240));
    }
  }

  /** Normalise provider output into an HTTP url + a `host:port` TCP endpoint. */
  private normalize(raw: string): { url: string; tcp: string | null } | null {
    const cleaned = raw.replace(/^tcp:\/\//i, '').replace(/\/$/, '');
    if (/^https?:/i.test(raw)) {
      const u = new URL(raw);
      return { url: raw, tcp: u.port ? `${u.hostname}:${u.port}` : null };
    }
    // playit prints `xxx.playit.gg:12345`
    const m = cleaned.match(/^([a-z0-9.-]+):(\d{2,5})$/i);
    if (m) return { url: `tcp://${m[1]}:${m[2]}`, tcp: `${m[1]}:${m[2]}` };
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleaned)) return { url: `https://${cleaned}`, tcp: null };
    return null;
  }

  private update(patch: Partial<TunnelStatus>): void {
    this.status = { ...this.status, ...patch };
    bus.emit('tunnel:changed', { url: this.status.url });
  }

  stop(): void {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.proc?.kill();
    this.proc = null;
    this.update({ status: 'stopped' });
  }

  /** Probe whether the JT/T 808 port is reachable through the tunnel domain. */
  async verify(endpoint: string, timeoutMs = 4000): Promise<boolean> {
    const [host, portRaw] = endpoint.split(':');
    if (!host || !portRaw) return false;
    return new Promise((resolve) => {
      const sock = net.connect({ host, port: Number(portRaw), timeout: timeoutMs });
      const done = (ok: boolean) => {
        sock.destroy();
        resolve(ok);
      };
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    });
  }
}
