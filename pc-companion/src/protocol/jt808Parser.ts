/**
 * JT/T 808-2019 framing + message body codecs.
 *
 * Frame layout (everything between the 0x7E flags):
 *
 *   消息头  msgId(u16) | msgBodyProps(u16) | [subpackage: total(u16) seq(u16)]
 *           terminalId(BCD[6]) | msgSeq(u16) | [body]
 *           | checksum(u8, XOR of header..body)
 *
 * `msgBodyProps` packs the body length in its low 10 bits, the encryption mode
 * in bits 10-12 and the "body is fragmented" flag in bit 13.
 *
 * The T98 firmware in the field still speaks the 2013 layout (no protocol
 * version byte), which is what we implement — the 2019 additions are optional
 * and the dashcam never sends them.
 */
import { Reader, Writer, hex, xorChecksum } from './binary';
import { bcdToString, decodeJtTime, encodeJtTime, normalizeTerminalId, stringToBcd } from './bcd';

export const FLAG = 0x7e;
export const ESC = 0x7d;

export enum MsgId {
  /** 终端通用应答 */
  TerminalGeneralReply = 0x0001,
  /** 平台通用应答 */
  PlatformGeneralReply = 0x8001,
  /** 终端心跳 */
  Heartbeat = 0x0002,
  /** 终端注册 */
  Register = 0x0100,
  /** 终端注册应答 */
  RegisterReply = 0x8100,
  /** 终端注销 */
  Unregister = 0x0003,
  /** 终端鉴权 */
  Auth = 0x0102,
  /** 位置信息汇报 */
  LocationReport = 0x0200,
  /** 查询终端参数 */
  QueryTerminalParams = 0x8104,
  /** 查询终端参数应答 */
  QueryTerminalParamsReply = 0x0104,
  /** 设置终端参数 */
  SetTerminalParams = 0x8103,
  /** 终端属性查询 */
  QueryTerminalAttributes = 0x8106,
  TerminalAttributesReply = 0x0107,
  /** 位置信息查询 */
  QueryLocation = 0x8201,
  /** 文本下发 */
  TextDispatch = 0x8300,
  /** 终端控制（重启/关机/恢复出厂） */
  TerminalControl = 0x8105,
  /** 事件设置 / 上报 */
  EventReport = 0x0301,
  /** 行驶记录仪参数查询 */
  QueryDriveRecorder = 0x8700,
  DriveRecorderReply = 0x0700,

  // ---- JT/T 1078 附加（808 通道内承载的媒体信令） ----
  /** 音视频实时传输启动 */
  StartRealtimeAV = 0x9101,
  /** 音视频实时传输控制 */
  ControlRealtimeAV = 0x9102,
  /** 音视频实时传输状态通知 */
  RealtimeAVStatus = 0x9105,
  /** 音视频实时流关闭通知 */
  RealtimeAVClose = 0x9106,
  /** 远程录像回放请求 */
  PlaybackRequest = 0x9201,
  /** 远程录像回放控制 */
  PlaybackControl = 0x9202,
  /** 文件上传完成通知 */
  FileUploadComplete = 0x9212,
  /** 音视频资源列表查询 */
  ResourceListQuery = 0x9205,
  /** 音视频资源列表应答 */
  ResourceListReply = 0x1205,
  /** 文件上传指令 */
  FileUploadCommand = 0x9206,
  /** 文件上传完成应答 */
  FileUploadCompleteReply = 0x1206,
  /** 查询资源总数 */
  ResourceCountQuery = 0x9204,
  ResourceCountReply = 0x1204,
  /** 主动上报报警附件 */
  AlarmAttachment = 0x1210,
  /** 终端上行透传 */
  Passthrough = 0x0900,
  PassthroughReply = 0x8900,
}

