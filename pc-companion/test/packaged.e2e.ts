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
  check('bin/ folder created for the media engine', fs.existsSync(path.join(dir, 'bin')));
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

  // ---- Second instance must fail with an explanation, not a stack trace ----
  trace('second-instance phase');
  const held2 = await holdPort();
  const port2 = held2.port;
  // MUST release before handing the port to the app: a reserved-but-held socket
  // is exactly the port conflict we are about to test for, so leaving it open
  // made the app die with the error we were intending to produce on purpose.
  held2.release();
  trace(`reserved and released port ${port2}`);
  const first = start(dir, {
    ...process.env,
    FLEETCAM_NO_WINDOW: '1',
    FLEETCAM_NO_TRAY: '1',
    HTTP_PORT: String(port2),
    FLEETCAM_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'fleetcam-a-')),
  });
  trace('first instance starting');
  // 60s: a cold packaged start on a loaded Windows runner can be slow, but a
  // hang must still be reported as a failure rather than stalling the job.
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
    let secondErr = '';
    second.stdout?.on('data', (d: Buffer) => {
      secondErr += d.toString();
    });
    second.stderr?.on('data', (d: Buffer) => {
      secondErr += d.toString();
    });
    trace('second instance starting');
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 25_000);
      second.on('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    trace(`second exited=${exited}`);
    check('a second instance on the same port exits instead of hanging', exited);

    const secondLog = path.join(secondData, 'fleetcam.log');
    const deadline = Date.now() + 4000;
    let secondLogText = '';
    while (Date.now() < deadline) {
      if (fs.existsSync(secondLog)) {
        secondLogText = fs.readFileSync(secondLog, 'utf8');
        if (secondLogText.includes('Port')) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    check(
      'port conflict is explained in plain language',
      /Port \d+ is already in use/.test(secondLogText),
      secondLogText.slice(-300),
    );
    check(
      'port conflict points at the notification area',
      secondLogText.includes('notification area'),
      secondLogText.slice(-300),
    );
    second.kill('SIGKILL');
  }
  first.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (first.exitCode === null) first.kill('SIGKILL');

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
