import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { GatewayConfig } from '../config';
import { Logger } from '../util/logger';

const log = new Logger('mediamtx');

export interface MediaMtxStatus {
  state: 'stopped' | 'starting' | 'running' | 'missing' | 'error';
  pid?: number;
  binary: string;
  configPath: string;
  webrtc: string;
  hls: string;
  rtsp: string;
  error?: string;
  version?: string;
}

const WINDOWS_URL =
  'https://github.com/bluenviron/mediamtx/releases/latest/download/mediamtx_v1.11.3_windows_amd64.zip';

/**
 * Owns the embedded MediaMTX process.  We regenerate `mediamtx.yml` on every
 * start so ports/WebRTC ICE hosts always match the addresses the PC actually
 * has — this is what makes phone pairing work on hotpots where the PC IP
 * changes between sessions.
 */
export class MediaMtxManager {
  status: MediaMtxStatus;
  private proc: ChildProcess | null = null;
  private restartCount = 0;

  constructor(private readonly config: GatewayConfig) {
    this.status = {
      state: 'stopped',
      binary: config.mediamtxPath,
      configPath: this.configPath(),
      webrtc: `http://localhost:${config.webrtcPort}`,
      hls: `http://localhost:${config.hlsPort}`,
      rtsp: `rtsp://localhost:${config.rtspPort}`,
    };
  }

  private configPath(): string {
    return path.join(this.config.dataDir, 'mediamtx.yml');
  }

  /** Last observed state, for status surfaces that must not block on a ping. */
  currentState(): MediaMtxStatus {
    return this.status;
  }

  binaryExists(): boolean {
    return fs.existsSync(this.config.mediamtxPath);
  }

  /** Paths on cam1/cam2 are declared up-front so publishers/readers never race. */
  renderConfig(iceHosts: string[] = []): string {
    const hosts = iceHosts.length ? iceHosts : ['127.0.0.1'];
    return `# FleetCam Studio — generated ${new Date().toISOString()}
# Do not edit by hand: the gateway rewrites this file on every start.

logLevel: info
logDestinations: [stdout]

api: yes
apiAddress: 127.0.0.1:${this.config.mediaHttpPort}

rtsp: yes
rtspAddress: :${this.config.rtspPort}
rtspTransports: [tcp, udp]
rtpAddress: :8000
rtcpAddress: :8001

hls: yes
hlsAddress: :${this.config.hlsPort}
hlsAlwaysRemux: yes
hlsVariant: lowLatency
hlsSegmentDuration: 1s
hlsPartDuration: 200ms
hlsSegmentCount: 7

webrtc: yes
webrtcAddress: :${this.config.webrtcPort}
webrtcAllowOrigin: '*'
webrtcLocalUDPAddress: :8189
webrtcAdditionalHosts: [${hosts.map((h) => `"${h}"`).join(', ')}]
webrtcICEServers2: []

srt: no

paths:
  cam1:
    source: publisher
    sourceOnDemand: no
    overridePublisher: yes
  cam2:
    source: publisher
    sourceOnDemand: no
    overridePublisher: yes
  all_others:
`;
  }

  writeConfig(iceHosts?: string[]): void {
    fs.mkdirSync(this.config.dataDir, { recursive: true });
    fs.writeFileSync(this.configPath(), this.renderConfig(iceHosts), 'utf8');
  }

  async start(iceHosts?: string[]): Promise<MediaMtxStatus> {
    if (this.proc) return this.status;
    if (!this.binaryExists()) {
      this.status = {
        ...this.status,
        state: 'missing',
        error: `MediaMTX binary not found at ${this.config.mediamtxPath}. Install it from the FleetCam tray menu ("Install media engine") or copy mediamtx.exe into the bin folder.`,
      };
      log.warn(this.status.error!);
      return this.status;
    }
    this.writeConfig(iceHosts);
    this.status = { ...this.status, state: 'starting', error: undefined };
    return new Promise((resolve) => {
      const proc = spawn(this.config.mediamtxPath, [this.configPath()], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = proc;
      this.status.pid = proc.pid;
      const onData = (d: Buffer) => {
        const text = d.toString();
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          log.debug(line.trim().slice(0, 300));
          const version = line.match(/MediaMTX (v[\d.]+)/i);
          if (version) this.status.version = version[1];
        }
      };
      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);
      proc.on('error', (err) => {
        this.status = { ...this.status, state: 'error', error: err.message };
        log.error(`MediaMTX failed to start: ${err.message}`);
        resolve(this.status);
      });
      proc.on('exit', (code) => {
        this.proc = null;
        if (this.status.state === 'running' || this.status.state === 'starting') {
          this.status = { ...this.status, state: 'stopped', error: `exited with code ${code}` };
          log.warn(`MediaMTX exited (${code})`);
          if (this.restartCount++ < 5) setTimeout(() => void this.start(iceHosts), 3000);
        }
      });
      // Poll the API until it answers so callers know the bridge is ready.
      void this.waitUntilReady(8000).then((ready) => {
        if (ready) {
          this.status = { ...this.status, state: 'running' };
          log.info(`MediaMTX running (pid ${proc.pid}) — WebRTC :${this.config.webrtcPort}, RTSP :${this.config.rtspPort}`);
        } else if (this.status.state === 'starting') {
          this.status = { ...this.status, state: 'error', error: 'API did not become ready within 8s' };
        }
        resolve(this.status);
      });
    });
  }

  async waitUntilReady(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.ping()) return true;
      await new Promise((r) => setTimeout(r, 400));
    }
    return false;
  }

  ping(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(
        { host: '127.0.0.1', port: this.config.mediaHttpPort, path: '/v3/config/global/get', timeout: 1200 },
        (res) => {
          res.resume();
          resolve(res.statusCode !== undefined && res.statusCode < 500);
        },
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  /** Paths MediaMTX currently knows about (for the dashboard health row). */
  listPaths(): Promise<Array<{ name: string; ready: boolean; readers: number }>> {
    return new Promise((resolve) => {
      const req = http.get(
        { host: '127.0.0.1', port: this.config.mediaHttpPort, path: '/v3/paths/list', timeout: 1500 },
        (res) => {
          let body = '';
          res.on('data', (d: Buffer) => (body += d.toString()));
          res.on('end', () => {
            try {
              const json = JSON.parse(body) as { items?: Array<{ name: string; ready: boolean; readers?: unknown[] }> };
              resolve(
                (json.items ?? []).map((i) => ({
                  name: i.name,
                  ready: !!i.ready,
                  readers: Array.isArray(i.readers) ? i.readers.length : 0,
                })),
              );
            } catch {
              resolve([]);
            }
          });
        },
      );
      req.on('error', () => resolve([]));
      req.on('timeout', () => {
        req.destroy();
        resolve([]);
      });
    });
  }

  stop(): void {
    this.proc?.kill('SIGTERM');
    this.proc = null;
    this.status = { ...this.status, state: 'stopped' };
  }

  get stats(): MediaMtxStatus {
    return { ...this.status };
  }
}

export const DOWNLOADS = {
  windows: WINDOWS_URL,
  linux: 'https://github.com/bluenviron/mediamtx/releases/latest/download/mediamtx_v1.11.3_linux_amd64.tar.gz',
};
