import { EventEmitter } from 'node:events';
import type { GatewayConfig } from './config';
import type { LocationReport, ParamSnapshot } from './protocol/jt808Parser';
import type { AppEvents, AlarmEvent, MediaStatus, PacketTrace, RecordingInfo, ResourceSnapshot } from './bus';
import { bus } from './bus';
import type { LogEntry } from './util/logger';
import { Logger } from './util/logger';
import { xorChecksum } from './protocol/binary';
import { isKeyframe, splitAnnexB } from './protocol/jt1078Demuxer';

const log = new Logger('state');

export type DeviceState = 'REGISTERED' | 'AUTHENTICATED' | 'ONLINE' | 'OFFLINE' | 'STALE';

export interface DeviceSession {
  terminalId: string;
  imei?: string;
  model?: string;
  manufacturer?: string;
  plate?: string;
  firmware?: string;
  state: DeviceState;
  registeredAt?: number;
  authenticatedAt?: number;
  lastSeen: number;
  remoteAddress: string;
  token?: string;
  location?: LocationReport;
  params?: ParamSnapshot;
  /** 0-31 (CSQ derived) as reported in the 0x0107 attribute block. */
  signalLevel?: number;
  iccid?: string;
  sdTotalBytes?: number;
  sdFreeBytes?: number;
  firmwareVersion?: string;
  batteryVoltage?: number;
  alarms: AlarmEvent[];
  streamActive: Record<number, boolean>;
  intercomActive: boolean;
}

export interface GatewaySnapshot {
  serverTime: number;
  uptimeSec: number;
  config: Omit<GatewayConfig, 'authToken'> & { authTokenMasked: string };
  devices: DeviceSession[];
  network: NetworkSnapshot;
  media: MediaStatus[];
  recordings: RecordingInfo[];
  packets: PacketTrace[];
  logs: LogEntry[];
  tunnel: { url: string | null; mode: string; status: string };
  pairing: unknown;
  resources: ResourceSnapshot[];
  stats: {
    jt808Connections: number;
    jt1078Connections: number;
    bytesIn: number;
    framesIn: number;
    wsClients: number;
  };
}

export interface NetworkAddress {
  iface: string;
  address: string;
  netmask: string;
  cidr: string | null;
  mac: string;
  virtual: boolean;
}

export interface NetworkSnapshot {
  addresses: NetworkAddress[];
  hostname: string;
  platform: string;
  preferredIp: string | null;
  mdnsName: string | null;
  publicHost: string | null;
}

export interface PairingPayload {
  v: 1;
  name: string;
  host: string;
  remoteHost?: string;
  apiPort: number;
  jt808Port: number;
  jt1078Port: number;
  rtspPort: number;
  webrtcPort: number;
  hlsPort: number;
  ws: string;
  http: string;
  streamFront: string;
  streamCabin: string;
  rtspFront: string;
  rtspCabin: string;
  hlsFront: string;
  hlsCabin: string;
  apiKey?: string;
  mdnsService: string;
}

/**
 * Single source of truth for everything the dashboard, the REST API and the
 * paired Android clients can see.  Everything mutating funnels through here so
 * the WebSocket broadcast stays consistent.
 */
export class GatewayState extends EventEmitter {
  readonly startedAt = Date.now();
  readonly devices = new Map<string, DeviceSession>();
  network: NetworkSnapshot = {
    addresses: [],
    hostname: '',
    platform: process.platform,
    preferredIp: null,
    mdnsName: null,
    publicHost: null,
  };
  media: MediaStatus[] = [
    {
      channel: 1,
      label: 'Front 1080p',
      codec: 'h265',
      streamType: 0,
      fps: 0,
      kbps: 0,
      lastFrameAt: 0,
      packets: 0,
      frames: 0,
      dropped: 0,
      publishing: false,
    },
    {
      channel: 2,
      label: 'Cabin 720p IR',
      codec: 'h265',
      streamType: 0,
      fps: 0,
      kbps: 0,
      lastFrameAt: 0,
      packets: 0,
      frames: 0,
      dropped: 0,
      publishing: false,
    },
  ];
  recordings = new Map<string, RecordingInfo>();
  packets: PacketTrace[] = [];
  logs: LogEntry[] = [];
  resources = new Map<string, ResourceSnapshot>();
  tunnel = { url: null as string | null, mode: 'none', status: 'disabled' };
  pairing: PairingPayload | null = null;
  stats = { jt808Connections: 0, jt1078Connections: 0, bytesIn: 0, framesIn: 0, wsClients: 0 };
  private packetSeq = 0;
  /** Latest keyframe per channel, kept so "snapshot" works without a re-decode. */
  private readonly frameBuffers = new Map<number, { data: Buffer; at: number }>();