export const MSG_NAMES: Record<number, string> = {
  [MsgId.TerminalGeneralReply]: 'TerminalGeneralReply',
  [MsgId.PlatformGeneralReply]: 'PlatformGeneralReply',
  [MsgId.Heartbeat]: 'Heartbeat',
  [MsgId.Register]: 'Register',
  [MsgId.RegisterReply]: 'RegisterReply',
  [MsgId.Unregister]: 'Unregister',
  [MsgId.Auth]: 'Auth',
  [MsgId.LocationReport]: 'LocationReport',
  [MsgId.QueryTerminalParams]: 'QueryTerminalParams',
  [MsgId.QueryTerminalParamsReply]: 'QueryTerminalParamsReply',
  [MsgId.SetTerminalParams]: 'SetTerminalParams',
  [MsgId.QueryTerminalAttributes]: 'QueryTerminalAttributes',
  [MsgId.TerminalAttributesReply]: 'TerminalAttributesReply',
  [MsgId.QueryLocation]: 'QueryLocation',
  [MsgId.TextDispatch]: 'TextDispatch',
  [MsgId.TerminalControl]: 'TerminalControl',
  [MsgId.EventReport]: 'EventReport',
  [MsgId.StartRealtimeAV]: 'StartRealtimeAV',
  [MsgId.ControlRealtimeAV]: 'ControlRealtimeAV',
  [MsgId.RealtimeAVStatus]: 'RealtimeAVStatus',
  [MsgId.RealtimeAVClose]: 'RealtimeAVClose',
  [MsgId.PlaybackRequest]: 'PlaybackRequest',
  [MsgId.PlaybackControl]: 'PlaybackControl',
  [MsgId.ResourceListQuery]: 'ResourceListQuery',
  [MsgId.ResourceListReply]: 'ResourceListReply',
  [MsgId.FileUploadCommand]: 'FileUploadCommand',
  [MsgId.FileUploadComplete]: 'FileUploadComplete',
  [MsgId.FileUploadCompleteReply]: 'FileUploadCompleteReply',
  [MsgId.ResourceCountQuery]: 'ResourceCountQuery',
  [MsgId.ResourceCountReply]: 'ResourceCountReply',
  [MsgId.Passthrough]: 'Passthrough',
};

export function msgName(id: number): string {
  return MSG_NAMES[id] ?? `0x${id.toString(16).padStart(4, '0').toUpperCase()}`;
}

export interface Jt808Header {
  msgId: number;
  bodyLength: number;
  encryption: number;
  fragmented: boolean;
  subpackageTotal?: number;
  subpackageIndex?: number;
  terminalId: string;
  msgSeq: number;
}

export interface Jt808Frame {
  header: Jt808Header;
  body: Buffer;
  /** Raw unescaped frame bytes (header + body + checksum), useful for the hex inspector. */
  raw: Buffer;
}

export class ChecksumError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`JT/T 808 checksum mismatch: expected 0x${expected.toString(16)}, got 0x${actual.toString(16)}`);
  }
}

/** 0x7D escape: 0x7D 0x01 -> 0x7E, 0x7D 0x02 -> 0x7D. */
export function unescape(buf: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b === ESC) {
      const next = buf[i + 1];
      if (next === 0x01) {
        out.push(FLAG);
        i++;
      } else if (next === 0x02) {
        out.push(ESC);
        i++;
      } else {
        out.push(b); // malformed escape — keep raw, parser will reject checksum
      }
    } else {
      out.push(b);
    }
  }
  return Buffer.from(out);
}

export function escape(buf: Buffer): Buffer {
  const out: number[] = [];
  for (const b of buf) {
    if (b === FLAG) out.push(ESC, 0x01);
    else if (b === ESC) out.push(ESC, 0x02);
    else out.push(b);
  }
  return Buffer.from(out);
}

export function parseHeader(r: Reader): Jt808Header {
  const msgId = r.u16();
  const props = r.u16();
  const bodyLength = props & 0x03ff;
  const encryption = (props >> 10) & 0x07;
  const fragmented = ((props >> 13) & 0x01) === 1;
  let subpackageTotal: number | undefined;
  let subpackageIndex: number | undefined;
  if (fragmented) {
    subpackageTotal = r.u16();
    subpackageIndex = r.u16();
  }
  const terminalId = normalizeTerminalId(bcdToString(r.bytes(6)));
  const msgSeq = r.u16();
  return { msgId, bodyLength, encryption, fragmented, subpackageTotal, subpackageIndex, terminalId, msgSeq };
}

