import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { GatewayState } from '../state';
import type { CommandService } from '../commands';
import type { PairingService } from '../pairing/pairingService';
import { bus, type AppEvents } from '../bus';
import { Logger } from '../util/logger';

const log = new Logger('ws');

interface Client {
  socket: WebSocket;
  alive: boolean;
  id: number;
  subscription: Set<string>;
}

/** Message envelope shared with the Android client (see protocol/WsEnvelope.kt). */
type Envelope =
  | { type: 'hello'; data: unknown }
  | { type: 'snapshot'; data: unknown }
  | { type: 'event'; event: string; data: unknown }
  | { type: 'ack'; id?: string; data: unknown }
  | { type: 'error'; id?: string; message: string }
  | { type: 'pong'; t: number };

const FORWARDED_EVENTS: Array<keyof AppEvents> = [
  'telemetry',
  'alarm',
  'packet',
  'log',
  'device:online',
  'device:offline',
  'device:changed',
  'media:status',
  'media:publish',
  'resource:list',
  'params:snapshot',
  'recording:start',
  'recording:stop',
  'network:changed',
  'tunnel:changed',
  'pairing',
];

/**
 * WebSocket fan-out for the dashboard and the Android app.
 * Clients can push commands as JSON `{type:"command", id, action, payload}` and
 * get an `ack`/`error` back keyed by `id`, which keeps the Kotlin client thin.
 */
export class WsHub {
  private wss?: WebSocketServer;
  private clients = new Set<Client>();
  private seq = 1;
  private heartbeat?: NodeJS.Timeout;

  constructor(
    private readonly state: GatewayState,
    private readonly commands: CommandService,
    private readonly pairing: PairingService,
  ) {}

