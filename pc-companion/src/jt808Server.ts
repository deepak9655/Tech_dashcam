import net from 'node:net';
import { EventEmitter } from 'node:events';
import type { GatewayConfig } from './config';
import type { DeviceSession, GatewayState } from './state';
import { shortHex } from './state';
import { bus } from './bus';
import { Logger } from './util/logger';
import {
  ChecksumError,
  FrameSplitter,
  MsgId,
  decodeAuth,
  decodeLocationReport,
  decodeParamsBody,
  decodeRegister,
  decodeResourceList,
  describeFrame,
  encodeFrame,
  encodeGeneralReply,
  encodeMessage,
  encodeParamsBody,
  encodeRegisterReply,
  encodeResourceListQuery,
  interpretParams,
  msgName,
  parseFrame,
  type Jt808Frame,
  type ParamSnapshot,
  type MediaResourceItem,
} from './protocol/jt808Parser';
import { hex } from './protocol/binary';

const log = new Logger('jt808');

interface PendingReply {
  resolve: (frame: Jt808Frame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  matchMsgId: number;
}

export interface DeviceConnection {
  terminalId: string;
  socket: net.Socket;
  remote: string;
  connectedAt: number;
  splitter: FrameSplitter;
  seq: number;
  authenticated: boolean;
}

/** Commands PC/Android can push to a terminal. */
export type CommandName =
  | 'reboot'
  | 'formatSd'
  | 'queryParams'
  | 'setParams'
  | 'queryLocation'
  | 'queryAttributes'
  | 'text'
  | 'control'
  | 'resourceList'
  | 'playback'
  | 'playbackControl'
  | 'startStream'
  | 'stopStream'
  | 'switchStream'
  | 'pauseStream'
  | 'resumeStream';

export interface CommandPayload {
  [key: string]: unknown;
}

export class Jt808Server extends EventEmitter {
  private server?: net.Server;
  private readonly connections = new Map<string, DeviceConnection>();
  private readonly pending = new Map<string, PendingReply[]>();
  private readonly seqByTerminal = new Map<string, number>();

  constructor(
    private readonly config: GatewayConfig,
    private readonly state: GatewayState,
  ) {
    super();
  }

