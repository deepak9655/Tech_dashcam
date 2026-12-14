import { EventEmitter } from 'node:events';
import type { LocationReport, MediaResourceItem, ParamSnapshot } from './protocol/jt808Parser';
import type { DepacketizedFrame } from './protocol/jt1078Demuxer';
import type { LogEntry } from './util/logger';

export interface PacketTrace {
  id: number;
  ts: number;
  direction: 'in' | 'out';
  terminalId: string;
  msgId: number;
  msgName: string;
  bytes: number;
  summary: string;
  hex: string;
}

export interface AlarmEvent {
  id: number;
  ts: number;
  terminalId: string;
  code: string;
  label: string;
  severity: 'info' | 'warning' | 'critical';
  value?: number;
}

export interface MediaStatus {
  channel: number;
  label: string;
  codec: string;
  streamType: number;
  /** fps measured over a 2s window. */
  fps: number;
  kbps: number;
  lastFrameAt: number;
  packets: number;
  frames: number;
  dropped: number;
  publishing: boolean;
  error?: string;
}

export interface RecordingInfo {
  id: string;
  channel: number;
  label: string;
  startedAt: number;
  endedAt?: number;
  bytes: number;
  path: string;
  url: string;
}

export interface ResourceSnapshot {
  terminalId: string;
  channel: number;
  fetchedAt: number;
  items: MediaResourceItem[];
}

export interface AppEvents {
  log: LogEntry;
  packet: PacketTrace;
  'device:online': { terminalId: string };
  'device:offline': { terminalId: string; reason: string };
  'device:changed': { terminalId: string };
  telemetry: { terminalId: string; location: LocationReport };
  alarm: AlarmEvent;
  'media:frame': { frame: DepacketizedFrame };
  'media:status': MediaStatus;
  'media:publish': { channel: number; publishing: boolean; error?: string };
  'resource:list': ResourceSnapshot;
  'params:snapshot': { terminalId: string; params: ParamSnapshot };
  'recording:start': RecordingInfo;
  'recording:stop': RecordingInfo;
  'network:changed': void;
  'tunnel:changed': { url: string | null };
  pairing: void;
  snapshot: void;
}

type Handler<K extends keyof AppEvents> = (payload: AppEvents[K]) => void;

type AnyHandler = (...args: unknown[]) => void;

/**
 * EventEmitter with a compile-time event map.  Node's own generics only carry a
 * single payload type, so we narrow `on`/`once` instead and keep `emit` for
 * internal (untyped) forwarding.
 */
class TypedBus extends EventEmitter {
  override on<K extends keyof AppEvents>(event: K, handler: Handler<K>): this {
    return super.on(event as string, handler as AnyHandler);
  }
  override once<K extends keyof AppEvents>(event: K, handler: Handler<K>): this {
    return super.once(event as string, handler as AnyHandler);
  }
  override off<K extends keyof AppEvents>(event: K, handler: Handler<K>): this {
    return super.off(event as string, handler as AnyHandler);
  }
  override emit<K extends keyof AppEvents>(event: K, payload: AppEvents[K]): boolean {
    return super.emit(event as string, payload);
  }
}

export const bus = new TypedBus();
bus.setMaxListeners(200);