/** Parse one unescaped frame (the bytes between the flags, checksum included). */
export function parseFrame(raw: Buffer): Jt808Frame {
  if (raw.length < 13) throw new RangeError(`JT/T 808 frame too short (${raw.length} bytes)`);
  const expected = raw[raw.length - 1]!;
  const payload = raw.subarray(0, raw.length - 1);
  const actual = xorChecksum(payload);
  if (expected !== actual) throw new ChecksumError(expected, actual);
  const r = new Reader(payload);
  const header = parseHeader(r);
  const body = r.rest();
  if (body.length !== header.bodyLength) {
    // Real firmware occasionally sends a short final packet; keep the bytes but
    // report the declared length so the decoder can be defensive.
    header.bodyLength = body.length;
  }
  return { header, body, raw };
}

export interface EncodeInit {
  msgId: number;
  terminalId: string;
  msgSeq: number;
  body?: Buffer;
  encryption?: number;
  subpackage?: { total: number; index: number };
}

/** Encode a full 0x7E ... 0x7E frame ready for the wire. */
export function encodeFrame(init: EncodeInit): Buffer {
  const body = init.body ?? Buffer.alloc(0);
  let props = body.length & 0x03ff;
  props |= ((init.encryption ?? 0) & 0x07) << 10;
  if (init.subpackage) props |= 1 << 13;

  const w = new Writer();
  w.u16(init.msgId).u16(props);
  if (init.subpackage) w.u16(init.subpackage.total).u16(init.subpackage.index);
  w.bytes(stringToBcd(normalizeTerminalId(init.terminalId))).u16(init.msgSeq & 0xffff);
  w.bytes(body);
  const head = w.toBuffer();
  const withSum = Buffer.concat([head, Buffer.from([xorChecksum(head)])]);
  return Buffer.concat([Buffer.from([FLAG]), escape(withSum), Buffer.from([FLAG])]);
}

export interface EncodeOptions {
  terminalId: string;
  msgSeq: number;
  /** Body length at which we start fragmenting (some terminals choke past 1KB). */
  maxBody?: number;
}

/** Encode possibly-fragmented frames. Returns one frame per subpackage. */
export function encodeMessage(msgId: number, body: Buffer, opts: EncodeOptions): Buffer[] {
  const maxBody = opts.maxBody ?? 1024;
  if (body.length <= maxBody) {
    return [encodeFrame({ msgId, terminalId: opts.terminalId, msgSeq: opts.msgSeq, body })];
  }
  const total = Math.ceil(body.length / maxBody);
  const frames: Buffer[] = [];
  for (let i = 0; i < total; i++) {
    frames.push(
      encodeFrame({
        msgId,
        terminalId: opts.terminalId,
        msgSeq: (opts.msgSeq + i) & 0xffff,
        body: body.subarray(i * maxBody, (i + 1) * maxBody),
        subpackage: { total, index: i + 1 },
      }),
    );
  }
  return frames;
}

/**
 * Incremental framer for a TCP stream: accumulates bytes, extracts every
 * complete `7E ... 7E` frame and hands back leftovers for the next chunk.
 */
export class FrameSplitter {
  private buf = Buffer.alloc(0);
  private readonly max = 1024 * 1024;

  /**
   * Locate the closing 0x7E, skipping escape pairs.  A naive `indexOf(0x7E)`
   * finds the 0x7E *inside* a `0x7D 0x01` pair and truncates the frame — the
   * classic JT/T 808 desync bug.
   */
  private findClosingFlag(from: number): number {
    for (let i = from; i < this.buf.length; i++) {
      const b = this.buf[i]!;
      if (b === ESC) {
        i++; // skip the escaped byte
        continue;
      }
      if (b === FLAG) return i;
    }
    return -1;
  }