  attach(server: Server): void {
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });
    // Without this listener, any listen/socket error on the WS server surfaces as
    // an unhandled 'error' event and takes the whole process down with a raw
    // Node stack. That is the worst possible experience for an installed app:
    // no window, no log, just a vanish. Log it and keep the dashboard alive.
    this.wss.on('error', (err: Error) => log.error(`websocket server error: ${err.message}`));
    this.wss.on('connection', (socket, req) => this.onConnection(socket, req.headers['user-agent'] ?? ''));
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) {
          c.socket.terminate();
          this.clients.delete(c);
          continue;
        }
        c.alive = false;
        c.socket.ping();
      }
    }, 20_000);
    this.heartbeat.unref();
    log.info('WebSocket hub ready at /ws');

    for (const evt of FORWARDED_EVENTS) {
      bus.on(evt, (data) => this.broadcast({ type: 'event', event: evt, data }));
    }
    // Frame stats are already throttled to 1 Hz by the bridge.
    bus.on('media:status', (status) => {
      if (this.clients.size) this.broadcast({ type: 'event', event: 'media:live', data: status });
    });
  }

  private onConnection(socket: WebSocket, ua: string): void {
    const client: Client = { socket, alive: true, id: this.seq++, subscription: new Set() };
    this.clients.add(client);
    this.state.stats.wsClients = this.clients.size;
    log.info(`client #${client.id} connected (${ua.slice(0, 60)})`);

    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('message', (raw) => this.onMessage(client, raw.toString()));
    socket.on('close', () => {
      this.clients.delete(client);
      this.state.stats.wsClients = this.clients.size;
      log.info(`client #${client.id} disconnected`);
    });
    socket.on('error', (err) => log.debug(`client #${client.id} error: ${err.message}`));

    this.send(client, {
      type: 'hello',
      data: { server: 'fleetcam-gateway', version: '1.0.0', pairing: this.pairing.payload() },
    });
    this.send(client, { type: 'snapshot', data: this.state.snapshot() });
  }

  private async onMessage(client: Client, raw: string): Promise<void> {
    let msg: { type?: string; id?: string; action?: string; payload?: Record<string, unknown> };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      this.send(client, { type: 'error', message: 'invalid JSON' });
      return;
    }
    if (msg.type === 'ping') {
      this.send(client, { type: 'pong', t: Date.now() });
      return;
    }
    if (msg.type === 'resync') {
      this.send(client, { type: 'snapshot', data: this.state.snapshot() });
      return;
    }
    if (msg.type !== 'command' || !msg.action) {
      this.send(client, { type: 'error', id: msg.id, message: 'unsupported message type' });
      return;
    }
    try {
      const result = await this.dispatch(msg.action, msg.payload ?? {});
      this.send(client, { type: 'ack', id: msg.id, data: result });
    } catch (err) {
      this.send(client, { type: 'error', id: msg.id, message: (err as Error).message });
    }
  }

  /** Command dispatch shared by WS clients; mirrors the REST surface. */
  private async dispatch(action: string, p: Record<string, unknown>): Promise<unknown> {
    const term = typeof p.terminalId === 'string' ? p.terminalId : undefined;
    const quality = p.quality === 'sub' ? 'sub' : 'main';
    switch (action) {
      case 'stream.start':
        return p.channel
          ? this.commands.startStream({ channel: Number(p.channel), streamType: quality === 'sub' ? 1 : 0 }, term)
          : this.commands.startDualStream(term, quality);
      case 'stream.stop':
        return this.commands.controlStream('stop', { channel: p.channel ? Number(p.channel) : undefined }, term);
      case 'stream.pause':
        return this.commands.controlStream('pause', { channel: p.channel ? Number(p.channel) : undefined }, term);
      case 'stream.resume':
        return this.commands.controlStream('resume', { channel: p.channel ? Number(p.channel) : undefined }, term);
      case 'stream.quality':
        for (const ch of [1, 2]) this.commands.controlStream('switch', { channel: ch, quality }, term);
        return { quality };
      case 'intercom.start':
        return this.commands.intercom('start', term);
      case 'intercom.stop':
        return this.commands.intercom('stop', term);
      case 'resources.list':
        return this.commands.listResources(
          {
            channel: Number(p.channel ?? 1),
            date: typeof p.date === 'string' ? p.date : undefined,
            start: typeof p.start === 'string' ? p.start : undefined,
            end: typeof p.end === 'string' ? p.end : undefined,
            alarmOnly: p.alarmOnly === true || p.alarmOnly === 'true',
          },
          term,
        );
      case 'playback.start':
        return this.commands.startPlayback(
          { channel: Number(p.channel ?? 1), start: String(p.start), end: String(p.end), quality, speed: Number(p.speed ?? 1) },
          term,
        );
      case 'playback.control':
        return this.commands.playbackControl(
          {
            channel: Number(p.channel ?? 1),
            action: String(p.action ?? 'play') as 'play' | 'pause' | 'stop' | 'ff' | 'seek',
            speed: p.speed !== undefined ? Number(p.speed) : undefined,
            time: typeof p.time === 'string' ? p.time : undefined,
          },
          term,
        );
      case 'params.write':
        return this.commands.writeParams(p as Parameters<CommandService['writeParams']>[0], term);
      case 'params.read':
        return { params: this.state.devices.get(term ?? '')?.params ?? null };
      case 'device.reboot':
        return this.commands.reboot(term);
      case 'device.formatSd':
        return this.commands.formatSd(term);
      case 'device.text':
        return this.commands.sendText(String(p.text ?? 'FleetCam'), term);
      case 'device.diagnostics':
        return this.commands.diagnostics(term);
      case 'snapshot':
        return { snapshot: this.state.snapshot() };
      default:
        throw new Error(`unknown action "${action}"`);
    }
  }

  private send(client: Client, envelope: Envelope): void {
    if (client.socket.readyState !== WebSocket.OPEN) return;
    try {
      client.socket.send(JSON.stringify(envelope));
    } catch (err) {
      log.debug(`send failed: ${(err as Error).message}`);
    }
  }

  broadcast(envelope: Envelope): void {
    const payload = JSON.stringify(envelope);
    for (const c of this.clients) {
      if (c.socket.readyState === WebSocket.OPEN) {
        try {
          c.socket.send(payload);
        } catch {
          /* client will be pruned by the heartbeat */
        }
      }
    }
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const c of this.clients) c.socket.close();
    this.wss?.close();
  }

  get clientCount(): number {
    return this.clients.size;
  }
}
