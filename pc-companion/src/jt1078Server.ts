import net from 'node:net';
import { EventEmitter } from 'node:events';
import type { GatewayConfig } from './config';
import type { GatewayState } from './state';
import { bus } from './bus';
import { Logger } from './util/logger';
import {
  Jt1078Demuxer,
  describeHeader,
  parseHeader,
  sniffCodec,
  splitAnnexB,
  MAGIC,
  type DepacketizedFrame,
} from './protocol/jt1078Demuxer';
import { hex } from './protocol/binary';

const log = new Logger('jt1078');

export interface MediaConnectionInfo {
  id: number;
  remote: string;
  connectedAt: number;
  packets: number;
  frames: number;
  dropped: number;
  channels: Set<number>;
}

/**
 * JT/T 1078 media listener.  The T98 opens this TCP connection after it
 * receives a 0x9101 start-stream command and pushes RTP-over-TCP packets that
 * are already demuxed to the right channel; we reassemble them and emit
 * `media:frame` events that the bridge forwards to MediaMTX.
 */
export class Jt1078Server extends EventEmitter {
  private server?: net.Server;
  private nextId = 1;
  readonly connections = new Map<number, MediaConnectionInfo>();
  readonly demuxers = new Map<number, Jt1078Demuxer>();
  private firstPacketLogged = false;

  constructor(
    private readonly config: GatewayConfig,
    private readonly state: GatewayState,
  ) {
    super();
  }

  listen(port = this.config.jt1078Port): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      server.on('error', (err) => {
        log.error(`JT/T 1078 listener error: ${err.message}`);
        reject(err);
      });
      server.listen(port, '0.0.0.0', () => {
        const addr = server.address() as net.AddressInfo;
        log.info(`JT/T 1078 media listener on 0.0.0.0:${addr.port}`);
        this.server = server;
        resolve(addr.port);
      });
    });
  }

  close(): void {
    for (const conn of this.connections.values()) void conn;
    this.server?.close();
    this.server = undefined;
  }

  private onConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    const remote = `${socket.remoteAddress?.replace('::ffff:', '') ?? '?'}:${socket.remotePort ?? 0}`;
    const id = this.nextId++;
    const conn: MediaConnectionInfo = {
      id,
      remote,
      connectedAt: Date.now(),
      packets: 0,
      frames: 0,
      dropped: 0,
      channels: new Set(),
    };
    this.connections.set(id, conn);
    this.demuxers.set(id, new Jt1078Demuxer());
    this.state.stats.jt1078Connections++;
    this.notifyStatus();
    log.info(`media stream connected #${id} from ${remote}`);

    socket.on('data', (chunk: Buffer) => {
      const demuxer = this.demuxers.get(id);
      if (!demuxer) return;
      const before = demuxer.packets;
      const frames = demuxer.push(chunk);
      conn.packets += demuxer.packets - before;
      conn.dropped = demuxer.dropped;
      this.state.stats.framesIn += frames.length;
      for (const frame of frames) {
        conn.frames++;
        conn.channels.add(frame.channel);
        this.publishFrame(frame);
      }
    });

    socket.on('close', () => {
      const demuxer = this.demuxers.get(id);
      log.info(`media stream disconnected #${id} (${conn.frames} frames, ${demuxer?.dropped ?? 0} dropped)`);
      this.connections.delete(id);
      this.demuxers.delete(id);
      this.firstPacketLogged = false;
      this.notifyStatus();
    });

    socket.on('error', (err) => {
      log.warn(`media socket error #${id}: ${err.message}`);
    });
  }

  private publishFrame(frame: DepacketizedFrame): void {
    if (!this.firstPacketLogged) {
      this.firstPacketLogged = true;
      const nals = splitAnnexB(frame.payload);
      const codec = sniffCodec(nals);
      if (frame.kind === 'video') log.info(`first video frame ch${frame.channel} codec=${codec} nals=${nals.length}`);
    }
    bus.emit('media:frame', { frame });
  }

  private notifyStatus(): void {
    for (const m of this.state.media) {
      const active = [...this.connections.values()].some((c) => c.channels.has(m.channel));
      void active;
    }
    bus.emit('device:changed', { terminalId: '__media__' });
  }

  /** Raw socket diagnostics for the "Media In" card. */
  describe(): Array<{ id: number; remote: string; packets: number; frames: number; uptimeSec: number }> {
    return [...this.connections.values()].map((c) => ({
      id: c.id,
      remote: c.remote,
      packets: c.packets,
      frames: c.frames,
      uptimeSec: Math.floor((Date.now() - c.connectedAt) / 1000),
    }));
  }

  /**
   * Probe an incoming buffer for the 1078 magic without consuming it — used by
   * the "Listen" modal in the dashboard to prove a device is talking 1078.
   */
  static probe(buf: Buffer): boolean {
    return buf.length >= 4 && buf.compare(MAGIC, 0, 4) === 0;
  }

  static describeChunk(buf: Buffer): string {
    const h = parseHeader(buf);
    if (!h) return `no JT/T 1078 header in ${buf.length}B (${hex(buf.subarray(0, 8))})`;
    return describeHeader(h);
  }
}
