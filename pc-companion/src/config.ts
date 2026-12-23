import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { binDir, defaultDataDir } from './desktop/runtime';

export interface GatewayConfig {
  httpPort: number;
  /** Keep admin HTTP loopback-only and disable LAN discovery for 4G headless installs. */
  serverMode: boolean;
  httpHost: string;
  jt808Port: number;
  jt1078Port: number;
  /** Reserved/public tunnel mapping for device-initiated 808 TCP. */
  jt808PublicHost: string;
  jt808PublicPort: number;
  /** Optional second public tunnel mapping for the camera's video socket. */
  jt1078PublicHost: string;
  jt1078PublicPort: number;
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
  const serverMode = bool('FLEETCAM_SERVER_MODE', false);
  const base: GatewayConfig = {
    httpPort: num('HTTP_PORT', 3000),
    serverMode,
    httpHost: process.env.HTTP_HOST || (serverMode ? '127.0.0.1' : '0.0.0.0'),
    jt808Port: num('JT808_PORT', 7808),
    jt1078Port: num('JT1078_PORT', 7107),
    jt808PublicHost: process.env.JT808_PUBLIC_HOST || '',
    jt808PublicPort: num('JT808_PUBLIC_PORT', num('JT808_PORT', 7808)),
    jt1078PublicHost: process.env.JT1078_PUBLIC_HOST || '',
    jt1078PublicPort: num('JT1078_PUBLIC_PORT', num('JT1078_PORT', 7107)),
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
    // 4G/headless installs do not use LAN discovery; device onboarding is by TCP endpoint/SMS.
    advertise: bool('MDNS_ADVERTISE', !serverMode),
    tunnelMode: (process.env.TUNNEL_MODE as GatewayConfig['tunnelMode']) || 'none',
    tunnelCommand: process.env.TUNNEL_COMMAND || '',
    mediaPassThrough: bool('MEDIA_PASSTHROUGH', false),
    heartbeatTimeoutMs: num('HEARTBEAT_TIMEOUT_MS', 180_000),
  };
  return { ...base, ...overrides };
}