  push(chunk: Buffer): Buffer[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const frames: Buffer[] = [];
    for (;;) {
      const start = this.buf.indexOf(FLAG);
      if (start < 0) {
        this.buf = Buffer.alloc(0);
        break;
      }
      const end = this.findClosingFlag(start + 1);
      if (end < 0) {
        this.buf = this.buf.subarray(start);
        break;
      }
      const inner = this.buf.subarray(start + 1, end);
      this.buf = this.buf.subarray(end + 1);
      // 0x7E/0x7D inside the body arrive escaped; the parser (and the checksum)
      // operate on the *unescaped* form.  Getting this wrong silently breaks
      // every frame whose GPS/alarm bytes happen to contain those values.
      if (inner.length > 0) frames.push(unescape(inner));
    }
    if (this.buf.length > this.max) this.buf = Buffer.alloc(0); // desync protection
    return frames;
  }
}

// ---------------------------------------------------------------------------
// Body codecs
// ---------------------------------------------------------------------------

export interface LocationReport {
  alarm: number;
  status: number;
  latitude: number;
  longitude: number;
  altitude: number;
  speedKmh: number;
  heading: number;
  time: Date;
  mileageKm?: number;
  fuelPercent?: number;
  analogVideoState?: number;
  alarmFlags: AlarmFlags;
  statusFlags: StatusFlags;
}

export interface AlarmFlags {
  emergency: boolean;
  overspeed: boolean;
  fatigueDriving: boolean;
  gnssFault: boolean;
  gnssAntennaCut: boolean;
  mainPowerDisconnect: boolean;
  mainPowerLowVoltage: boolean;
  cameraFault: boolean;
  videoLoss: boolean;
  mediaStorageFault: boolean;
  mediaStorageFull: boolean;
  illegalCard: boolean;
  cameraOcclusion: boolean;
  otherDeviceFault: boolean;
  raw: number;
}

export interface StatusFlags {
  accOn: boolean;
  positioned: boolean;
  southLatitude: boolean;
  westLongitude: boolean;
  running: boolean;
  raw: number;
}

/** Bit 0..31 alarm semantics from JT/T 808 表 19. */
export function decodeAlarm(alarm: number): AlarmFlags {
  const bit = (n: number) => ((alarm >>> n) & 1) === 1;
  return {
    emergency: bit(0),
    overspeed: bit(1),
    fatigueDriving: bit(2),
    gnssFault: bit(4),
    gnssAntennaCut: bit(5),
    mainPowerDisconnect: bit(6),
    mainPowerLowVoltage: bit(7),
    cameraFault: bit(8),
    videoLoss: bit(9),
    mediaStorageFault: bit(11),
    mediaStorageFull: bit(12),
    illegalCard: bit(14),
    cameraOcclusion: bit(18),
    otherDeviceFault: bit(22),
    raw: alarm,
  };
}

/** Bit 0..15 status semantics from JT/T 808 表 20. */
export function decodeStatus(status: number): StatusFlags {
  const bit = (n: number) => ((status >>> n) & 1) === 1;
  return {
    accOn: bit(0),
    positioned: bit(1),
    southLatitude: bit(2),
    westLongitude: bit(3),
    running: bit(8),
    raw: status,
  };
}

/** 0x0200 basic location report + the common extra items the T98 sends. */
export function decodeLocationReport(body: Buffer): LocationReport {
  const r = new Reader(body);
  const alarm = r.u32();
  const status = r.u32();
  let lat = r.u32() / 1e6;
  let lon = r.u32() / 1e6;
  const altitude = r.u16();
  const speedKmh = r.u16() / 10;
  const heading = r.u16();
  const time = decodeJtTime(r.bytes(6));

  const statusFlags = decodeStatus(status);
  if (statusFlags.southLatitude) lat = -Math.abs(lat);
  if (statusFlags.westLongitude) lon = -Math.abs(lon);

  const out: LocationReport = {
    alarm,
    status,
    latitude: Number(lat.toFixed(6)),
    longitude: Number(lon.toFixed(6)),
    altitude,
    speedKmh,
    heading,
    time,
    alarmFlags: decodeAlarm(alarm),
    statusFlags,
  };

  while (r.remaining >= 2) {
    const id = r.u8();
    const len = r.u8();
    if (r.remaining < len) break;
    const value = r.bytes(len);
    switch (id) {
      case 0x01:
        if (len >= 4) out.mileageKm = value.readUInt32BE(0) / 10;
        break;
      case 0x02:
        if (len >= 2) out.fuelPercent = value.readUInt16BE(0) / 10;
        break;
      case 0x30:
        if (len >= 1) out.analogVideoState = value[0]!;
        break;
      default:
        break;
    }
  }
  return out;
}

