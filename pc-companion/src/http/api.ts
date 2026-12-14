import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { GatewayConfig } from '../config';
import type { GatewayState } from '../state';
import type { CommandService } from '../commands';
import type { PairingService } from '../pairing/pairingService';
import type { Jt808Server } from '../jt808Server';
import type { Jt1078Server } from '../jt1078Server';
import type { MediaMtxManager } from '../media/mediamtxManager';
import type { MediaBridge } from '../media/mediaBridge';
import type { Recorder } from '../media/recorder';
import type { NetworkManager } from '../net/networkManager';
import type { TunnelManager } from '../net/tunnelManager';
import { Logger } from '../util/logger';
import { logHistory } from '../util/logger';
import { bus } from '../bus';

const log = new Logger('api');

import { buildChecklist, type ChecklistReport } from '../onboarding/checklist';

export interface ApiDeps {
  config: GatewayConfig;
  state: GatewayState;
  commands: CommandService;
  pairing: PairingService;
  jt808: Jt808Server;
  jt1078: Jt1078Server;
  mediamtx: MediaMtxManager;
  bridge: MediaBridge;
  recorder: Recorder;
  network: NetworkManager;
  tunnel: TunnelManager;
}

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;

const wrap =
  (fn: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res))
      .catch((err: Error) => {
        log.warn(`${req.method} ${req.path} failed: ${err.message}`);
        if (!res.headersSent) res.status(400).json({ ok: false, error: err.message });
        else next(err);
      });
  };

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length ? v : undefined;
}
function numOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Builds the Express app. Exported separately so tests can mount it without sockets. */
export function buildApi(deps: ApiDeps): express.Express {
  const { config, state, commands, pairing, jt808, jt1078, mediamtx, bridge, recorder, network, tunnel } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // --- CORS: the Android app and the WebRTC player hit this from another origin
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Api-Key, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // --- Optional API key. Empty API_KEY = open LAN bench mode (documented).
  app.use((req, res, next) => {
    if (!config.apiKey) return next();
    if (req.path.startsWith('/health')) return next();
    const provided = req.get('X-Api-Key') ?? (req.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (provided === config.apiKey) return next();
    res.status(401).json({ ok: false, error: 'invalid or missing API key' });
  });

  app.get('/health', (_req, res) => {
    // `app` + `dataDir` let a starting instance tell "another FleetCam already
    // owns this port" apart from "some unrelated program is on 3000". Without
    // that, an installed double-click could only fail with an error the user
    // cannot act on.
    res.json({
      ok: true,
      app: 'fleetcam-companion',
      uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
      version: '1.0.0',
      dataDir: config.dataDir,
    });
  });

  app.get('/api/snapshot', (_req, res) => {
    res.json({ ok: true, snapshot: state.snapshot(), pairing: pairing.payload() });
  });

  /**
   * Onboarding checklist. The dashboard, the CLI banner and any future support
   * tooling all read this one endpoint so they cannot disagree about what is
   * still missing on a freshly installed box.
   */
  app.get('/api/onboarding', wrap(async (_req, res) => {
    res.json({ ok: true, checklist: onboardingReport(config, state, mediamtx, bridge, tunnel) });
  }));

  app.get('/api/pairing', wrap(async (_req, res) => {
    const qr = await pairing.qrDataUrl();
    res.json({ ok: true, payload: qr.payload, qr: qr.dataUrl, sms: pairing.smsTemplates() });
  }));

  app.get('/api/pairing/qr.png', wrap(async (_req, res) => {
    const qr = await pairing.qrDataUrl();
    const base64 = qr.dataUrl.split(',')[1] ?? '';
    res.type('png').send(Buffer.from(base64, 'base64'));
  }));

  app.get('/api/network', wrap((_req, res) => {
    res.json({ ok: true, network: network.refresh(), tunnel: tunnel.status, mdns: { service: '_fleetcam._tcp', name: 'FleetCam Companion' } });
  }));

  app.get('/api/devices', wrap((_req, res) => {
    res.json({ ok: true, devices: [...state.devices.values()], connections: jt808.listConnections(), media: jt1078.describe() });
  }));

  app.get('/api/devices/:id', wrap((req, res) => {
    const dev = state.devices.get(req.params.id ?? '');
    if (!dev) {
      res.status(404).json({ ok: false, error: 'unknown terminal' });
      return;
    }
    res.json({ ok: true, device: dev });
  }));

  app.get('/api/telemetry', wrap((_req, res) => {
    const dev = state.primaryDevice() ?? [...state.devices.values()][0];
    res.json({ ok: true, terminalId: dev?.terminalId ?? null, location: dev?.location ?? null, params: dev?.params ?? null, signalLevel: dev?.signalLevel ?? null });
  }));

  // ---- live video ----
  app.post('/api/stream/start', wrap((req, res) => {
    const b = req.body ?? {};
    const quality = b.quality === 'sub' ? 'sub' : 'main';
    if (b.both === false && b.channel) {
      res.json({ ok: true, ...commands.startStream({ channel: Number(b.channel), streamType: quality === 'sub' ? 1 : 0 }, str(b.terminalId)) });
      return;
    }
    res.json({ ok: true, ...commands.startDualStream(str(b.terminalId), quality) });
  }));

  app.post('/api/stream/control', wrap((req, res) => {
    const b = req.body ?? {};
    const action = b.action as 'stop' | 'pause' | 'resume' | 'switch';
    if (!['stop', 'pause', 'resume', 'switch'].includes(action)) throw new Error('action must be stop|pause|resume|switch');
    res.json({
      ok: true,
      ...commands.controlStream(action, { channel: b.channel ? Number(b.channel) : undefined, quality: b.quality === 'sub' ? 'sub' : 'main' }, str(b.terminalId)),
    });
  }));

  app.post('/api/stream/quality', wrap((req, res) => {
    const quality = (req.body?.quality ?? 'main') === 'sub' ? 'sub' : 'main';
    const result = commands.controlStream('switch', { channel: 1, quality }, str(req.body?.terminalId));
    commands.controlStream('switch', { channel: 2, quality }, result.terminalId);
    res.json({ ok: true, quality });
  }));

  app.post('/api/intercom', wrap((req, res) => {
    const action = req.body?.action === 'stop' ? 'stop' : 'start';
    res.json({ ok: true, ...commands.intercom(action, str(req.body?.terminalId)) });
  }));

  // ---- playback / SD card ----
  app.get('/api/resources', wrap(async (req, res) => {
    const items = await commands.listResources(
      {
        channel: numOr(req.query.channel, 1),
        date: str(req.query.date),
        start: str(req.query.start),
        end: str(req.query.end),
        alarmOnly: req.query.alarmOnly === '1' || req.query.alarmOnly === 'true',
        mediaType: req.query.mediaType ? numOr(req.query.mediaType, 0) : undefined,
      },
      str(req.query.terminalId),
    );
    res.json({ ok: true, ...items });
  }));

  app.post('/api/playback/start', wrap((req, res) => {
    const b = req.body ?? {};
    if (!b.start || !b.end) throw new Error('start and end are required (ISO timestamps)');
    res.json({
      ok: true,
      ...commands.startPlayback(
        { channel: b.channel ? Number(b.channel) : 1, start: b.start, end: b.end, quality: b.quality === 'sub' ? 'sub' : 'main', speed: b.speed },
        str(b.terminalId),
      ),
    });
  }));

  app.post('/api/playback/control', wrap((req, res) => {
    const b = req.body ?? {};
    const action = b.action as 'play' | 'pause' | 'stop' | 'ff' | 'seek';
    if (!['play', 'pause', 'stop', 'ff', 'seek'].includes(action)) throw new Error('invalid action');
    res.json({
      ok: true,
      ...commands.playbackControl({ channel: b.channel ? Number(b.channel) : 1, action, speed: b.speed, time: b.time }, str(b.terminalId)),
    });
  }));

  // ---- params / diagnostics ----
  app.get('/api/params/:id', wrap(async (req, res) => {
    const snapshot = await jt808.queryParams(req.params.id ?? '');
    res.json({ ok: true, params: snapshot });
  }));

  app.post('/api/params', wrap(async (req, res) => {
    res.json({ ok: true, ...(await commands.writeParams(req.body ?? {}, str(req.body?.terminalId))) });
  }));

  app.get('/api/diagnostics', wrap(async (req, res) => {
    res.json({ ok: true, diagnostics: await commands.diagnostics(str(req.query.terminalId)) });
  }));

  app.post('/api/device/reboot', wrap((req, res) => {
    res.json({ ok: true, ...commands.reboot(str(req.body?.terminalId)) });
  }));

  app.post('/api/device/format-sd', wrap((req, res) => {
    res.json({ ok: true, ...commands.formatSd(str(req.body?.terminalId)) });
  }));

  app.post('/api/device/text', wrap((req, res) => {
    const text = str(req.body?.text);
    if (!text) throw new Error('text is required');
    res.json({ ok: true, ...commands.sendText(text, str(req.body?.terminalId)) });
  }));

  // ---- media / recordings ----
  app.get('/api/media/health', wrap(async (_req, res) => {
    res.json({
      ok: true,
      mediamtx: mediamtx.stats,
      paths: await mediamtx.listPaths(),
      bridge: bridge.health(),
      status: state.media,
    });
  }));

  app.post('/api/media/restart', wrap((req, res) => {
    bridge.restartChannel(numOr(req.body?.channel, 1));
    res.json({ ok: true });
  }));

  app.get('/api/recordings', wrap((_req, res) => {
    res.json({ ok: true, recordings: recorder.list() });
  }));

  app.post('/api/recordings/start', wrap((req, res) => {
    const channel = numOr(req.body?.channel, 1);
    const media = state.media.find((m) => m.channel === channel);
    const codec = media?.codec === 'h264' ? 'h264' : 'h265';
    res.json({ ok: true, recording: recorder.start(channel, codec) });
  }));

  app.post('/api/recordings/stop', wrap((req, res) => {
    const id = str(req.body?.id);
    if (!id) throw new Error('id is required');
    const rec = recorder.stop(id);
    if (!rec) throw new Error('unknown recording id');
    res.json({ ok: true, recording: rec });
  }));

  app.delete('/api/recordings/:id', wrap((req, res) => {
    res.json({ ok: recorder.remove(req.params.id ?? '') });
  }));

  app.post('/api/snapshot', wrap(async (req, res) => {
    const channel = numOr(req.body?.channel, 1);
    const lastFrame = state.lastFrameFor(channel);
    if (!lastFrame) throw new Error('no frame buffered yet for that channel — start the stream first');
    const url = await recorder.snapshot(lastFrame, state.media.find((m) => m.channel === channel)?.codec === 'h264' ? 'h264' : 'h265');
    res.json({ ok: true, url });
  }));

  // ---- network / tunnel ----
  app.post('/api/tunnel/start', wrap((_req, res) => {
    tunnel.start();
    res.json({ ok: true, tunnel: tunnel.status });
  }));

  app.post('/api/tunnel/stop', wrap((_req, res) => {
    tunnel.stop();
    res.json({ ok: true, tunnel: tunnel.status });
  }));

  app.post('/api/network/refresh', wrap((_req, res) => {
    res.json({ ok: true, network: network.refresh() });
  }));

  app.get('/api/logs', wrap((req, res) => {
    const since = numOr(req.query.since, 0);
    res.json({ ok: true, logs: logHistory(since), packets: state.packets.slice(0, 200) });
  }));

  app.get('/api/raw/frames/:channel', wrap((req, res) => {
    const frame = state.lastFrameFor(numOr(req.params.channel, 1));
    res.json({ ok: true, hex: frame ? frame.toString('hex').slice(0, 4096) : null });
  }));

  app.post('/api/raw/send', wrap((req, res) => {
    // Escape hatch for bench debugging: send a hand-crafted 808 body.
    const terminalId = str(req.body?.terminalId) ?? state.primaryDevice()?.terminalId;
    const msgId = numOr(req.body?.msgId, 0);
    const hexBody = String(req.body?.hex ?? '');
    if (!terminalId || !msgId) throw new Error('terminalId and msgId are required');
    if (!/^[0-9a-f]*$/i.test(hexBody.replace(/\s/g, ''))) throw new Error('hex body must be hex characters');
    jt808.send(terminalId, msgId, Buffer.from(hexBody.replace(/[^0-9a-f]/gi, ''), 'hex'));
    res.json({ ok: true });
  }));

  void bus;
  return app;
}

/**
 * Assemble the checklist input from live gateway state.
 *
 * Kept next to the route (rather than inside the onboarding module) because it
 * is the only place that knows how to read MediaMtxManager / MediaBridge /
 * NetworkManager. The checklist itself stays pure and unit-testable.
 */
export function onboardingReport(
  config: GatewayConfig,
  state: GatewayState,
  mediamtx: MediaMtxManager,
  bridge: MediaBridge,
  tunnel: TunnelManager,
): ChecklistReport {
  const snapshot = state.snapshot();
  // 'stopped' means "never started or deliberately stopped", which says nothing
  // about whether the binary exists — so ask the filesystem directly. Trusting
  // the state alone made a fresh install look provisioned.
  const mediaState = mediamtx.currentState().state;
  const haveMediamtx = mediaState !== 'missing' && mediamtx.binaryExists();

  const devices = snapshot.devices ?? [];
  const online = devices.filter((d) => d.state === 'ONLINE').length;
  const registered = devices.length - online;

  const candidates = (snapshot.network?.addresses ?? []).map((a) => ({
    address: a.address,
    kind: (a.address.startsWith('127.') || a.virtual ? 'loopback' : 'lan') as 'lan' | 'public' | 'loopback',
    iface: a.iface,
  }));

  return buildChecklist({
    media: {
      mediamtx: haveMediamtx,
      ffmpeg: fs.existsSync(config.ffmpegPath) || !config.ffmpegPath.includes(path.sep),
    },
    candidates,
    preferredHost: snapshot.network?.preferredIp ?? null,
    jt808Port: config.jt808Port,
    devices: { online, registered: Math.max(0, registered) },
    mediaSeen: bridge.hasSeenFrames(),
    tunnel: {
      enabled: !!config.tunnelMode && config.tunnelMode !== 'none',
      status: snapshot.tunnel?.status ?? 'disabled',
      tcpEndpoint: snapshot.tunnel?.url ?? null,
    },
    defaultToken:
      config.authToken === 'FLEETCAM-DEFAULT-TOKEN' ||
      config.authToken === 'fleetcam-dev-token' ||
      config.authToken.length < 16,
  });
}
