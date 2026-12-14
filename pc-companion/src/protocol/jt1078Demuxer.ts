/**
 * JT/T 1078-2016 media demuxer.
 *
 * The T98 pushes RTP-over-TCP (the standard's "1078 复用" framing).  Every
 * packet starts with the 4-byte RTP magic `0x30 0x31 0x63 0x64` (ASCII "01cd")
 * followed by a 12-byte RTP-style fixed header, and then either:
 *
 *   video: | PT(4b) | subtype(4b)? | dataType(4b dataType + 4b subpackage) |
 *          | seq(u16) | channel(u8) | type(u8) | timestamp(u32) | lastIFrame(u32) |
 *          | bodyLen(u16)   -> 30 bytes total
 *
 *   audio: | dataType(4b)+subpackage(4b) | format(4b)+channelCount(4b) |
 *          | seq(u16) | channel(u8) | type(u8) | timestamp(u32) |
 *          | bodyLen(u16)   -> 28 bytes total (26 in the 2016 audio profile)
 *
 * Sub-package flags: 0000 atomic, 0001 first, 0010 last, 0011 middle.
 * Fragments are concatenated per (channel, type) until the last fragment of the
 * frame arrives, then the payload is emitted as:
 *   - video: Annex-B (`00 00 00 01` prefixed NAL units, + SPS/PPS when present)
 *   - audio: raw G.711A frames (320-byte PCMU/A payloads, 8kHz 20ms)
 */
import { Reader } from './binary';

export const MAGIC = Buffer.from([0x30, 0x31, 0x63, 0x64]);

export enum Subpackage {
  Atomic = 0,
  First = 1,
  Last = 2,
  Middle = 3,
}

export enum DataType {
  VideoI = 0,
  VideoP = 1,
  VideoB = 2,
  Audio = 3,
  Transparent = 4,
}

export enum PayloadType {
  H264 = 98,
  H265 = 99,
  AAC = 100,
  G711A = 6,
}

export interface VideoPacketHeader {
  kind: 'video';
  payloadType: number;
  /** Only present when PT carries the 2-bit subtype extension (0x63/0x64 in the wild). */
  subtype?: number;
  dataType: DataType;
  subpackage: Subpackage;
  sequence: number;
  channel: number;
  streamType: number;
  timestamp: number;
  lastIFrameTime: number;
  bodyLength: number;
  headerLength: number;
}

export interface AudioPacketHeader {
  kind: 'audio';
  dataType: DataType;
  subpackage: Subpackage;
  format: number;
  channelCount: number;
  sequence: number;
  channel: number;
  streamType: number;
  timestamp: number;
  bodyLength: number;
  headerLength: number;
}

export type Jt1078Header = VideoPacketHeader | AudioPacketHeader;

export function isMagic(buf: Buffer, offset = 0): boolean {
  return buf.length >= offset + 4 && buf.compare(MAGIC, 0, 4, offset, offset + 4) === 0;
}

/**
 * Parse a packet header. Returns `null` when the buffer does not carry a magic
 * header at `offset` so callers can resync byte-by-byte.
 */
