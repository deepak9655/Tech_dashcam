import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { binDir, defaultDataDir } from './desktop/runtime';

export interface GatewayConfig {
  httpPort: number;
  jt808Port: number;
  jt1078Port: number;
  mediaHttpPort: number;
  rtspPort: number;
  webrtcPort: number;
  hlsPort: number;
  /** Present yourself to devices under this host when it is known (tunnel domain). */
  publicHost: string;
  /** Stable auth token handed to terminals after 0x0102 authentication. */
  authToken: string;
  /** Optional shared secret for the HTTP API (empty = LAN open, bench mode). */
  apiKey: string;
  dataDir: string;
  mediamtxPath: string;
  ffmpegPath: string;
  advertise: boolean;
  tunnelMode: 'none' | 'playit' | 'ngrok' | 'cloudflared';
  tunnelCommand: string;
  /** Push raw RTP into MediaMTX as pass-through instead of transcoding to Annex-B. */
  mediaPassThrough: boolean;
  heartbeatTimeoutMs: number;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

function randomToken(): string {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

export function loadConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  // Packaged installs read/write under %PROGRAMDATA%, source runs under ./data.
  const dataDir = defaultDataDir();
  const isWin = os.platform() === 'win32';
  const base: GatewayConfig = {
    httpPort: num('HTTP_PORT', 3000),
    jt808Port: num('JT808_PORT', 7808),
    jt1078Port: num('JT1078_PORT', 7107),
    mediaHttpPort: 9997,
    rtspPort: num('RTSP_PORT', 8554),
    webrtcPort: num('WEBRTC_PORT', 8889),
    hlsPort: num('HLS_PORT', 8888),
    publicHost: process.env.PUBLIC_HOST || '',
    authToken: process.env.AUTH_TOKEN || randomToken(),
    apiKey: process.env.API_KEY || '',
    dataDir,
    // Anchored to the executable, never to cwd: a Start-menu shortcut can be
    // launched from any working directory.
    mediamtxPath:
      process.env.MEDIAMTX_PATH || path.join(binDir(), isWin ? 'mediamtx.exe' : 'mediamtx'),
    ffmpegPath: process.env.FFMPEG_PATH || (isWin ? path.join(binDir(), 'ffmpeg.exe') : 'ffmpeg'),
    advertise: bool('MDNS_ADVERTISE', true),
    tunnelMode: (process.env.TUNNEL_MODE as GatewayConfig['tunnelMode']) || 'none',
    tunnelCommand: process.env.TUNNEL_COMMAND || '',
    mediaPassThrough: bool('MEDIA_PASSTHROUGH', false),
    heartbeatTimeoutMs: num('HEARTBEAT_TIMEOUT_MS', 180_000),
  };
  return { ...base, ...overrides };
}
