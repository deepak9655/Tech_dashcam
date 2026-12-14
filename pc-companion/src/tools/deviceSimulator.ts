/**
 * BSJ T98 bench simulator.
 *
 * Speaks just enough JT/T 808 + JT/T 1078 to exercise the whole gateway without
 * hardware: registration → auth → heartbeats → GPS → parameter round-trip →
 * resource list → dual-channel media over the 1078 socket.
 *
 *   npm run simulator                       # against localhost:7808
 *   npm run simulator -- --host 10.0.0.5 --id 866402080570493
 *   npm run simulator -- --no-media         # signalling only
 *   npm run simulator -- --noise sd,video   # raise SD/video-loss alarms
 */
import net from 'node:net';
import { Reader, Writer, hex } from '../protocol/binary';
import {
  FrameSplitter,
  MsgId,
  decodeControlRealtimeAV,
  decodeGeneralReply,
  decodeParamsBody,
  decodePlaybackControl,
  decodePlaybackRequest,
  decodeResourceListQuery,
  decodeStartRealtimeAV,
  encodeFrame,
  encodeGeneralReply,
  encodeParamsBody,
  encodeRegisterReply,
  encodeResourceList,
  msgName,
  parseFrame,
  type Jt808Frame,
  type MediaResourceItem,
} from '../protocol/jt808Parser';
import { encodeJtTime, stringToBcd } from '../protocol/bcd';

export interface SimulatorOptions {
  host: string;
  port: number;
  mediaPort: number;
  terminalId: string;
  heartbeatMs: number;
  gpsMs: number;
  media: boolean;
  alarms: Set<string>;
  /** Simulated clips per 8h window. */
  clipsPerChannel: number;
}

function parseArgs(argv: string[]): SimulatorOptions {
  const get = (name: string, fallback?: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    if (idx < 0) return fallback;
    return argv[idx + 1] ?? fallback;
  };
  const has = (name: string) => argv.includes(`--${name}`);
  return {
    host: get('host', '127.0.0.1')!,
    port: Number(get('port', '7808')),
    mediaPort: Number(get('mediaPort', '7107')),
    terminalId: get('id', '866402080570')!,
    heartbeatMs: Number(get('heartbeat', '20000')),
    gpsMs: Number(get('gps', '3000')),
    media: !has('no-media'),
    alarms: new Set((get('noise', '') || '').split(',').filter(Boolean)),
    clipsPerChannel: Number(get('clips', '8')),
  };
}

const COLORS = { in: '\x1b[32m', out: '\x1b[36m', warn: '\x1b[33m', dim: '\x1b[90m', reset: '\x1b[0m' };
const ts = () => new Date().toISOString().slice(11, 23);

export class T98Simulator {
  private socket: net.Socket | null = null;
  private readonly splitter = new FrameSplitter();
  private seq = 0;
  private token = '';
  private authed = false;
  private heartbeatTimer?: NodeJS.Timeout;
  private gpsTimer?: NodeJS.Timeout;
  private mediaSockets = new Map<number, net.Socket>();
  private mediaTimer?: NodeJS.Timeout;
  private lat = 13.0827; // Chennai — the fleet bench reference point
  private lon = 80.2707;
  private heading = 45;
  private speed = 0;
  private startedAt = Date.now();
  private framesPerChannel = new Map<number, number>();

  constructor(private readonly opts: SimulatorOptions) {}

