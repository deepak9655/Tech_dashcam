import dotenv from 'dotenv';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config';
import { GatewayState } from './state';
import { Logger, onLogEntry, setFileSink } from './util/logger';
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
import { openShell } from './desktop/shell';
import { onboardingReport } from './http/api';
import { bindWithFallback } from './http/portSelection';
import {
  IS_PACKAGED,
  appRoot,
  defaultDataDir,
  describePortFailure,
  enableFileLogging,
  publicDir as packagedPublicDir,
  showErrorDialog,
} from './desktop/runtime';

const log = new Logger('main');

// `--server` is the one-PC, always-on deployment mode: no native window/tray,
// no LAN/mDNS discovery, and the admin HTTP surface is loopback-only. The
// JT/T listeners remain bound on all interfaces so cameras can connect via a
// direct public route or an installed TCP tunnel.
if (process.argv.includes('--server')) {
  process.env.FLEETCAM_SERVER_MODE = '1';
  process.env.FLEETCAM_NO_WINDOW = '1';
  process.env.FLEETCAM_NO_TRAY = '1';
  process.env.FLEETCAM_NO_BROWSER = '1';
  process.env.FLEETCAM_KEEP_RUNNING = '1';
}

/** Works both under tsx (src/) and compiled (dist/) so public/ is always found. */
function resolvePublicDir(): string {
  const candidates = [
    // Packaged: public/ sits beside FleetCam.exe.
    packagedPublicDir(),
    path.resolve(__dirname, '..', 'public'),
    path.resolve(appRoot(), 'public'),
  ];
  const hit = candidates.find((c) => fs.existsSync(path.join(c, 'index.html')));
  if (!hit) throw new Error(`public/index.html not found (looked in ${candidates.join(', ')})`);
  return hit;
}

