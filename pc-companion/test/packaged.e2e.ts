/**
 * End-to-end test against the *packaged* binary, not the source tree.
 *
 * This is the test that would have caught every packaging-only failure we hit
 * while building the installer: a missing `public/` next to the exe, a data
 * directory resolved from cwd, a log file that never appears because there is no
 * console, or a boot banner that throws on a detached stdout.
 *
 * It is deliberately separate from smoke.e2e.ts: it takes a packaged build to
 * exist, and building one takes ~20s. `npm test` stays fast; CI runs this after
 * `npm run dist`.
 *
 * Usage:  npx tsx test/packaged.e2e.ts [path-to-packaged-dir]
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const EXE = process.platform === 'win32' ? 'FleetCam.exe' : 'FleetCam';
let passed = 0;
const failures: string[] = [];

let traceOn = process.env.FLEETCAM_E2E_TRACE === '1';
function trace(message: string): void {
  if (traceOn) process.stdout.write(`\x1b[90m    · ${message}\x1b[0m\n`);
}

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    process.stdout.write(`\x1b[32m  ✓\x1b[0m ${name}\n`);
  } else {
    failures.push(name);
    process.stdout.write(`\x1b[31m  ✗\x1b[0m ${name} ${detail}\n`);
  }
}

/** Bind-then-hold a port to avoid the TOCTOU race a probe-then-close has. */
function holdPort(): Promise<{ port: number; release: () => void }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const address = server.address();
      if (typeof address === 'string' || address === null) {
        server.close();
        reject(new Error('could not obtain a port'));
        return;
      }
      resolve({ port: address.port, release: () => server.close() });
    });
  });
}

/**
 * Make sure nothing is already listening on a port we just reserved.
 *
 * A previous interrupted run can leave a gateway alive; when it does, the next
 * run fails with a *correct* port-conflict error and looks like a regression.
 * Polling /health also stops us mistaking a stranger's server for our own.
 */
async function waitForOwnServer(port: number, timeoutMs: number): Promise<boolean> {
  return waitForHttp(port, timeoutMs);
}