  constructor(readonly config: GatewayConfig, readonly sessionToken: string) {
    super();
    this.bindBus();
  }

  private bindBus(): void {
    bus.on('log', (entry) => {
      this.logs.push(entry);
      if (this.logs.length > 1500) this.logs.splice(0, this.logs.length - 1500);
    });
    bus.on('telemetry', ({ terminalId, location }) => {
      const dev = this.devices.get(terminalId);
      if (!dev) return;
      dev.location = location;
      dev.lastSeen = Date.now();
      this.evaluateAlarms(dev, location);
    });
    bus.on('media:frame', ({ frame }) => {
      if (frame.kind !== 'video') return;
      const nals = splitAnnexB(frame.payload);
      const codec = this.media.find((m) => m.channel === frame.channel)?.codec === 'h264' ? 'h264' : 'h265';
      if (nals.some((n) => isKeyframe(n, codec))) {
        this.frameBuffers.set(frame.channel, { data: Buffer.from(frame.payload), at: Date.now() });
      }
    });
    bus.on('media:status', (status) => {
      const idx = this.media.findIndex((m) => m.channel === status.channel);
      if (idx >= 0) this.media[idx] = { ...status };
      else this.media.push({ ...status });
    });
  }

  /** Most recent keyframe for a channel (used by /api/snapshot). */
  lastFrameFor(channel: number): Buffer | undefined {
    const entry = this.frameBuffers.get(channel);
    if (!entry) return undefined;
    if (Date.now() - entry.at > 15_000) return undefined; // stale
    return entry.data;
  }

  trackPacket(p: Omit<PacketTrace, 'id' | 'ts'>): PacketTrace {
    const trace: PacketTrace = { ...p, id: ++this.packetSeq, ts: Date.now() };
    this.packets.unshift(trace);
    if (this.packets.length > 400) this.packets.length = 400;
    bus.emit('packet', trace);
    return trace;
  }

  upsertDevice(terminalId: string, patch: Partial<DeviceSession> = {}): DeviceSession {
    let dev = this.devices.get(terminalId);
    if (!dev) {
      dev = {
        terminalId,
        state: 'REGISTERED',
        lastSeen: Date.now(),
        remoteAddress: patch.remoteAddress ?? 'unknown',
        alarms: [],
        streamActive: {},
        intercomActive: false,
      };
      this.devices.set(terminalId, dev);
    }
    Object.assign(dev, patch);
    return dev;
  }

  markOnline(terminalId: string, remoteAddress: string): DeviceSession {
    const dev = this.upsertDevice(terminalId, { remoteAddress });
    if (dev.state !== 'ONLINE') {
      dev.state = 'ONLINE';
      dev.lastSeen = Date.now();
      dev.authenticatedAt ??= Date.now();
      bus.emit('device:online', { terminalId });
      log.info(`device ${terminalId} ONLINE (${remoteAddress})`);
    }
    dev.lastSeen = Date.now();
    bus.emit('device:changed', { terminalId });
    return dev;
  }

  markOffline(terminalId: string, reason: string): void {
    const dev = this.devices.get(terminalId);
    if (!dev || dev.state === 'OFFLINE') return;
    dev.state = 'OFFLINE';
    dev.lastSeen = Date.now();
    for (const ch of Object.keys(dev.streamActive)) dev.streamActive[Number(ch)] = false;
    bus.emit('device:offline', { terminalId, reason });
    bus.emit('device:changed', { terminalId });
    log.warn(`device ${terminalId} OFFLINE (${reason})`);
  }

  primaryDevice(): DeviceSession | undefined {
    // Prefer the most recently active online terminal.
    return [...this.devices.values()]
      .filter((d) => d.state === 'ONLINE')
      .sort((a, b) => b.lastSeen - a.lastSeen)[0];
  }