export interface LocationReportInput {
  alarm: number;
  status: number;
  latitude: number;
  longitude: number;
  altitude: number;
  speedKmh: number;
  heading: number;
  time: Date;
  mileageKm?: number;
}

/** Encode a 0x0200 body (used by the simulator and by our round-trip tests). */
export function encodeLocationReport(input: LocationReportInput): Buffer {
  const w = new Writer()
    .u32(input.alarm)
    .u32(input.status)
    .u32(Math.round(Math.abs(input.latitude) * 1e6))
    .u32(Math.round(Math.abs(input.longitude) * 1e6))
    .u16(Math.round(input.altitude))
    .u16(Math.round(input.speedKmh * 10))
    .u16(Math.round(input.heading))
    .bytes(encodeJtTime(input.time));
  if (input.mileageKm !== undefined) {
    w.u8(0x01).u8(4).u32(Math.round(input.mileageKm * 10));
  }
  return w.toBuffer();
}

export interface RegisterInfo {
  provinceId: number;
  cityId: number;
  manufacturerId: string;
  terminalModel: string;
  terminalId: string;
  plateColor: number;
  plate: string;
}

/**
 * 0x0100 body. Firmware revisions disagree about the fixed field widths of the
 * terminal id (7 bytes per the standard, 8-12 in the wild), so every read is
 * clamped to what is actually left in the buffer rather than throwing.
 */
export function decodeRegister(body: Buffer): RegisterInfo {
  const r = new Reader(body);
  const take = (n: number) => r.string(Math.min(n, r.remaining));
  const provinceId = r.remaining >= 2 ? r.u16() : 0;
  const cityId = r.remaining >= 2 ? r.u16() : 0;
  const manufacturerId = take(5);
  const terminalModel = take(20);
  const terminalId = take(7);
  const plateColor = r.remaining > 0 ? r.u8() : 0;
  const plate = take(20);
  return { provinceId, cityId, manufacturerId, terminalModel, terminalId, plateColor, plate };
}

export function encodeRegisterReply(seq: number, result: number, token: string): Buffer {
  return new Writer().u16(seq).u8(result).string(token.slice(0, 32), 'ascii').toBuffer();
}

export function decodeAuth(body: Buffer): { token: string; imei: string } {
  const token = body.subarray(0, Math.min(body.length, 32)).toString('latin1').replace(/\u0000+$/g, '');
  const imei = body.length > 32 ? body.subarray(32).toString('latin1').trim() : '';
  return { token, imei };
}

export function encodeGeneralReply(seq: number, replyMsgId: number, result: number): Buffer {
  return new Writer().u16(seq).u16(replyMsgId).u8(result).toBuffer();
}

export function decodeGeneralReply(body: Buffer): { seq: number; msgId: number; result: number } {
  const r = new Reader(body);
  return { seq: r.u16(), msgId: r.u16(), result: r.u8() };
}

/** 0x9101 音视频实时传输启动 */
export interface StartRealtimeAV {
  serverIp: string;
  tcpPort: number;
  udpPort: number;
  channel: number;
  dataType: number; // 0=AV 1=video-only 2=audio-only 3=intercom
  streamType: number; // 0=main 1=sub
}

export function encodeStartRealtimeAV(av: StartRealtimeAV): Buffer {
  const ip = av.serverIp.split('.').map((n) => parseInt(n, 10) & 0xff);
  const w = new Writer();
  w.u8(ip[0] ?? 0).u8(ip[1] ?? 0).u8(ip[2] ?? 0).u8(ip[3] ?? 0);
  w.u16(av.tcpPort).u16(av.udpPort);
  w.u8(av.channel).u8(av.dataType).u8(av.streamType);
  return w.toBuffer();
}

export function decodeStartRealtimeAV(body: Buffer): StartRealtimeAV {
  const r = new Reader(body);
  const serverIp = `${r.u8()}.${r.u8()}.${r.u8()}.${r.u8()}`;
  return {
    serverIp,
    tcpPort: r.u16(),
    udpPort: r.u16(),
    channel: r.u8(),
    dataType: r.u8(),
    streamType: r.u8(),
  };
}