async function main(): Promise<void> {
  // Packaged server settings live with the persistent gateway data, not beside
  // Program Files and not in a launcher's unpredictable working directory.
  // This lets an operator configure a tunnel once and have it survive upgrades.
  if (!IS_PACKAGED) dotenv.config();
  dotenv.config({ path: path.join(defaultDataDir(), 'gateway.env') });
  const config = loadConfig();

  // A packaged app has no console, so the log file is the only record of what
  // happened. Start it before anything else can fail.
  const fileLog = enableFileLogging(config.dataDir);
  setFileSink((line) => fileLog.write(line));
  log.info(
    `starting FleetCam ${process.env.npm_package_version ?? '1.0.0'} ` +
      `(${IS_PACKAGED ? 'packaged' : 'source'}) on ${process.platform}/${process.arch}`,
  );
  log.info(`app root ${appRoot()} · data dir ${config.dataDir}`);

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

  // ---- Bind the dashboard port before anything that can fail independently ----
  //
  // "Port 3000 already in use" used to be a hard stop, which for a double-clicked
  // app is a dead end: the only cure was an environment variable. Now the two
  // cases are separated — if another FleetCam owns the port we activate that one
  // instead of starting a rival, and if an unrelated program owns it we simply
  // take the next free port and say so.
  const bind = await bindWithFallback(server, {
    preferred: config.httpPort,
    host: config.httpHost,
    onSkip: (port, owner) => {
      // Only report a genuine fallback here. When another FleetCam holds the
      // port the outcome is "activate it", not "try the next one", and logging
      // "trying the next one" next to that is simply wrong.
      if (owner.kind === 'fleetcam') {
        log.info(`port ${port} is held by another FleetCam instance`);
      } else {
        log.warn(`port ${port} is in use by another program — trying the next one`);
      }
    },
  });

  if (!bind.error && bind.existing) {
    // Same user clicked the icon twice, or a shortcut while it was running.
    // Bring the running instance forward rather than fighting it for JT/T ports.
    log.info(`FleetCam is already running at ${bind.existing.url} — opening that window instead`);
    safeWrite(`\n  FleetCam is already running: ${bind.existing.url}\n\n`);
    if (process.env.FLEETCAM_NO_WINDOW !== '1') {
      // A separate process opens the window on the existing gateway; the second
      // gateway exits so it cannot double-bind 7808/7107.
      try {
        await openShell({
          url: bind.existing.url,
          title: 'FleetCam Studio',
          tray: false,
          detach: true,
          dataDir: bind.existing.dataDir ?? config.dataDir,
        });
      } catch {
        /* opening the window is best-effort */
      }
    }
    // Flush the log before exiting. process.exit() truncates a pending
    // WriteStream, and this line ("already running at ...") is the only
    // explanation a user or a support call gets -- verified by the packaged
    // e2e, which found it missing on Windows.
    const finish = (): void => {
      fileLog.close();
      setTimeout(() => process.exit(0), process.env.FLEETCAM_NO_WINDOW === '1' ? 20 : 500);
    };
    finish();
    return;
  }

  if (bind.error) {
    const friendly = bind.skipped.length
      ? `Port ${config.httpPort} is already in use. ${bind.error}. FleetCam may already be running — look for its icon in the notification area (bottom-right of the taskbar).`
      : bind.error;
    log.error(friendly);
    throw new Error(friendly);
  }

  if (bind.changed) {
    config.httpPort = bind.port;
    log.warn(`dashboard moved to http://localhost:${bind.port} (port ${bind.skipped.join(', ')} was busy)`);
  }

  // Attach the WebSocket hub only once the port is settled. Attaching earlier
  // makes `ws` emit its own "listen EADDRINUSE" for every failed attempt, which
  // reads like a fatal error in the log while the app is in fact recovering.
  wsHub.attach(server);


  // ---- MediaMTX: ffmpeg publishers need the RTSP endpoint present ----
  const iceHosts = [network.current.preferredIp, '127.0.0.1'].filter(Boolean) as string[];
  const mmStatus = await mediamtx.start(iceHosts);
  if (mmStatus.state === 'missing') {
    log.warn('Live video is disabled until MediaMTX is present. Use the tray menu → "Install media engine".');
  }
  bridge.start();
  // Keep the recorder fed from the same frame stream the bridge sees.
  bus.on('media:frame', ({ frame }) => recorder.feed(frame));

  // ---- Protocol listeners ----
  // The dashboard is already serving, so a protocol-port clash is degraded but
  // survivable: cameras cannot connect, yet the operator still gets a window
  // with the error in it instead of an app that failed to open.
  try {
    await jt808.listen(config.jt808Port);
  } catch (err) {
    log.error(describePortFailure(config.jt808Port, err));
  }
  try {
    await jt1078.listen(config.jt1078Port);
  } catch (err) {
    log.error(describePortFailure(config.jt1078Port, err));
  }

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
  // Guarded because the packaged GUI binary has no console to write to.
  const ip = network.current.preferredIp ?? '127.0.0.1';
  const line = '─'.repeat(64);
  safeWrite(`\n\x1b[36m${line}\x1b[0m\n`);
  safeWrite('\x1b[1m  FleetCam Studio · PC Companion Gateway\x1b[0m\n');
  safeWrite(`\x1b[36m${line}\x1b[0m\n`);
  safeWrite(`  Dashboard   http://localhost:${config.httpPort}\n`);
  safeWrite(`  LAN         http://${ip}:${config.httpPort}\n`);
  safeWrite(`  JT/T 808    0.0.0.0:${config.jt808Port}   (dashcam control + telemetry)\n`);
  safeWrite(`  JT/T 1078   0.0.0.0:${config.jt1078Port}   (RTP-over-TCP media in)\n`);
  safeWrite(`  RTSP        rtsp://${ip}:${config.rtspPort}/cam1  ·  /cam2\n`);
  safeWrite(`  WebRTC      http://${ip}:${config.webrtcPort}/cam1  ·  /cam2\n`);
  safeWrite(`  HLS         http://${ip}:${config.hlsPort}/cam1/index.m3u8\n`);
  safeWrite(`  MediaMTX    ${mmStatus.state}${mmStatus.error ? ` (${mmStatus.error})` : ''}\n`);
  safeWrite(`  SMS setup   ${pairing.smsTemplates().tcpServer}\n`);
  safeWrite(`  Data dir    ${config.dataDir}\n`);
  safeWrite(`\x1b[36m${line}\x1b[0m\n\n`);

  // ---- Onboarding: what is still missing, in one place ----
  const checklist = onboardingReport(config, state, mediamtx, bridge, tunnel);
  if (checklist.nextAction) {
    safeWrite(`\x1b[33m  Next step   ${checklist.nextAction.title}\x1b[0m\n`);
    safeWrite(`              ${checklist.nextAction.why}\n`);
    if (checklist.nextAction.payload) {
      safeWrite(`              \x1b[1m${checklist.nextAction.payload}\x1b[0m\n`);
    }
    safeWrite(`\x1b[36m${line}\x1b[0m\n\n`);
  }

  // ---- Desktop shell: a real window + tray instead of "open localhost" ----
  // FLEETCAM_NO_WINDOW=1 keeps the process headless (servers, CI, systemd).
  let shell: Awaited<ReturnType<typeof openShell>> | null = null;
  if (process.env.FLEETCAM_NO_WINDOW !== '1') {
    const dashUrl = `http://localhost:${config.httpPort}`;
    shell = await openShell({
      url: dashUrl,
      title: 'FleetCam Studio',
      dataDir: config.dataDir,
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
    safeWrite(`  Desktop     ${shell.mode}${shell.mode === 'none' ? ` (${shell.detail})` : ''}\n`);
    if (shell.mode === 'none') {
      safeWrite(`              open http://localhost:${config.httpPort} in a browser\n`);
    }
    safeWrite(`\x1b[36m${line}\x1b[0m\n\n`);
  }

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
    server.close(() => {
      fileLog.close();
      process.exit(0);
    });
    setTimeout(() => {
      fileLog.close();
      process.exit(0);
    }, 3000).unref();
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
  const message = err?.message ?? String(err);
  log.error(`fatal: ${err.stack ?? message}`);
  const dataDir = defaultDataDir();
  const logPath = path.join(dataDir, 'fleetcam.log');
  // Packaged = nobody is watching a console. Show the failure.
  if (IS_PACKAGED) showErrorDialog('FleetCam could not start', message, logPath);
  // Flush the log before dying: the fatal message is the thing a technician
  // reads, and process.exit() would truncate it.
  setTimeout(
    () => {
      try {
        setFileSink(null);
      } catch {
        /* ignore */
      }
      process.exit(1);
    },
    IS_PACKAGED ? 500 : 50,
  );
});

/** stdout that cannot throw when no console is attached (packaged .exe). */
function safeWrite(text: string): void {
  try {
    if (process.stdout.writable) process.stdout.write(text);
  } catch {
    /* no console */
  }
}