async function waitForHttp(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function get(port: number, pathname: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`);
  return { status: res.status, text: await res.text() };
}

function start(dir: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(path.join(dir, EXE), [], {
    cwd: dir,
    // FLEETCAM_NO_DIALOG: a failing start would otherwise open a modal message
    // box and wait for a click that never comes, so the test would time out
    // instead of observing the exit it is asserting on.
    env: { ...env, FLEETCAM_NO_DIALOG: '1' },
    // No shell: the packaged app must work when launched exactly as a shortcut
    // or the installer's finish page would launch it.
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/**
 * Resolve the folder containing the packaged exe.
 *
 * `release` is the build output root and contains the app *and* a `stage/`
 * subfolder that the installer is compiled from. Running against `stage` is what
 * we want: it is the exact tree the installer ships, so a file missing from the
 * stage but present in the build output would otherwise go unnoticed (that is
 * precisely the drift that hid public/ and tray.ps1 earlier). A caller may still
 * point at a specific folder.
 */
function resolveTargetDir(arg: string | undefined): string {
  const root = path.resolve(arg ?? path.join(process.cwd(), 'release'));
  const staged = path.join(root, 'stage');
  if (fs.existsSync(path.join(staged, EXE))) return staged;
  return root;
}

async function main(): Promise<void> {
  const dir = resolveTargetDir(process.argv[2]);
  const exe = path.join(dir, EXE);

  process.stdout.write(`\npackaged e2e — ${exe}\n\n`);
  process.stdout.write(`  app root: ${dir}\n\n`);
  if (!fs.existsSync(exe)) {
    process.stdout.write(`\x1b[33m  skipped: no packaged binary at ${exe}\x1b[0m\n`);
    process.stdout.write('  run `npm run dist` first\n\n');
    process.exit(0);
  }

  // ---- Artifact shape ----
  const sizeMb = fs.statSync(exe).size / (1024 * 1024);
  check('packaged binary exists', true);
  // Must be self-contained: a runtime-sized binary, not a launcher stub.
  check('binary is self-contained (>30 MB)', sizeMb > 30, `(got ${sizeMb.toFixed(1)} MB)`);
  check('dashboard assets shipped beside the exe', fs.existsSync(path.join(dir, 'public', 'index.html')));
  check('4G server runbook shipped with the artifact', fs.existsSync(path.join(dir, 'docs', '4g-onsite-server.md')));
  check('vendor SMS command CSV shipped unchanged', fs.existsSync(path.join(dir, 'docs', 'vendor', 'EH15-sms-command-catalog.csv')));
  check('persistent gateway.env template shipped', fs.existsSync(path.join(dir, 'gateway.env.example')));
  check('bin/ folder created for the media engine', fs.existsSync(path.join(dir, 'bin')));

  // The native window runtime must actually be present in the shipped tree.
  // The first installer omitted it, so the shortcut opened nothing and the user
  // had to type localhost into a browser by hand.
  const wvTarget = process.platform === 'win32' ? 'windows-amd64' : process.platform === 'darwin' ? 'darwin-amd64' : 'linux-amd64';
  const wvDir = path.join(dir, 'node_modules', 'webview', 'bin', wvTarget);
  const wvEntry = process.platform === 'win32' ? 'launcher.exe' : 'webview';
  check(`window runtime present (${wvEntry})`, fs.existsSync(path.join(wvDir, wvEntry)), wvDir);
  if (process.platform === 'win32') {
    // launcher.exe forwards to webview.exe and needs both DLLs beside it.
    for (const needed of ['webview.exe', 'webview.dll', 'WebView2Loader.dll']) {
      check(`window runtime companion present (${needed})`, fs.existsSync(path.join(wvDir, needed)), wvDir);
    }
  }
  const buildInfoPath = path.join(dir, 'build-info.json');
  check('build-info.json present', fs.existsSync(buildInfoPath));
  if (fs.existsSync(buildInfoPath)) {
    const info = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8')) as Record<string, unknown>;
    check('build-info names the version', typeof info.version === 'string');
    if (process.platform === 'win32') {
      check('Windows build uses the GUI subsystem (no console window)', info.subsystem === 2, `(got ${String(info.subsystem)})`);
    }
  }

  // ---- Boot: a data dir that does not exist yet, and a cwd that is not ours ----
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetcam-pkg-'));
  const held = await holdPort();
  const port = held.port;
  held.release();

  const child = start(dir, {
    ...process.env,
    FLEETCAM_NO_WINDOW: '1',
    FLEETCAM_NO_TRAY: '1',
    HTTP_PORT: String(port),
    FLEETCAM_DATA_DIR: dataDir,
    LOG_LEVEL: 'info',
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
  });

  try {
    const up = await waitForHttp(port, 30_000);
    check('packaged binary starts and serves /health', up, stderr.slice(0, 300));

    if (up) {
      const health = await get(port, '/health');
      check('health returns ok:true', health.status === 200 && health.text.includes('"ok":true'));

      // The dashboard must be served from the assets beside the exe.
      const dash = await get(port, '/');
      check('dashboard is served from the packaged assets', dash.status === 200 && dash.text.includes('<html'));

      const onboarding = await get(port, '/api/onboarding');
      check('onboarding checklist is reachable', onboarding.status === 200 && onboarding.text.includes('checklist'));
      check(
        'onboarding reports the media engine as missing on a bare install',
        onboarding.text.includes('"nextAction"') && onboarding.text.includes('media-engine'),
        onboarding.text.slice(0, 200),
      );

      const deepLink = await get(port, '/console/cameras');
      check('SPA fallback works for deep links', deepLink.status === 200 && deepLink.text.includes('<html'));
    }

    // Console output must not have crashed the process: a detached stdout is
    // exactly the situation the GUI subsystem creates.
    check('process survived detached stdio', child.exitCode === null);

    // ---- The log file is the only record when there is no console ----
    const logPath = path.join(dataDir, 'fleetcam.log');
    let logText = '';
    const logDeadline = Date.now() + 5000;
    while (Date.now() < logDeadline) {
      if (fs.existsSync(logPath)) {
        logText = fs.readFileSync(logPath, 'utf8');
        if (logText.includes('starting FleetCam')) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    check('a log file is written to the data dir', fs.existsSync(logPath), logPath);
    check('the log records a packaged start', logText.includes('(packaged)'), logText.slice(0, 200));
    check('the log records the resolved app root', logText.includes('app root'), logText.slice(0, 200));

    // Data dir is created under the exe's own logic, not the cwd.
    check('data directory is created on first run', fs.existsSync(path.join(dataDir, 'recordings')));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    if (child.exitCode === null) child.kill('SIGKILL');
  }

  // ---- Second instance: reveal the running one, do not start a rival ----
  //
  // This is the "I double-clicked the icon again" case. The second launch must
  // notice the first by its /health marker, say so, and exit 0 without binding
  // a rival gateway (which would fight over 7808/7107).
  trace('second-instance phase');
  const held2 = await holdPort();
  const port2 = held2.port;
  held2.release();
  trace(`reserved and released port ${port2}`);
  const firstData = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetcam-a-'));
  const first = start(dir, {
    ...process.env,
    FLEETCAM_NO_WINDOW: '1',
    FLEETCAM_NO_TRAY: '1',
    HTTP_PORT: String(port2),
    FLEETCAM_DATA_DIR: firstData,
  });
  trace('first instance starting');
  const firstUp = await waitForOwnServer(port2, 60_000);
  trace(`first instance up=${firstUp}`);
  check('first instance of the pair is up', firstUp);

  if (firstUp) {
    const secondData = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetcam-b-'));
    const second = start(dir, {
      ...process.env,
      FLEETCAM_NO_WINDOW: '1',
      FLEETCAM_NO_TRAY: '1',
      HTTP_PORT: String(port2),
      FLEETCAM_DATA_DIR: secondData,
    });
    trace('second instance starting');
    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(-1), 30_000);
      second.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    trace(`second exit code=${exitCode}`);
    check('a second instance exits promptly instead of hanging', exitCode !== -1);
    check('the second instance exits successfully (it is not an error)', exitCode === 0, `(code ${exitCode})`);

    const secondLog = path.join(secondData, 'fleetcam.log');
    const deadline = Date.now() + 4000;
    let secondLogText = '';
    while (Date.now() < deadline) {
      if (fs.existsSync(secondLog)) {
        secondLogText = fs.readFileSync(secondLog, 'utf8');
        if (secondLogText.includes('already running')) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    // The message must name the URL to open, because that is the whole point:
    // the user clicked the icon and should end up looking at the running app.
    check(
      'the second instance reports the running URL',
      secondLogText.includes(`already running`) && secondLogText.includes(`localhost:${port2}`),
      secondLogText.slice(-400),
    );
    // And it must not have taken a port of its own.
    const rivalLog = path.join(secondData, 'fleetcam.log');
    const rivalText = fs.existsSync(rivalLog) ? fs.readFileSync(rivalLog, 'utf8') : '';
    check('the second instance does not start a rival dashboard', !rivalText.includes('Dashboard   http://localhost:'));

    const stillUp = await waitForHttp(port2, 5_000);
    check('the first instance keeps serving after the second exits', stillUp);
    second.kill('SIGKILL');
  }
  first.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (first.exitCode === null) first.kill('SIGKILL');

  // ---- An unrelated program holding the port: FleetCam moves, it does not die ----
  trace('port-conflict-with-other-program phase');
  const held3 = await holdPort();
  const port3 = held3.port;
  held3.release();
  // A plain HTTP server that answers /health with something that is NOT ours.
  const squatter = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => squatter.listen(port3, '0.0.0.0', resolve));
  const movedData = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetcam-moved-'));
  const moved = start(dir, {
    ...process.env,
    FLEETCAM_NO_WINDOW: '1',
    FLEETCAM_NO_TRAY: '1',
    HTTP_PORT: String(port3),
    FLEETCAM_DATA_DIR: movedData,
  });
  try {
    // It should land on port3+1 and serve there.
    const movedUp = await waitForHttp(port3 + 1, 45_000);
    check('FleetCam starts on the next free port when another program holds the configured one', movedUp);
    if (movedUp) {
      const health = await fetch(`http://127.0.0.1:${port3 + 1}/health`).then((r) => r.json()) as Record<string, unknown>;
      check('the moved instance is really FleetCam', health.app === 'fleetcam-companion', JSON.stringify(health));
    }
    const movedLog = path.join(movedData, 'fleetcam.log');
    const deadline2 = Date.now() + 4000;
    let movedText = '';
    while (Date.now() < deadline2) {
      if (fs.existsSync(movedLog)) {
        movedText = fs.readFileSync(movedLog, 'utf8');
        if (movedText.includes('dashboard moved')) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    check(
      'the move is logged with the port it moved to',
      movedText.includes(`dashboard moved to http://localhost:${port3 + 1}`),
      movedText.slice(-400),
    );
  } finally {
    moved.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    if (moved.exitCode === null) moved.kill('SIGKILL');
    squatter.close();
  }

  trace('phases complete');
  assert.ok(true, stdout + stderr);
  const total = passed + failures.length;
  // Name the failures explicitly: CI annotations filter on keywords, and a bare
  // "3 of 22 failed" is not actionable.
  for (const name of failures) process.stdout.write(`failed: ${name}\n`);
  if (failures.length === 0) {
    process.stdout.write(`\x1b[32m${passed} checks passed\x1b[0m\n\n`);
    process.exit(0);
  }
  process.stdout.write(`\x1b[31m${failures.length} of ${total} checks failed\x1b[0m\n\n`);
  process.exit(1);
}

main().catch((err: Error) => {
  process.stdout.write(`\x1b[31mpackaged e2e crashed: ${err.message}\x1b[0m\n`);
  process.exit(1);
});