/** 0x9102 音视频实时传输控制 */
export enum AVControl {
  Close = 0,
  SwitchStream = 1,
  Pause = 2,
  Resume = 3,
}

export interface ControlRealtimeAV {
  channel: number;
  command: AVControl;
  /** For SwitchStream: 0=main, 1=sub. */
  streamType: number;
}

export function encodeControlRealtimeAV(c: ControlRealtimeAV): Buffer {
  return new Writer().u8(c.channel).u8(c.command).u8(c.streamType).toBuffer();
}

export function decodeControlRealtimeAV(body: Buffer): ControlRealtimeAV {
  const r = new Reader(body);
  return { channel: r.u8(), command: r.u8() as AVControl, streamType: r.u8() };
}

/** 0x9105 实时音视频状态通知 (device -> platform). */
export interface RealtimeAVStatus {
  channel: number;
  dataType: number;
  result: number;
}

export function decodeRealtimeAVStatus(body: Buffer): RealtimeAVStatus {
  const r = new Reader(body);
  return { channel: r.u8(), dataType: r.u8(), result: r.u8() };
}

export enum StreamDataType {
  AV = 0,
  Video = 1,
  Audio = 2,
  Intercom = 3,
}

export enum StreamQuality {
  Main = 0,
  Sub = 1,
}

export const CHANNEL_FRONT = 1;
export const CHANNEL_CABIN = 2;

/** 0x9201 远程录像回放请求 */
export interface PlaybackRequest {
  serverIp: string;
  tcpPort: number;
  channel: number;
  /** 0 = realtime AV, 1 = playback by time. */
  dataType: number;
  streamType: number;
  startTime: Date;
  endTime: Date;
  /** Multiplier * 10 (0x0A = 1x). */
  speed: number;
}

export function encodePlaybackRequest(p: PlaybackRequest): Buffer {
  const ip = p.serverIp.split('.').map((n) => parseInt(n, 10) & 0xff);
  return new Writer()
    .u8(ip[0] ?? 0)
    .u8(ip[1] ?? 0)
    .u8(ip[2] ?? 0)
    .u8(ip[3] ?? 0)
    .u16(p.tcpPort)
    .u8(p.channel)
    .u8(p.dataType)
    .u8(p.streamType)
    .bytes(encodeJtTime(p.startTime))
    .bytes(encodeJtTime(p.endTime))
    .u8(p.speed)
    .toBuffer();
}

export function decodePlaybackRequest(body: Buffer): PlaybackRequest {
  const r = new Reader(body);
  const serverIp = `${r.u8()}.${r.u8()}.${r.u8()}.${r.u8()}`;
  return {
    serverIp,
    tcpPort: r.u16(),
    channel: r.u8(),
    dataType: r.u8(),
    streamType: r.u8(),
    startTime: decodeJtTime(r.bytes(6)),
    endTime: decodeJtTime(r.bytes(6)),
    speed: r.remaining > 0 ? r.u8() / 10 : 1,
  };
}

/** 0x9202 远程录像回放控制 */
export enum PlaybackCommand {
  Start = 0,
  Pause = 1,
  Stop = 2,
  FastForward = 3,
  KeyFrameForward = 4,
  KeyFrameBackward = 5,
  Seek = 6,
}

export interface PlaybackControl {
  channel: number;
  command: PlaybackCommand;
  speed?: number;
  seekTime?: Date;
}

export function encodePlaybackControl(c: PlaybackControl): Buffer {
  const w = new Writer().u8(c.channel).u8(c.command);
  if (c.command === PlaybackCommand.FastForward) w.u8(c.speed ?? 1);
  else if (c.command === PlaybackCommand.Seek) w.bytes(encodeJtTime(c.seekTime ?? new Date()));
  return w.toBuffer();
}

export function decodePlaybackControl(body: Buffer): PlaybackControl {
  const r = new Reader(body);
  const channel = r.u8();
  const command = r.u8() as PlaybackCommand;
  const out: PlaybackControl = { channel, command };
  if (command === PlaybackCommand.FastForward && r.remaining > 0) out.speed = r.u8();
  else if (command === PlaybackCommand.Seek && r.remaining >= 6) out.seekTime = decodeJtTime(r.bytes(6));
  return out;
}