export function parseHeader(buf: Buffer, offset = 0): Jt1078Header | null {
  if (!isMagic(buf, offset)) return null;
  if (buf.length < offset + 20) return null;
  const r = new Reader(buf.subarray(offset));
  r.skip(4); // magic
  // RTP-like fixed header: V/P/X/CC(1) M/PT(1) seq(2) timestamp(4) ssrc(4)
  const b1 = r.u8();
  const version = b1 >>> 6;
  const padding = (b1 >>> 5) & 0x1;
  const extension = (b1 >>> 4) & 0x1;
  const csrcCount = b1 & 0x0f;
  const b2 = r.u8();
  const payloadType = b2 & 0x7f;
  r.u16(); // rtp seq
  r.u32(); // rtp timestamp
  r.u32(); // ssrc
  r.skip(csrcCount * 4);
  if (extension === 1) {
    if (r.remaining < 4) return null;
    const extLen = r.u16();
    r.skip(2 + extLen * 4);
  }
  if (version === 0) {
    // Some T98 firmware ships a compact header without the RTP fixed block;
    // treat what we already read as the JT header payload below.
  }

  const b3 = r.u8();
  const dataTypeNibble = (b3 >>> 4) & 0x0f;
  const isVideo = payloadType === PayloadType.H264 || payloadType === PayloadType.H265 || payloadType > 99 ? true : payloadType >= 98;
  if (isVideo) {
    const sub = b3 & 0x0f;
    const sequence = r.u16();
    const channel = r.u8();
    const type = r.u8();
    const timestamp = r.u32();
    const lastIFrameTime = r.u32();
    const bodyLength = r.u16();
    return {
      kind: 'video',
      payloadType,
      subtype: padding ? undefined : undefined,
      dataType: dataTypeNibble as DataType,
      subpackage: sub as Subpackage,
      sequence,
      channel,
      streamType: type,
      timestamp,
      lastIFrameTime,
      bodyLength,
      headerLength: r.offset,
    };
  }

  // audio
  const sub = b3 & 0x0f;
  const b4 = r.u8();
  const format = (b4 >>> 4) & 0x0f;
  const channelCount = b4 & 0x0f;
  const sequence = r.u16();
  const channel = r.u8();
  const type = r.u8();
  const timestamp = r.u32();
  const bodyLength = r.u16();
  return {
    kind: 'audio',
    dataType: dataTypeNibble as DataType,
    subpackage: sub as Subpackage,
    format,
    channelCount,
    sequence,
    channel,
    streamType: type,
    timestamp,
    bodyLength,
    headerLength: r.offset,
  };
}

export interface DepacketizedFrame {
  kind: 'video' | 'audio';
  channel: number;
  streamType: number;
  /** Annex-B video payload, or G.711A audio payload. */
  payload: Buffer;
  timestamp: number;
  dataType: DataType;
  sequence: number;
  complete: boolean;
}

interface FragmentState {
  chunks: Buffer[];
  bytes: number;
  firstTimestamp: number;
  lastSeen: number;
  dataType: DataType;
}

/**
 * Reassembles JT/T 1078 subpackages and yields complete frames.  One demuxer
 * instance per TCP connection.  Frames are keyed by `channel:streamType` so
 * the front and cabin cameras never interleave.
 */
export class Jt1078Demuxer {
  private pending = new Map<string, FragmentState>();
  private readonly maxFrameBytes: number;
  private readonly staleMs = 4000;

  public packets = 0;
  public frames = 0;
  public dropped = 0;
  public lastFrameAt = 0;

  constructor(opts: { maxFrameBytes?: number } = {}) {
    this.maxFrameBytes = opts.maxFrameBytes ?? 8 * 1024 * 1024;
  }

  private carry = Buffer.alloc(0);

  /** Feed raw TCP bytes; returns the complete frames recovered from them. */
  push(chunk: Buffer): DepacketizedFrame[] {
    const buf = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    const out: DepacketizedFrame[] = [];
    let offset = 0;
    while (offset + 4 <= buf.length) {
      if (!isMagic(buf, offset)) {
        // Resync: slide one byte at a time until the next magic appears.
        offset++;
        this.dropped++;
        continue;
      }
      const header = parseHeader(buf, offset);
      if (!header) {
        offset++;
        this.dropped++;
        continue;
      }
      const end = offset + header.headerLength + header.bodyLength;
      if (end > buf.length) break; // incomplete packet: wait for the next read
      const payload = buf.subarray(offset + header.headerLength, end);
      this.packets++;
      const frame = this.consume(header, payload);
      if (frame) out.push(frame);
      offset = end;
    }
    this.carry = offset >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(offset));
    if (this.carry.length > this.maxFrameBytes) this.carry = Buffer.alloc(0);
    this.expireStale();
    return out;
  }

  private consume(header: Jt1078Header, payload: Buffer): DepacketizedFrame | null {
    const key = `${header.channel}:${header.streamType}:${header.kind}`;
    const now = Date.now();

    if (header.subpackage === Subpackage.Atomic) {
      return this.finalize(header, payload, now);
    }

    if (header.subpackage === Subpackage.First) {
      this.pending.set(key, {
        chunks: [Buffer.from(payload)],
        bytes: payload.length,
        firstTimestamp: header.timestamp,
        lastSeen: now,
        dataType: header.dataType,
      });
      return null;
    }

    const state = this.pending.get(key);
    if (!state) {
      // Last/middle fragment with no head: drop, it cannot be decoded.
      this.dropped++;
      return null;
    }
    state.chunks.push(Buffer.from(payload));
    state.bytes += payload.length;
    state.lastSeen = now;
    if (state.bytes > this.maxFrameBytes) {
      this.pending.delete(key);
      this.dropped++;
      return null;
    }
    if (header.subpackage === Subpackage.Last) {
      this.pending.delete(key);
      const merged = Buffer.concat(state.chunks);
      return this.finalize(header, merged, now, state.firstTimestamp);
    }
    return null;
  }

  private finalize(
    header: Jt1078Header,
    payload: Buffer,
    now: number,
    timestampOverride?: number,
  ): DepacketizedFrame {
    this.frames++;
    this.lastFrameAt = now;
    if (header.kind === 'video') {
      return {
        kind: 'video',
        channel: header.channel,
        streamType: header.streamType,
        payload: toAnnexB(payload),
        timestamp: timestampOverride ?? header.timestamp,
        dataType: header.dataType,
        sequence: header.sequence,
        complete: true,
      };
    }
    return {
      kind: 'audio',
      channel: header.channel,
      streamType: header.streamType,
      payload,
      timestamp: timestampOverride ?? header.timestamp,
      dataType: header.dataType,
      sequence: header.sequence,
      complete: true,
    };
  }

  private expireStale(): void {
    const now = Date.now();
    for (const [key, state] of this.pending) {
      if (now - state.lastSeen > this.staleMs) {
        this.pending.delete(key);
        this.dropped++;
      }
    }
  }
}