  listen(port = this.config.jt808Port): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      server.on('error', (err) => {
        log.error(`JT/T 808 listener error: ${err.message}`);
        reject(err);
      });
      server.listen(port, '0.0.0.0', () => {
        const addr = server.address() as net.AddressInfo;
        log.info(`JT/T 808 server listening on 0.0.0.0:${addr.port}`);
        this.server = server;
        resolve(addr.port);
      });
    });
  }

  close(): void {
    for (const conn of this.connections.values()) conn.socket.destroy();
    this.connections.clear();
    this.server?.close();
    this.server = undefined;
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  private onConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    const remote = `${socket.remoteAddress?.replace('::ffff:', '') ?? '?'}:${socket.remotePort ?? 0}`;
    this.state.stats.jt808Connections++;
    log.info(`device connected from ${remote}`);

    // The terminal id is only known after the first frame, so key intermediate
    // state on the socket until registration/auth identifies it.
    let conn: DeviceConnection | null = null;
    const splitter = new FrameSplitter();

    const attach = (terminalId: string) => {
      if (conn) {
        if (conn.terminalId === terminalId) return conn;
        this.connections.delete(conn.terminalId);
      }
      conn = {
        terminalId,
        socket,
        remote,
        connectedAt: Date.now(),
        splitter,
        seq: this.seqByTerminal.get(terminalId) ?? 0,
        authenticated: false,
      };
      this.connections.set(terminalId, conn);
      this.seqByTerminal.set(terminalId, conn.seq);
      return conn;
    };

    socket.on('data', (chunk: Buffer) => {
      this.state.stats.bytesIn += chunk.length;
      const frames = splitter.push(chunk);
      for (const inner of frames) {
        const raw = Buffer.concat([Buffer.from([0x7e]), inner, Buffer.from([0x7e])]);
        try {
          const frame = parseFrame(inner);
          const c = attach(frame.header.terminalId);
          this.handleFrame(frame, c, raw);
        } catch (err) {
          if (err instanceof ChecksumError) {
            log.warn(`checksum error from ${remote}: ${err.message}`);
          } else {
            log.warn(`unparsable frame from ${remote}: ${(err as Error).message} ${hex(inner.subarray(0, 32))}`);
          }
        }
      }
    });

    socket.on('close', () => {
      if (conn) this.state.markOffline(conn.terminalId, 'socket closed');
      log.info(`device disconnected ${remote}`);
    });

    socket.on('error', (err) => {
      log.warn(`socket error ${remote}: ${err.message}`);
      if (conn) this.state.markOffline(conn.terminalId, `socket error: ${err.message}`);
    });

    socket.on('timeout', () => {
      if (conn) this.state.markOffline(conn.terminalId, 'socket timeout');
      socket.destroy();
    });
  }

  private handleFrame(frame: Jt808Frame, conn: DeviceConnection, raw: Buffer): void {
    const { msgId, terminalId, msgSeq } = frame.header;
    log.debug(`← ${describeFrame(frame)}`);
    this.state.trackPacket({
      direction: 'in',
      terminalId,
      msgId,
      msgName: msgName(msgId),
      bytes: raw.length,
      summary: describeFrame(frame),
      hex: shortHex(raw, 96),
    });

    // Any inbound traffic keeps the session alive.
    this.state.upsertDevice(terminalId, { lastSeen: Date.now(), remoteAddress: conn.remote });
    this.resolvePending(terminalId, msgId, frame);

    switch (msgId) {
      case MsgId.Register:
        this.onRegister(frame, conn);
        break;
      case MsgId.Auth:
        this.onAuth(frame, conn);
        break;
      case MsgId.Heartbeat:
        this.state.markOnline(terminalId, conn.remote);
        this.reply(conn, MsgId.PlatformGeneralReply, encodeGeneralReply(msgSeq, MsgId.Heartbeat, 0));
        break;
      case MsgId.LocationReport:
        this.onLocation(frame, conn);
        break;
      case MsgId.QueryTerminalParamsReply: {
        const params = decodeParamsBody(frame.body);
        const snapshot = interpretParams(params);
        const dev = this.state.devices.get(terminalId);
        if (dev) dev.params = snapshot;
        bus.emit('params:snapshot', { terminalId, params: snapshot });
        bus.emit('device:changed', { terminalId });
        log.info(`params from ${terminalId}: ${JSON.stringify(snapshot)}`);
        break;
      }
      case MsgId.ResourceListReply:
        this.onResourceList(frame);
        break;
      case MsgId.TerminalAttributesReply:
        this.onTerminalAttributes(frame);
        break;
      case MsgId.RealtimeAVStatus:
        this.onRealtimeAVStatus(frame);
        break;
      case MsgId.TerminalGeneralReply:
      case MsgId.FileUploadCompleteReply:
        // Terminal-level ACK of our command; the pending-reply queue already
        // consumed anything we were waiting on.
        break;
      case MsgId.Unregister:
        this.state.markOffline(terminalId, 'unregistered by device');
        break;
      default:
        // Unknown ids still get a "not supported" general reply so the device
        // does not retry forever.
        if (msgId < 0x8000) {
          this.reply(conn, MsgId.PlatformGeneralReply, encodeGeneralReply(msgSeq, msgId, 3));
        } else {
          log.debug(`platform-originated ${msgName(msgId)} from device — ignored`);
        }
    }
  }

  private onRegister(frame: Jt808Frame, conn: DeviceConnection): void {
    const info = decodeRegister(frame.body);
    log.info(
      `register ${frame.header.terminalId} model="${info.terminalModel}" mfr="${info.manufacturerId}" plate="${info.plate}"`,
    );
    const dev = this.state.upsertDevice(frame.header.terminalId, {
      state: 'REGISTERED',
      model: info.terminalModel || undefined,
      manufacturer: info.manufacturerId || undefined,
      plate: info.plate || undefined,
      registeredAt: Date.now(),
      remoteAddress: conn.remote,
    });
    dev.token = this.config.authToken;
    // Result 0 = registered successfully; the token mirrors what we expect on
    // 0x0102 so both firmwares (echoing or not echoing) work.
    const reply = encodeRegisterReply(frame.header.msgSeq, 0, this.config.authToken);
    this.reply(conn, MsgId.RegisterReply, reply);
    bus.emit('device:changed', { terminalId: frame.header.terminalId });
  }

  private onAuth(frame: Jt808Frame, conn: DeviceConnection): void {
    const { token, imei } = decodeAuth(frame.body);
    conn.authenticated = true;
    const dev = this.state.markOnline(frame.header.terminalId, conn.remote);
    if (imei) dev.imei = imei;
    if (token && token !== this.config.authToken) {
      log.warn(`auth token mismatch from ${frame.header.terminalId} (got "${token.slice(0, 12)}…") — accepting on bench mode`);
    }
    this.reply(conn, MsgId.PlatformGeneralReply, encodeGeneralReply(frame.header.msgSeq, MsgId.Auth, 0));
    // Prime the session: location now, params and attributes shortly after.
    // The device may drop in this window (it is a 4G camera on a bench), so
    // every leg is guarded — an unhandled rejection here used to kill the
    // whole gateway process.
    const terminalId = frame.header.terminalId;
    setTimeout(() => {
      if (!this.connections.has(terminalId)) {
        log.debug(`prime skipped for ${terminalId} — disconnected before 1.5s`);
        return;
      }
      void this.queryLocation(terminalId).catch(() => undefined);
      void this.queryAttributes(terminalId).catch(() => undefined);
      void this.queryParams(terminalId).catch(() => undefined);
    }, 1500);
  }

  private onLocation(frame: Jt808Frame, conn: DeviceConnection): void {
    let location;
    try {
      location = decodeLocationReport(frame.body);
    } catch (err) {
      log.warn(`bad 0x0200 body from ${frame.header.terminalId}: ${(err as Error).message}`);
      return;
    }
    this.state.markOnline(frame.header.terminalId, conn.remote);
    bus.emit('telemetry', { terminalId: frame.header.terminalId, location });
    bus.emit('device:changed', { terminalId: frame.header.terminalId });
    // 0x0200 may arrive inside a 0x0704 batch; still reply per the standard.
    this.reply(conn, MsgId.PlatformGeneralReply, encodeGeneralReply(frame.header.msgSeq, MsgId.LocationReport, 0));
  }

  private onResourceList(frame: Jt808Frame): void {
    const { seq, total, items } = decodeResourceList(frame.body);
    const channel = items[0]?.channel ?? 0;
    log.info(`resource list from ${frame.header.terminalId}: ${items.length}/${total} clips`);
    this.state.setResources(frame.header.terminalId, channel, items);
    const dev = this.state.devices.get(frame.header.terminalId);
    if (dev) {
      // Best-effort capacity estimate from the newest clip sizes.
      const bytes = items.reduce((a, i) => a + i.fileSizeBytes, 0);
      if (bytes > 0 && dev.sdTotalBytes === undefined) dev.sdTotalBytes = Math.max(bytes, 0);
    }
    void seq;
  }

  /**
   * 0x0107 terminal attributes: a list of `id(u8) len(u8) value` TLVs.
   *   0x01 terminal type     0x02 manufacturer   0x03 firmware version
   *   0x04 SD capacity (u32, MB — the T98 reports megabytes, not bytes)
   *   0x05 SD free (u32, MB)
   * Getting the unit wrong is why the dashboard used to show "0 B", so the
   * value is treated as MB unless it is absurdly large.
   */
  private onTerminalAttributes(frame: Jt808Frame): void {
    const dev = this.state.devices.get(frame.header.terminalId);
    if (!dev) return;
    const r = frame.body;
    let i = 0;
    const toMb = (v: number) => (v > 10_000_000 ? v / (1024 * 1024) : v); // tolerate bytes-reporting firmware
    while (i + 2 <= r.length) {
      const id = r[i]!;
      const len = r[i + 1]!;
      const value = r.subarray(i + 2, i + 2 + len);
      if (id === 0x04 && value.length >= 4) dev.sdTotalBytes = Math.round(toMb(value.readUInt32BE(0)) * 1024 * 1024);
      if (id === 0x05 && value.length >= 4) dev.sdFreeBytes = Math.round(toMb(value.readUInt32BE(0)) * 1024 * 1024);
      if (id === 0x03 && value.length >= 2) {
        // Firmware encoding is vendor-specific BCD-ish; render a readable label.
        dev.firmwareVersion = [...value].map((b) => b.toString(16).padStart(2, '0')).join('.');
      }
      i += 2 + len;
    }
    bus.emit('device:changed', { terminalId: frame.header.terminalId });
  }

  private onRealtimeAVStatus(frame: Jt808Frame): void {
    const [channel = 0, dataType = 0, result = 0] = [...frame.body];
    const dev = this.state.devices.get(frame.header.terminalId);
    if (dev) {
      if (dataType === 3) dev.intercomActive = result === 0;
      else dev.streamActive[channel] = result === 0;
    }
    log.info(`AV status ${frame.header.terminalId} ch=${channel} type=${dataType} result=${result}`);
    bus.emit('device:changed', { terminalId: frame.header.terminalId });
  }

  /** Send an arbitrary 808 message body, escaping + checksumming as needed. */
  send(terminalId: string, msgId: number, body: Buffer, seq?: number): void {
    const conn = this.connections.get(terminalId);
    if (!conn) throw new Error(`device ${terminalId} is not connected`);
    const s = seq ?? this.nextSeq(terminalId);
    const frames = encodeMessage(msgId, body, { terminalId, msgSeq: s });
    for (const frame of frames) {
      conn.socket.write(frame);
      this.state.trackPacket({
        direction: 'out',
        terminalId,
        msgId,
        msgName: msgName(msgId),
        bytes: frame.length,
        summary: `→ ${msgName(msgId)} seq=${s} body=${body.length}B`,
        hex: shortHex(frame, 96),
      });
    }
    log.debug(`→ ${msgName(msgId)} to ${terminalId} (seq=${s}, ${body.length}B)`);
  }

  private reply(conn: DeviceConnection, msgId: number, body: Buffer): void {
    const seq = this.nextSeq(conn.terminalId);
    const frame = encodeFrame({ msgId, terminalId: conn.terminalId, msgSeq: seq, body });
    conn.socket.write(frame);
    this.state.trackPacket({
      direction: 'out',
      terminalId: conn.terminalId,
      msgId,
      msgName: msgName(msgId),
      bytes: frame.length,
      summary: `→ ${msgName(msgId)} reply`,
      hex: shortHex(frame, 96),
    });
  }

  nextSeq(terminalId: string): number {
    const conn = this.connections.get(terminalId);
    const current = (conn?.seq ?? this.seqByTerminal.get(terminalId) ?? 0) + 1;
    const wrapped = current > 0xffff ? 1 : current;
    if (conn) conn.seq = wrapped;
    this.seqByTerminal.set(terminalId, wrapped);
    return wrapped;
  }

  /** Wait for a specific reply msgId from a terminal (used by REST + Android). */
  expectReply(terminalId: string, matchMsgId: number, timeoutMs = 8000): Promise<Jt808Frame> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.pending.get(terminalId) ?? [];
        this.pending.set(
          terminalId,
          list.filter((p) => p.timer !== timer),
        );
        reject(new Error(`timed out waiting for ${msgName(matchMsgId)} from ${terminalId}`));
      }, timeoutMs);
      timer.unref?.();
      const list = this.pending.get(terminalId) ?? [];
      list.push({ resolve, reject, timer, matchMsgId });
      this.pending.set(terminalId, list);
    });
  }

  private resolvePending(terminalId: string, msgId: number, frame: Jt808Frame): void {
    const list = this.pending.get(terminalId);
    if (!list?.length) return;
    const idx = list.findIndex((p) => p.matchMsgId === msgId);
    if (idx < 0) return;
    const [entry] = list.splice(idx, 1);
    if (entry) {
      clearTimeout(entry.timer);
      entry.resolve(frame);
    }
  }

  // ------------------------------------------------------------------
  // High level commands
  // ------------------------------------------------------------------

  async queryParams(terminalId: string, ids: number[] = []): Promise<ParamSnapshot> {
    const body = ids.length
      ? Buffer.concat([Buffer.from([0x00]), ...ids.map((id) => Buffer.from([(id >> 24) & 0xff, (id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff]))])
      : Buffer.alloc(1); // 0x00 count = query all
    const wait = this.expectReply(terminalId, MsgId.QueryTerminalParamsReply, 8000);
    this.send(terminalId, MsgId.QueryTerminalParams, body);
    const frame = await wait;
    const params = decodeParamsBody(frame.body);
    const snapshot = interpretParams(params);
    const dev = this.state.devices.get(terminalId);
    if (dev) dev.params = snapshot;
    bus.emit('params:snapshot', { terminalId, params: snapshot });
    return snapshot;
  }

  setParams(terminalId: string, values: Map<number, Buffer>): void {
    this.send(terminalId, MsgId.SetTerminalParams, encodeParamsBody(values));
  }

  async queryLocation(terminalId: string): Promise<void> {
    // The device answers with a 0x0200 report, which the normal telemetry path
    // already handles, so there is nothing to await here.
    this.send(terminalId, MsgId.QueryLocation, Buffer.alloc(0));
  }

  async queryAttributes(terminalId: string): Promise<void> {
    const wait = this.expectReply(terminalId, MsgId.TerminalAttributesReply, 6000);
    // `send` throws synchronously when the device has gone away; inside an
    // async function that becomes a rejection the callers can `.catch()`.
    this.send(terminalId, MsgId.QueryTerminalAttributes, Buffer.alloc(0));
    return wait.then(() => undefined).catch(() => undefined);
  }

  requestResourceList(
    terminalId: string,
    query: { channel: number; start: Date; end: Date; mediaType?: number; alarmOnly?: boolean },
  ): Promise<MediaResourceItem[]> {
    const payload = encodeResourceListQuery({
      channel: query.channel,
      startTime: query.start,
      endTime: query.end,
      alarmFlag: query.alarmOnly ? 1 : 0,
      mediaType: query.mediaType ?? 0,
      streamType: 0,
      memoryType: 0,
    });
    const wait = this.expectReply(terminalId, MsgId.ResourceListReply, 15000);
    this.send(terminalId, MsgId.ResourceListQuery, payload);
    return wait.then((frame) => decodeResourceList(frame.body).items);
  }

  isConnected(terminalId: string): boolean {
    return this.connections.has(terminalId);
  }

  listConnections(): Array<Pick<DeviceConnection, 'terminalId' | 'remote' | 'connectedAt' | 'authenticated'>> {
    return [...this.connections.values()].map(({ terminalId, remote, connectedAt, authenticated }) => ({
      terminalId,
      remote,
      connectedAt,
      authenticated,
    }));
  }

  /** Device snapshot helper for the REST layer. */
  device(terminalId: string): DeviceSession | undefined {
    return this.state.devices.get(terminalId);
  }
}