  connect(): void {
    const { host, port } = this.opts;
    console.log(`${COLORS.dim}${ts()}${COLORS.reset} [sim] connecting to ${host}:${port} as ${this.opts.terminalId}`);
    const socket = net.connect({ host, port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on('connect', () => {
      console.log(`${COLORS.out}${ts()} [sim] TCP connected — registering${COLORS.reset}`);
      this.sendRegister();
    });
    socket.on('data', (chunk) => {
      for (const inner of this.splitter.push(chunk)) {
        try {
          this.onFrame(parseFrame(inner));
        } catch (err) {
          console.log(`${COLORS.warn}${ts()} [sim] bad frame: ${(err as Error).message}${COLORS.reset}`);
        }
      }
    });
    socket.on('close', () => {
      console.log(`${COLORS.warn}${ts()} [sim] connection closed${COLORS.reset}`);
      this.stopTimers();
    });
    socket.on('error', (err) => {
      console.log(`${COLORS.warn}${ts()} [sim] socket error: ${err.message}${COLORS.reset}`);
    });
  }

  private nextSeq(): number {
    this.seq = this.seq >= 0xffff ? 1 : this.seq + 1;
    return this.seq;
  }

  private write(msgId: number, body: Buffer): void {
    if (!this.socket?.writable) return;
    const frame = encodeFrame({ msgId, terminalId: this.opts.terminalId, msgSeq: this.nextSeq(), body });
    this.socket.write(frame);
    console.log(`${COLORS.in}${ts()} [sim ↑] ${msgName(msgId)} ${body.length}B${COLORS.reset}`);
  }

  // ---- uplink ----
  private sendRegister(): void {
    const body = new Writer()
      .u16(32) // Jiangsu
      .u16(3201) // Nanjing
      // Fixed-width, NUL-padded fields exactly as the T98 firmware sends them.
      .string('BSJKJ', 'latin1')
      .string('T98-4G'.padEnd(20, '\0'), 'latin1')
      .string('T98N-AI'.padEnd(7, '\0'), 'latin1')
      .u8(2) // plate color = blue
      .string('SU32A9999'.padEnd(20, '\0'), 'latin1')
      .toBuffer();
    this.write(MsgId.Register, body);
  }

  private sendAuth(): void {
    this.write(MsgId.Auth, Buffer.concat([Buffer.from(this.token.padEnd(32, '\0'), 'latin1'), Buffer.from('866402080570493', 'latin1')]));
  }

  private sendHeartbeat(): void {
    this.write(MsgId.Heartbeat, Buffer.alloc(0));
  }

  private sendLocation(): void {
    // Simple Lissajous drive so the dashboard map/trail animates.
    const t = (Date.now() - this.startedAt) / 1000;
    this.lat += Math.sin(t / 20) * 0.00012;
    this.lon += Math.cos(t / 23) * 0.00015;
    this.heading = (Math.atan2(Math.cos(t / 23), Math.sin(t / 20)) * 180) / Math.PI;
    if (this.heading < 0) this.heading += 360;
    this.speed = 24 + Math.sin(t / 9) * 14;

    const alarm =
      (this.opts.alarms.has('sd') ? 1 << 11 : 0) |
      (this.opts.alarms.has('video') ? 1 << 9 : 0) |
      (this.opts.alarms.has('occlusion') ? 1 << 18 : 0) |
      (this.opts.alarms.has('lowv') ? 1 << 7 : 0) |
      (this.opts.alarms.has('overspeed') ? 1 << 1 : 0);
    let status = 0;
    status |= 1; // ACC on
    status |= 1 << 1; // positioned
    status |= 1 << 8; // running

    const w = new Writer()
      .u32(alarm)
      .u32(status)
      .u32(Math.round(Math.abs(this.lat) * 1e6))
      .u32(Math.round(Math.abs(this.lon) * 1e6))
      .u16(12) // altitude m
      .u16(Math.round(this.speed * 10))
      .u16(Math.round(this.heading))
      .bytes(encodeJtTime(new Date()));
    // Extension 0x30: analog video state (both channels OK)
    w.u8(0x30).u8(1).u8(0x11);
    // Extension 0x01: mileage
    w.u8(0x01).u8(4).u32(Math.round(t / 10 * 10));
    this.write(MsgId.LocationReport, w.toBuffer());
  }

  // ---- downlink ----
  private onFrame(frame: Jt808Frame): void {
    const { msgId, msgSeq } = frame.header;
    console.log(`${COLORS.out}${ts()} [sim ←] ${msgName(msgId)} ${frame.body.length}B${COLORS.reset}`);
    switch (msgId) {
      case MsgId.RegisterReply: {
        const r = new Reader(frame.body);
        const replySeq = r.u16();
        const result = r.u8();
        const rest = r.rest().toString('latin1').replace(/\u0000+$/g, '');
        this.token = rest;
        console.log(`${COLORS.dim}  register result=${result} token=${rest} (seq ${replySeq})${COLORS.reset}`);
        void msgSeq;
        setTimeout(() => this.sendAuth(), 300);
        break;
      }
      case MsgId.PlatformGeneralReply: {
        const reply = decodeGeneralReply(frame.body);
        if (reply.msgId === MsgId.Auth && reply.result === 0 && !this.authed) {
          this.authed = true;
          console.log(`${COLORS.out}  ✓ authenticated — session live${COLORS.reset}`);
          this.startTimers();
        }
        break;
      }
      case MsgId.QueryTerminalParams:
        this.replyParams(frame);
        break;
      case MsgId.SetTerminalParams: {
        const params = decodeParamsBody(frame.body);
        console.log(`${COLORS.dim}  applying ${params.size} parameter(s)${COLORS.reset}`);
        this.write(MsgId.PlatformGeneralReply, encodeGeneralReply(frame.header.msgSeq, msgId, 0));
        // Confirm by echoing a 0x0104 snapshot on the next tick.
        setTimeout(() => this.replyParams(frame), 200);
        break;
      }
      case MsgId.QueryTerminalAttributes: {
        // 0x0107 minimal attribute block: firmware + SD capacity.
        const w = new Writer()
          .u8(0x03).u8(4).bytes(Buffer.from([0x01, 0x02, 0x03, 0x04]))
          // JT/T 808 0x0107: storage capacity/remaining are 32-bit values in MB,
          // so a 64 GB card is 65536 (not 68719476736 — that overflows to 0).
          .u8(0x04).u8(4).u32(64 * 1024) // total MB
          .u8(0x05).u8(4).u32(41 * 1024); // free MB
        this.write(MsgId.TerminalAttributesReply, w.toBuffer());
        break;
      }
      case MsgId.QueryLocation:
        this.sendLocation();
        break;
      case MsgId.TerminalControl:
        console.log(`${COLORS.warn}  0x8105 control ${hex(frame.body)} — sim ACKs without rebooting${COLORS.reset}`);
        this.write(MsgId.PlatformGeneralReply, encodeGeneralReply(frame.header.msgSeq, msgId, 0));
        break;
      case MsgId.StartRealtimeAV: {
        const av = decodeStartRealtimeAV(frame.body);
        console.log(`${COLORS.out}  0x9101 start stream ch${av.channel} → ${av.serverIp}:${av.tcpPort} (streamType ${av.streamType}, dataType ${av.dataType})${COLORS.reset}`);
        void av;
        if (this.opts.media) this.openMedia(av.channel);
        // 0x9105 status notification: success
        this.write(MsgId.RealtimeAVStatus, Buffer.from([av.channel, av.dataType, 0]));
        break;
      }
      case MsgId.ControlRealtimeAV: {
        const c = decodeControlRealtimeAV(frame.body);
        console.log(`${COLORS.out}  0x9102 control ch${c.channel} cmd=${c.command} stream=${c.streamType}${COLORS.reset}`);
        if (c.command === 0) this.closeMedia(c.channel);
        this.write(MsgId.RealtimeAVStatus, Buffer.from([c.channel, 0, 0]));
        break;
      }
      case MsgId.ResourceListQuery: {
        const q = decodeResourceListQuery(frame.body);
        const items = this.generateClips(q.channel, q.startTime, q.endTime);
        console.log(`${COLORS.out}  0x9205 resource query ch${q.channel} ${q.startTime.toISOString()} → ${items.length} clips${COLORS.reset}`);
        this.write(MsgId.ResourceListReply, encodeResourceList(frame.header.msgSeq, items));
        break;
      }
      case MsgId.PlaybackRequest: {
        const p = decodePlaybackRequest(frame.body);
        console.log(`${COLORS.out}  0x9201 playback ch${p.channel} ${p.startTime.toISOString()} → ${p.endTime.toISOString()}${COLORS.reset}`);
        this.write(MsgId.PlatformGeneralReply, encodeGeneralReply(frame.header.msgSeq, msgId, 0));
        if (this.opts.media) this.openMedia(p.channel);
        break;
      }
      case MsgId.PlaybackControl: {
        const c = decodePlaybackControl(frame.body);
        console.log(`${COLORS.out}  0x9202 playback ctl ch${c.channel} cmd=${c.command}${COLORS.reset}`);
        if (c.command === 2) this.closeMedia(c.channel);
        break;
      }
      case MsgId.TextDispatch:
        console.log(`${COLORS.out}  0x8300 text: ${frame.body.subarray(1).toString('latin1')}${COLORS.reset}`);
        break;
      default:
        break;
    }
  }

  private replyParams(frame: Jt808Frame): void {
    const values = new Map<number, Buffer>();
    values.set(0x0001, new Writer().u32(this.opts.heartbeatMs / 1000).toBuffer());
    values.set(0x0011, Buffer.from('internet', 'latin1'));
    values.set(0x0012, Buffer.from('', 'latin1'));
    values.set(0x0018, Buffer.from(this.opts.host, 'latin1'));
    values.set(0x0019, new Writer().u32(this.opts.port).toBuffer());
    values.set(0x0029, new Writer().u8(1).toBuffer());
    values.set(0x0076, new Writer().u8(2).toBuffer());
    values.set(0x00e0, new Writer().u16(232).toBuffer()); // 23.2V
    this.write(MsgId.QueryTerminalParamsReply, encodeParamsBody(values));
    void frame;
  }

  private generateClips(channel: number, start: Date, end: Date): MediaResourceItem[] {
    const span = end.getTime() - start.getTime();
    if (span <= 0) return [];
    const slot = span / this.opts.clipsPerChannel;
    const items: MediaResourceItem[] = [];
    for (let i = 0; i < this.opts.clipsPerChannel; i++) {
      const s = new Date(start.getTime() + i * slot + 5_000);
      const e = new Date(s.getTime() + slot - 12_000);
      items.push({
        channel,
        startTime: s,
        endTime: e,
        alarmFlag: i % 5 === 3 ? 1 << 9 : 0,
        mediaType: 0,
        streamType: 0,
        memoryType: 1,
        fileSizeBytes: Math.round(38 * 1024 * 1024 + Math.random() * 22 * 1024 * 1024),
      });
    }
    return items;
  }

  // ---- media (JT/T 1078) ----
  private openMedia(channel: number): void {
    if (this.mediaSockets.has(channel)) return;
    const { host, mediaPort, terminalId } = this.opts;
    const socket = net.connect({ host, port: mediaPort }, () => {
      console.log(`${COLORS.out}${ts()} [sim] media socket open ch${channel} → ${host}:${mediaPort}${COLORS.reset}`);
      this.mediaSockets.set(channel, socket);
      this.startMediaFrames(channel, socket);
    });
    socket.setNoDelay(true);
    socket.on('error', (err) => console.log(`${COLORS.warn}${ts()} [sim] media error: ${err.message}${COLORS.reset}`));
    socket.on('close', () => {
      this.mediaSockets.delete(channel);
      console.log(`${COLORS.dim}${ts()} [sim] media socket closed ch${channel}${COLORS.reset}`);
    });
    void terminalId;
  }

  private closeMedia(channel: number): void {
    this.mediaSockets.get(channel)?.destroy();
    this.mediaSockets.delete(channel);
    if (!this.mediaSockets.size && this.mediaTimer) {
      clearInterval(this.mediaTimer);
      this.mediaTimer = undefined;
    }
  }

  /**
   * Emit compliant 1078 packets.  The payload is a synthetic HEVC bitstream
   * (IDR + VPS/SPS/PPS shapes) so the gateway's codec sniffing, keyframe
   * detection and Annex-B conversion run on realistic data.
   */
  private startMediaFrames(channel: number, socket: net.Socket): void {
    const interval = channel === 1 ? 1000 / 30 : 1000 / 25;
    let seqNo = 0;
    const timer = setInterval(() => {
      if (!socket.writable) return;
      seqNo++;
      const isIdr = seqNo % 30 === 1;
      const payload = isIdr ? buildHevcKeyframe(channel, seqNo) : buildHevcPFrame(channel, seqNo);
      const fragments = chunkBuffer(payload, 8 * 1024);
      fragments.forEach((frag, idx) => {
        const sub = fragments.length === 1 ? 0 : idx === 0 ? 1 : idx === fragments.length - 1 ? 2 : 3;
        const packet = buildVideoPacket({
          channel,
          sequence: seqNo,
          timestamp: seqNo * (channel === 1 ? 33 : 40),
          payload: frag,
          subpackage: sub,
          keyframe: isIdr,
        });
        socket.write(packet);
      });
      this.framesPerChannel.set(channel, seqNo);
    }, interval);
    timer.unref?.();
    // A single shared timer is enough; keep the latest so we can clear it.
    this.mediaTimer = timer;
  }

  private startTimers(): void {
    this.stopTimers();
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.opts.heartbeatMs);
    this.gpsTimer = setInterval(() => this.sendLocation(), this.opts.gpsMs);
    this.heartbeatTimer.unref?.();
    this.gpsTimer.unref?.();
    this.sendLocation();
    console.log(
      `${COLORS.dim}  heartbeat every ${this.opts.heartbeatMs / 1000}s, GPS every ${this.opts.gpsMs / 1000}s, ` +
        `media ${this.opts.media ? 'enabled' : 'disabled'}${COLORS.reset}`,
    );
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.gpsTimer) clearInterval(this.gpsTimer);
    this.heartbeatTimer = undefined;
    this.gpsTimer = undefined;
  }

