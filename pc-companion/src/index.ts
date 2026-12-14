import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config';
import { GatewayState } from './state';
import { Logger, onLogEntry } from './util/logger';
import { bus } from './bus';
import { Jt808Server } from './jt808Server';
import { Jt1078Server } from './jt1078Server';
import { MediaMtxManager } from './media/mediamtxManager';
import { MediaBridge } from './media/mediaBridge';
import { Recorder } from './media/recorder';
import { NetworkManager } from './net/networkManager';
import { TunnelManager } from './net/tunnelManager';
import { PairingService } from './pairing/pairingService';
import { CommandService } from './commands';
import { buildApi } from './http/api';
import { WsHub } from './http/wsHub';
import { openShell, windowAvailability } from './desktop/shell';
import { onboardingReport } from './http/api';

const log = new Logger('main');

/** Works both under tsx (src/) and compiled (dist/) so public/ is always found. */
function resolvePublicDir(): string {
  const candidates = [
    path.resolve(__dirname, '..', 'public'),
    path.resolve(process.cwd(), 'public'),
    path.resolve(__dirname, '..', '..', 'public'),
  ];
  const hit = candidates.find((c) => fs.existsSync(path.join(c, 'index.html')));
  if (!hit) throw new Error(`public/index.html not found (looked in ${candidates.join(', ')})`);
  return hit;
}