/** 0x9205 音视频资源列表查询 */
export interface ResourceListQuery {
  channel: number;
  startTime: Date;
  endTime: Date;
  alarmFlag?: number; // 0x00 all, 0x01 alarm only
  mediaType: number; // 0 audio+video, 1 video, 2 audio
  streamType: number;
  memoryType: number; // 0 all, 1 primary(主存储器)
}

export function encodeResourceListQuery(q: ResourceListQuery): Buffer {
  return new Writer()
    .u8(q.channel)
    .bytes(encodeJtTime(q.startTime))
    .bytes(encodeJtTime(q.endTime))
    .u8(q.alarmFlag ?? 0)
    .u8(q.mediaType)
    .u8(q.streamType)
    .u8(q.memoryType)
    .toBuffer();
}

export function decodeResourceListQuery(body: Buffer): ResourceListQuery {
  const r = new Reader(body);
  return {
    channel: r.u8(),
    startTime: decodeJtTime(r.bytes(6)),
    endTime: decodeJtTime(r.bytes(6)),
    alarmFlag: r.remaining > 0 ? r.u8() : 0,
    mediaType: r.remaining > 0 ? r.u8() : 0,
    streamType: r.remaining > 0 ? r.u8() : 0,
    memoryType: r.remaining > 0 ? r.u8() : 0,
  };
}

export interface MediaResourceItem {
  channel: number;
  startTime: Date;
  endTime: Date;
  alarmFlag: number;
  mediaType: number;
  streamType: number;
  memoryType: number;
  fileSizeBytes: number;
}

/** 0x1205 音视频资源列表应答 */
export function decodeResourceList(body: Buffer): { seq: number; total: number; items: MediaResourceItem[] } {
  const r = new Reader(body);
  const seq = r.u16();
  const total = r.u32();
  const items: MediaResourceItem[] = [];
  // Fixed 24-byte item: ch(1) + start(6) + end(6) + alarm(4) + type(1+1+1) + size(4)
  while (r.remaining >= 24) {
    const channel = r.u8();
    const startTime = decodeJtTime(r.bytes(6));
    const endTime = decodeJtTime(r.bytes(6));
    const alarmFlag = r.u32();
    const mediaType = r.u8();
    const streamType = r.u8();
    const memoryType = r.u8();
    const fileSizeBytes = r.u32();
    items.push({ channel, startTime, endTime, alarmFlag, mediaType, streamType, memoryType, fileSizeBytes });
  }
  return { seq, total, items };
}

export function encodeResourceList(
  seq: number,
  items: MediaResourceItem[],
): Buffer {
  const w = new Writer().u16(seq).u32(items.length);
  for (const it of items) {
    w.u8(it.channel)
      .bytes(encodeJtTime(it.startTime))
      .bytes(encodeJtTime(it.endTime))
      .u32(it.alarmFlag)
      .u8(it.mediaType)
      .u8(it.streamType)
      .u8(it.memoryType)
      .u32(it.fileSizeBytes);
  }
  return w.toBuffer();
}

/** 0x8103 设置终端参数 — key/value TLV where key is a u32. */
export const PARAM_IDS = {
  heartbeatInterval: 0x0001,
  tcpRetransmit: 0x0003,
  apn: 0x0011,
  apnUser: 0x0012,
  apnPassword: 0x0013,
  mainServerHost: 0x0018,
  mainServerTcpPort: 0x0019,
  mainServerUdpPort: 0x001a,
  backupServerHost: 0x0027,
  backupServerTcpPort: 0x0028,
  channel1Resolution: 0x0029,
  defaultReportInterval: 0x002c,
  sleepReportInterval: 0x002d,
  emergencyReportInterval: 0x002e,
  lowVoltageThreshold: 0x00e0, // 电瓶低压保护阈值 (0.1V)
  shutdownDelay: 0x00e1,
  videoChannelCount: 0x0076,
  cameraOcclusionAlarm: 0x0077,
  timingRecord: 0x0078,
  audioOutputVolume: 0x00e2,
} as const;