  stop(): void {
    this.stopTimers();
    if (this.mediaTimer) clearInterval(this.mediaTimer);
    for (const ch of [...this.mediaSockets.keys()]) this.closeMedia(ch);
    this.socket?.destroy();
  }
}

export interface VideoPacketInput {
  channel: number;
  sequence: number;
  timestamp: number;
  payload: Buffer;
  subpackage: 0 | 1 | 2 | 3;
  keyframe: boolean;
}

/** Builds a 30-byte-header 1078 video packet (H.265, PT=99). */
export function buildVideoPacket(input: VideoPacketInput): Buffer {
  const w = new Writer();
  w.bytes(Buffer.from([0x30, 0x31, 0x63, 0x64])); // magic "01cd"
  w.u8(0x80); // V=2, P=0, X=0, CC=0
  w.u8(98); // PT=h264 marker; body dataType nibble says HEVC
  w.u16(input.sequence & 0xffff);
  w.u32(input.timestamp >>> 0);
  w.u32(0x0000beef); // ssrc
  w.u8((0x1 << 4) | input.subpackage); // dataType = 1 (video)
  w.u16(input.sequence & 0xffff);
  w.u8(input.channel);
  w.u8(0); // stream type main
  w.u32(input.timestamp >>> 0);
  w.u32(input.keyframe ? input.timestamp >>> 0 : 0);
  w.u16(input.payload.length);
  w.bytes(input.payload);
  return w.toBuffer();
}