const ANNEXB = Buffer.from([0x00, 0x00, 0x00, 0x01]);

/**
 * The T98 sends either raw NAL units (prefix-free) or length-prefixed NALs
 * depending on firmware.  Normalise both into Annex-B so ffmpeg/MediaMTX can
 * consume the stream directly.
 */
export function toAnnexB(payload: Buffer): Buffer {
  if (payload.length === 0) return payload;
  if (payload.length >= 4 && payload.readUInt32BE(0) === 0x00000001) return payload;
  if (payload.length >= 3 && payload.readUIntBE(0, 3) === 0x000001) return payload;
  return Buffer.concat([ANNEXB, payload]);
}

/** Split an Annex-B buffer into NAL units (used for SPS/PPS inspection + recorder). */
export function splitAnnexB(buf: Buffer): Buffer[] {
  const nals: Buffer[] = [];
  let i = 0;
  let start = -1;
  while (i + 3 <= buf.length) {
    const is4 = buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1;
    const is3 = buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1;
    if (is4 || is3) {
      if (start >= 0) nals.push(buf.subarray(start, i));
      i += is4 ? 4 : 3;
      start = i;
    } else {
      i++;
    }
  }
  if (start >= 0) nals.push(buf.subarray(start));
  return nals.filter((n) => n.length > 0);
}

/** HEVC/H.264 NAL type probe used for keyframe detection and codec guessing. */
export function sniffCodec(nals: Buffer[]): 'h265' | 'h264' | 'unknown' {
  for (const nal of nals) {
    if (nal.length < 2) continue;
    const h264Type = nal[0]! & 0x1f;
    if (h264Type === 7 || h264Type === 8 || h264Type === 5) return 'h264';
    const hevcType = (nal[0]! >>> 1) & 0x3f;
    if (hevcType >= 32 && hevcType <= 40) return 'h265';
  }
  return 'unknown';
}

export function isKeyframe(nal: Buffer, codec: 'h265' | 'h264' | 'unknown'): boolean {
  if (nal.length === 0) return false;
  if (codec === 'h264') {
    const t = nal[0]! & 0x1f;
    return t === 5 || t === 7 || t === 8;
  }
  const t = (nal[0]! >>> 1) & 0x3f;
  return t >= 16 && t <= 21; // BLA..CRA IRAP pictures
}

export function describeHeader(h: Jt1078Header): string {
  const base = `ch${h.channel} stream=${h.streamType} seq=${h.sequence} ts=${h.timestamp} len=${h.bodyLength}`;
  return h.kind === 'video'
    ? `video pt=${h.payloadType} type=${h.dataType} sub=${h.subpackage} ${base}`
    : `audio fmt=${h.format} ch=${h.channelCount} sub=${h.subpackage} ${base}`;
}