  pushAlarm(terminalId: string, code: string, label: string, severity: AlarmEvent['severity'], value?: number): void {
    const dev = this.devices.get(terminalId);
    const event: AlarmEvent = { id: Date.now() + Math.floor(Math.random() * 1000), ts: Date.now(), terminalId, code, label, severity, value };
    if (dev) {
      dev.alarms.unshift(event);
      if (dev.alarms.length > 50) dev.alarms.length = 50;
    }
    bus.emit('alarm', event);
  }

  /** Diff consecutive reports so we only surface newly raised bits. */
  private evaluateAlarms(dev: DeviceSession, loc: LocationReport): void {
    const f = loc.alarmFlags;
    const checks: Array<[boolean, string, string, AlarmEvent['severity']]> = [
      [f.mediaStorageFault, 'SD_FAULT', 'SD card fault / removed', 'critical'],
      [f.mediaStorageFull, 'SD_FULL', 'SD card full', 'warning'],
      [f.videoLoss, 'VIDEO_LOSS', 'Video signal loss', 'critical'],
      [f.cameraOcclusion, 'CAM_OCCLUDED', 'Camera occluded', 'warning'],
      [f.mainPowerLowVoltage, 'LOW_VOLTAGE', 'Vehicle low voltage', 'warning'],
      [f.mainPowerDisconnect, 'POWER_CUT', 'Main power disconnected', 'critical'],
      [f.overspeed, 'OVERSPEED', 'Overspeed alarm', 'warning'],
      [f.emergency, 'SOS', 'Emergency button pressed', 'critical'],
      [f.fatigueDriving, 'FATIGUE', 'Fatigue driving', 'warning'],
      [f.gnssFault, 'GNSS_FAULT', 'GNSS positioning fault', 'info'],
    ];
    for (const [active, code, label, severity] of checks) {
      if (active && !dev.alarms.some((a) => a.code === code && Date.now() - a.ts < 60_000)) {
        this.pushAlarm(dev.terminalId, code, label, severity);
      }
    }
    const lowV = dev.params?.lowVoltageThreshold;
    if (lowV && f.mainPowerLowVoltage) {
      // Same 60s de-duplication window as the bitmask alarms: a 1 Hz telemetry
      // feed would otherwise bury the alarm list in duplicates.
      if (!dev.alarms.some((a) => a.code === 'LOW_VOLTAGE_THRESHOLD' && Date.now() - a.ts < 60_000)) {
        this.pushAlarm(dev.terminalId, 'LOW_VOLTAGE_THRESHOLD', `Below configured cutoff ${lowV.toFixed(1)}V`, 'warning');
      }
    }
  }

  sweepStale(): void {
    const now = Date.now();
    for (const dev of this.devices.values()) {
      if (dev.state === 'ONLINE' && now - dev.lastSeen > this.config.heartbeatTimeoutMs) {
        this.markOffline(dev.terminalId, 'heartbeat timeout');
      }
    }
  }

  setResources(terminalId: string, channel: number, items: ResourceSnapshot['items']): void {
    const snap: ResourceSnapshot = { terminalId, channel, fetchedAt: Date.now(), items };
    this.resources.set(`${terminalId}:${channel}`, snap);
    bus.emit('resource:list', snap);
  }

  snapshot(): GatewaySnapshot {
    const cfg = { ...this.config, authToken: undefined } as unknown as Record<string, unknown>;
    delete cfg.authToken;
    cfg.authTokenMasked = `${this.sessionToken.slice(0, 4)}…${this.sessionToken.slice(-4)}`;
    return {
      serverTime: Date.now(),
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      config: cfg as unknown as GatewaySnapshot['config'],
      devices: [...this.devices.values()],
      network: this.network,
      media: this.media,
      recordings: [...this.recordings.values()].sort((a, b) => b.startedAt - a.startedAt),
      packets: this.packets.slice(0, 120),
      logs: this.logs.slice(-250),
      tunnel: this.tunnel,
      pairing: this.pairing,
      resources: [...this.resources.values()],
      stats: this.stats,
    };
  }

  broadcast<K extends keyof AppEvents>(event: K, payload: AppEvents[K]): void {
    bus.emit(event, payload);
  }
}

/** Convenience: hex dump truncated for the packet inspector. */
export function shortHex(buf: Buffer, max = 64): string {
  return [...buf.subarray(0, max)]
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join(' ') + (buf.length > max ? ' …' : '');
}

export { xorChecksum };