/** Builds a 26-byte-header 1078 audio packet (G.711A). */
export function buildAudioPacket(channel: number, sequence: number, pcmu: Buffer, timestamp: number): Buffer {
  const w = new Writer();
  w.bytes(Buffer.from([0x30, 0x31, 0x63, 0x64]));
  w.u8(0x80);
  w.u8(6); // PT = G.711A
  w.u16(sequence & 0xffff);
  w.u32(timestamp >>> 0);
  w.u32(0x0000beef);
  w.u8(0x30 | 0); // dataType = 3 (audio), atomic
  w.u8(0x60); // format 6 (G.711A), mono
  w.u16(sequence & 0xffff);
  w.u8(channel);
  w.u8(0);
  w.u32(timestamp >>> 0);
  w.u16(pcmu.length);
  w.bytes(pcmu);
  return w.toBuffer();
}

function chunkBuffer(buf: Buffer, size: number): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, i + size));
  return out.length ? out : [buf];
}

const ANNEXB = Buffer.from([0x00, 0x00, 0x00, 0x01]);

/** Synthetic HEVC VPS + SPS + PPS + IDR slice, Annex-B framed. */
export function buildHevcKeyframe(channel: number, frameNo: number): Buffer {
  const vps = Buffer.concat([ANNEXB, Buffer.from([0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x02, 0x60]), randomBytes(18)]);
  // NAL header + a minimal VUI. The literal must not contain an unescaped
  // `00 00 01`: an earlier version ended this run with ...b0 00 00, and the
  // following random byte turned it into a phantom start code, so splitting the
  // frame produced 5 NAL units instead of 4 about 1 run in 300.
  const sps = Buffer.concat([
    ANNEXB,
    Buffer.from([0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0xb0, 0x00, 0x03]),
    randomBytes(channel === 1 ? 26 : 18),
  ]);
  const pps = Buffer.concat([ANNEXB, Buffer.from([0x44, 0x01, 0xc0, 0x73, 0xc0, 0x89]), randomBytes(8)]);
  // IDR_W_RADL (nal type 19)
  const idr = Buffer.concat([
    ANNEXB,
    Buffer.from([0x26, 0x01, channel === 1 ? 0xaf : 0x9e, 0x12]),
    randomBytes(channel === 1 ? 48_000 : 24_000),
    Buffer.from([frameNo & 0xff]),
  ]);
  return Buffer.concat([vps, sps, pps, idr]);
}