async function main(): Promise<void> {
  const config = loadConfig();
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(path.join(config.dataDir, 'recordings'), { recursive: true });

  const state = new GatewayState(config, config.authToken);
  onLogEntry((entry) => bus.emit('log', entry));

  const network = new NetworkManager({
    serviceName: 'FleetCam Companion',
    apiPort: config.httpPort,
    jt808Port: config.jt808Port,
    jt1078Port: config.jt1078Port,
    webrtcPort: config.webrtcPort,
    publicHost: config.publicHost,
    advertise: config.advertise,
  });
  state.network = network.refresh();

  const tunnel = new TunnelManager(config);
  const pairing = new PairingService(config, network, tunnel);
  const mediamtx = new MediaMtxManager(config);
  const bridge = new MediaBridge(config, state);
  const recorder = new Recorder(config, state);
  const jt808 = new Jt808Server(config, state);
  const jt1078 = new Jt1078Server(config, state);
  const commands = new CommandService(config, state, jt808);

  // ---- MediaMTX first: ffmpeg publishers need the RTSP endpoint present ----
  const iceHosts = [network.current.preferredIp, '127.0.0.1'].filter(Boolean) as string[];
  const mmStatus = await mediamtx.start(iceHosts);
  if (mmStatus.state === 'missing') {
    log.warn('Live video is disabled until MediaMTX is present. Run: npm run setup:mediamtx');
  }
  bridge.start();
  // Keep the recorder fed from the same frame stream the bridge sees.
  bus.on('media:frame', ({ frame }) => recorder.feed(frame));

  // ---- Protocol listeners ----
  try {
    await jt808.listen(config.jt808Port);
  } catch (err) {
    log.error(`could not bind JT/T 808 port ${config.jt808Port}: ${(err as Error).message}`);
  }
  try {
    await jt1078.listen(config.jt1078Port);
  } catch (err) {
    log.error(`could not bind JT/T 1078 port ${config.jt1078Port}: ${(err as Error).message}`);
  }

  // ---- HTTP + WS ----
  const app = buildApi({ config, state, commands, pairing, jt808, jt1078, mediamtx, bridge, recorder, network, tunnel });
  const publicDir = resolvePublicDir();
  // index.html is served no-cache: a technician iterating on the dashboard must
  // never get a stale console after a restart. Assets (if any) keep the max-age.
  app.get('/index.html', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(publicDir, 'index.html'));
  });
  app.use(
    expressStatic(publicDir, {
      setHeaders: (res: import('express').Response, filePath: string) => {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
      },
    }),
  );
  app.use('/recordings', expressStatic(path.join(config.dataDir, 'recordings'), { fallthrough: true }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      res.status(404).json({ ok: false, error: 'not found' });
      return;
    }
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  const server = http.createServer(app);
  const wsHub = new WsHub(state, commands, pairing);
  wsHub.attach(server);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.httpPort, '0.0.0.0', resolve);
  });

  network.start();
  if (config.tunnelMode !== 'none' || config.tunnelCommand) tunnel.start();
  state.pairing = pairing.payload();
  state.tunnel = { ...tunnel.status };

  bus.on('tunnel:changed', () => {
    state.tunnel = { ...tunnel.status };
  });
  setInterval(() => state.sweepStale(), 15_000).unref();
  setInterval(() => {
    state.network = network.refresh();
  }, 20_000).unref();

  // ---- Boot banner: exactly what a technician needs on screen ----
  const ip = network.current.preferredIp ?? '127.0.0.1';
  const line = '─'.repeat(64);
  process.stdout.write(`\n\x1b[36m${line}\x1b[0m\n`);
  process.stdout.write('\x1b[1m  FleetCam Studio · PC Companion Gateway\x1b[0m\n');
  process.stdout.write(`\x1b[36m${line}\x1b[0m\n`);
  process.stdout.write(`  Dashboard   http://localhost:${config.httpPort}\n`);
  process.stdout.write(`  LAN         http://${ip}:${config.httpPort}\n`);
  process.stdout.write(`  JT/T 808    0.0.0.0:${config.jt808Port}   (dashcam control + telemetry)\n`);
  process.stdout.write(`  JT/T 1078   0.0.0.0:${config.jt1078Port}   (RTP-over-TCP media in)\n`);
  process.stdout.write(`  RTSP        rtsp://${ip}:${config.rtspPort}/cam1  ·  /cam2\n`);
  process.stdout.write(`  WebRTC      http://${ip}:${config.webrtcPort}/cam1  ·  /cam2\n`);
  process.stdout.write(`  HLS         http://${ip}:${config.hlsPort}/cam1/index.m3u8\n`);
  process.stdout.write(`  MediaMTX    ${mmStatus.state}${mmStatus.error ? ` (${mmStatus.error})` : ''}\n`);
  process.stdout.write(`  SMS setup   ${pairing.smsTemplates().tcpServer}\n`);
  process.stdout.write(`  Data dir    ${config.dataDir}\n`);
  process.stdout.write(`\x1b[36m${line}\x1b[0m\n\n`);

  // ---- Onboarding: what is still missing, in one place ----
  const checklist = onboardingReport(config, state, mediamtx, bridge, tunnel);
  if (checklist.nextAction) {
    process.stdout.write(`\x1b[33m  Next step   ${checklist.nextAction.title}\x1b[0m\n`);
    process.stdout.write(`              ${checklist.nextAction.why}\n`);
    if (checklist.nextAction.payload) {
      process.stdout.write(`              \x1b[1m${checklist.nextAction.payload}\x1b[0m\n`);
    }
    process.stdout.write(`\x1b[36m${line}\x1b[0m\n\n`);
  }

  // ---- Desktop shell: a real window + tray instead of "open localhost" ----
  // FLEETCAM_NO_WINDOW=1 keeps the process headless (servers, CI, systemd).
  let shell: Awaited<ReturnType<typeof openShell>> | null = null;
  if (process.env.FLEETCAM_NO_WINDOW !== '1') {
    const availability = windowAvailability();
    const dashUrl = `http://localhost:${config.httpPort}`;
    shell = await openShell({
      url: dashUrl,
      title: 'FleetCam Studio',
      tray: process.env.FLEETCAM_NO_TRAY !== '1',
      log: (level, message) => (level === 'warn' ? log.warn(message) : log.info(message)),
      onWindowClosed: () => {
        // Closing the window stops the app, the way normal desktop software
        // behaves. Set FLEETCAM_KEEP_RUNNING=1 to keep the gateway alive.
        if (process.env.FLEETCAM_KEEP_RUNNING !== '1') {
          log.info('window closed — shutting down (set FLEETCAM_KEEP_RUNNING=1 to override)');
          shutdown('window-closed');
        }
      },
    });
    process.stdout.write(`  Desktop     ${shell.mode}${shell.mode === 'none' ? ` (${shell.detail})` : ''}\n`);
    if (shell.mode === 'none') {
      process.stdout.write(`              open http://localhost:${config.httpPort} in a browser\n`);
    }
    process.stdout.write(`\x1b[36m${line}\x1b[0m\n\n`);
    void availability;
  }
  void os;

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} received — shutting down`);
    shell?.close();
    wsHub.close();
    jt808.close();
    jt1078.close();
    bridge.stop();
    recorder.stopAll();
    tunnel.stop();
    network.stop();
    mediamtx.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => log.error(`unhandled rejection: ${String(reason)}`));
  process.on('uncaughtException', (err) => log.error(`uncaught exception: ${err.stack ?? err.message}`));
}

/** express.static re-exported so the main file has no express import ordering issue. */
function expressStatic(root: string, opts?: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const express = require('express') as typeof import('express');
  return express.static(root, { index: ['index.html'], maxAge: '1h', ...opts });
}

main().catch((err: Error) => {
  log.error(`fatal: ${err.stack ?? err.message}`);
  process.exit(1);
});