export type ParamId = number;

export function encodeParamsBody(values: Map<number, Buffer>): Buffer {
  const w = new Writer().u8(values.size);
  for (const [id, value] of values) w.u32(id).u8(value.length).bytes(value);
  return w.toBuffer();
}

export function decodeParamsBody(body: Buffer): Map<number, Buffer> {
  const r = new Reader(body);
  const count = r.u8();
  const out = new Map<number, Buffer>();
  for (let i = 0; i < count && r.remaining >= 5; i++) {
    const id = r.u32();
    const len = r.u8();
    out.set(id, r.bytes(Math.min(len, r.remaining)));
  }
  return out;
}

export function encodeParamString(id: number, value: string): [number, Buffer] {
  return [id, Buffer.from(value, 'latin1')];
}
export function encodeParamU32(id: number, value: number): [number, Buffer] {
  return [id, new Writer().u32(value).toBuffer()];
}
export function encodeParamU16(id: number, value: number): [number, Buffer] {
  return [id, new Writer().u16(value).toBuffer()];
}

export interface ParamSnapshot {
  heartbeatInterval?: number;
  apn?: string;
  apnUser?: string;
  mainServerHost?: string;
  mainServerTcpPort?: number;
  backupServerHost?: string;
  lowVoltageThreshold?: number;
  videoChannelCount?: number;
}

export function interpretParams(params: Map<number, Buffer>): ParamSnapshot {
  const num = (id: number, bytes: number) => {
    const b = params.get(id);
    if (!b) return undefined;
    if (bytes === 1) return b.length >= 1 ? b[0]! : undefined;
    if (bytes === 2) return b.length >= 2 ? b.readUInt16BE(0) : undefined;
    if (bytes === 4) return b.length >= 4 ? b.readUInt32BE(0) : undefined;
    return undefined;
  };
  const str = (id: number) => {
    const b = params.get(id);
    return b ? b.toString('latin1').replace(/\u0000+$/g, '') : undefined;
  };
  const out: ParamSnapshot = {
    heartbeatInterval: num(PARAM_IDS.heartbeatInterval, 4),
    apn: str(PARAM_IDS.apn),
    apnUser: str(PARAM_IDS.apnUser),
    mainServerHost: str(PARAM_IDS.mainServerHost),
    mainServerTcpPort: num(PARAM_IDS.mainServerTcpPort, 4),
    backupServerHost: str(PARAM_IDS.backupServerHost),
    lowVoltageThreshold: num(PARAM_IDS.lowVoltageThreshold, 2),
    videoChannelCount: num(PARAM_IDS.videoChannelCount, 1),
  };
  if (out.lowVoltageThreshold !== undefined) out.lowVoltageThreshold = out.lowVoltageThreshold / 10;
  return out;
}

/** 0x8105 终端控制 */
export enum TerminalControlCommand {
  Disable = 0x01,
  Enable = 0x02,
  TemporaryPositionTrack = 0x03,
  Reboot = 0x04,
  Shutdown = 0x05,
  FactoryReset = 0x06,
  RestoreTerminalParams = 0x07,
}

export function encodeTerminalControl(command: TerminalControlCommand, param?: string): Buffer {
  const w = new Writer().u8(command);
  if (param) w.string(param, 'latin1');
  return w.toBuffer();
}

/** 0x8300 文本信息下发 */
export enum TextFlag {
  TerminalDisplay = 0x01,
  TerminalTTS = 0x02,
  AdScreen = 0x04,
  Emergency = 0x08,
  CanBeServed = 0x10,
}

export function encodeTextDispatch(flag: number, text: string): Buffer {
  return new Writer().u8(flag).string(text, 'latin1').toBuffer();
}

/** Human readable one-liner for logs / the packet inspector. */
export function describeFrame(frame: Jt808Frame): string {
  return `${msgName(frame.header.msgId)} id=${frame.header.terminalId} seq=${frame.header.msgSeq} body=${
    frame.body.length
  }B ${hex(frame.body.subarray(0, 24))}${frame.body.length > 24 ? ' …' : ''}`;
}