/** Synthetic HEVC TRAIL_R (nal type 1) P-frame. */
export function buildHevcPFrame(channel: number, frameNo: number): Buffer {
  return Buffer.concat([
    ANNEXB,
    Buffer.from([0x02, 0x01, 0xd0, 0x09]),
    randomBytes(channel === 1 ? 9_000 : 4_500),
    Buffer.from([frameNo & 0xff]),
  ]);
}

/**
 * Random NAL payload bytes, with emulation prevention applied.
 *
 * H.264/H.265 forbid the byte sequences `00 00 00`, `00 00 01`, `00 00 02` and
 * `00 00 03` inside a NAL unit; real encoders escape them with an emulation
 * prevention byte (00 00 03 xx). Raw random bytes hit `00 00 01` often enough
 * that a 24 KB frame contains one roughly 1 run in 250, which made the Annex-B
 * splitter see a phantom NAL and broke tests intermittently (~1 in 240 frames).
 * Emitting conforming data makes the simulator behave like a real camera and
 * removes the flake at its source rather than loosening the assertion.
 */
function randomBytes(n: number): Buffer {
  const out: number[] = [];
  let zeroRun = 0;
  while (out.length < n) {
    const byte = (Math.random() * 256) & 0xff;
    if (zeroRun >= 2 && byte <= 0x03) {
      // Escape: emit 00 00 03 and start the run over.
      out.push(0x03);
      zeroRun = 0;
      continue;
    }
    out.push(byte);
    zeroRun = byte === 0x00 ? zeroRun + 1 : 0;
  }
  return Buffer.from(out.slice(0, n));
}

// ---- CLI ----
if (require.main === module || process.argv[1]?.endsWith('deviceSimulator.ts')) {
  const opts = parseArgs(process.argv.slice(2));
  console.log(
    `${COLORS.dim}BSJ T98 simulator · id=${opts.terminalId} → ${opts.host}:${opts.port} (media :${opts.mediaPort})` +
      `${opts.alarms.size ? ` · noise=${[...opts.alarms].join(',')}` : ''}${COLORS.reset}`,
  );
  const sim = new T98Simulator(opts);
  sim.connect();
  const bye = () => {
    sim.stop();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  void stringToBcd;
  void encodeRegisterReply;
}
