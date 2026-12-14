/**
 * Native desktop shell: opens the dashboard in its own window and (on Windows)
 * a tray icon, so nobody ever types `localhost:3000` again.
 *
 * Hard requirement: **the gateway always keeps running.** A missing GUI runtime,
 * a headless Linux box, an RDP session without a desktop — all of these must
 * degrade to "dashboard is at http://…" and never take the server down with them.
 * This is why every entry point here is guarded and the child is watched.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appRoot, binDir } from './runtime';

export type ShellMode = 'window' | 'browser' | 'tray' | 'none';

export interface ShellOptions {
  /** URL the window should show. */
  url: string;
  /** Window title. */
  title?: string;
  width?: number;
  height?: number;
  /** Also show a Windows tray icon (adds a menu: open / folder / quit). */
  tray?: boolean;
  /** Called when the user closes the window (so the caller can decide to exit). */
  onWindowClosed?: () => void;
  /** Structured log sink. */
  log?: (level: 'info' | 'warn', message: string) => void;
  /** Data directory, so the tray's "Open data folder" points at real data. */
  dataDir?: string;
  /**
   * Leave the window process running when this process exits.
   *
   * Used by the "FleetCam is already running" path: the second launch opens a
   * window onto the *existing* gateway and immediately exits, so it must not
   * take the window down with it (which a non-detached child would do when the
   * parent's stdio closes).
   */
  detach?: boolean;
}

export interface ShellHandle {
  mode: ShellMode;
  /** Human-readable explanation of what happened, for the startup banner. */
  detail: string;
  close(): void;
}

// Packaged installs live under the exe; source runs stay under the repo.
const root = appRoot();

/**
 * Resolve the bundled webview binary for this platform, if it ships one.
 *
 * On Windows this must be **launcher.exe**, not webview.exe. WebView2 runs in
 * an AppContainer which is denied loopback access by default, so a window
 * pointed at http://localhost:3000 loads forever with a blank page unless the
 * loopback exemption has been applied. launcher.exe does exactly that (and
 * re-launches itself elevated the first time), then forwards every flag to
 * webview.exe. The upstream README is explicit that a distributed app's
 * shortcut should point at launcher.exe.
 *
 * The surrounding files (webview.exe, webview.dll, WebView2Loader.dll) must sit
 * beside it — they are copied together by scripts/package.ts.
 */
export function findWebviewBinary(): string | null {
  const target =
    process.platform === 'win32'
      ? 'windows-amd64'
      : process.platform === 'darwin'
        ? 'darwin-amd64'
        : 'linux-amd64';
  const dir = path.join(root, 'node_modules', 'webview', 'bin', target);
  const names =
    process.platform === 'win32' ? ['launcher.exe', 'webview.exe'] : ['webview', 'launcher'];
  for (const name of names) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Open the dashboard in the user's default browser.
 *
 * The last-resort path when no native window can be shown. Earlier this skipped
 * straight to printing a URL, which is how the operator ended up typing
 * localhost into Chrome by hand — the exact thing the app exists to avoid.
 * Returns true if the launch command was issued.
 */
export function openInBrowser(url: string): boolean {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { spawn: spawnChild } = require('node:child_process') as typeof import('node:child_process');
  try {
    if (process.platform === 'win32') {
      // `start` is a cmd builtin; the empty string is its title argument.
      spawnChild('cmd', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true, detached: true }).unref();
    } else if (process.platform === 'darwin') {
      spawnChild('open', [url], { stdio: 'ignore', detached: true }).unref();
    } else {
      spawnChild('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Can we actually show a window here?
 *
 * Checked in order of cheapness, and every "no" carries a reason the operator
 * can act on. `FLEETCAM_NO_WINDOW=1` is the explicit off switch for servers.
 */
export function windowAvailability(): { ok: boolean; reason: string; binary: string | null } {
  if (process.env.FLEETCAM_NO_WINDOW === '1') {
    return { ok: false, reason: 'window disabled by FLEETCAM_NO_WINDOW=1', binary: null };
  }
  const binary = findWebviewBinary();
  if (!binary) {
    return { ok: false, reason: 'desktop shell not installed (optional dependency "webview" missing)', binary: null };
  }
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return { ok: false, reason: 'no display server (headless)', binary };
  }
  return { ok: true, reason: 'available', binary };
}

function spawnWindow(
  opts: ShellOptions,
  binary: string,
  log: NonNullable<ShellOptions['log']>,
  detached = false,
): Promise<ChildProcess> {
  // The webview binary takes `/flag` on Windows and `--flag` elsewhere.
  const flag = process.platform === 'win32' ? '/' : '--';
  const args = [
    `${flag}url`, opts.url,
    `${flag}title`, opts.title ?? 'FleetCam',
    `${flag}width`, String(opts.width ?? 1440),
    `${flag}height`, String(opts.height ?? 920),
  ];
  const child = spawn(binary, args, { stdio: 'inherit', windowsHide: false, detached });
  child.on('error', (err) => log('warn', `window process error: ${err.message}`));
  return Promise.resolve(child);
}

/**
 * The Windows tray icon, implemented with PowerShell + WinForms.
 *
 * This is deliberately not a native module: `System.Windows.Forms.NotifyIcon`
 * ships with every Windows 10/11 install, so the tray costs zero dependencies,
 * zero build step, and nothing to compile when the app is repackaged.
 */
function startTray(opts: ShellOptions, log: NonNullable<ShellOptions['log']>): ChildProcess | null {
  if (process.platform !== 'win32') return null;
  if (process.env.FLEETCAM_NO_TRAY === '1') return null;
  const script = path.join(__dirname, 'tray.ps1');
  if (!fs.existsSync(script)) {
    log('warn', 'tray script missing');
    return null;
  }
  const powershell = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const child = spawn(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script,
      '-Url', opts.url,
      '-DataDir', opts.dataDir ?? path.join(root, 'data'),
      '-Title', opts.title ?? 'FleetCam',
      '-BinDir', binDir(),
      '-AppDir', root,
      '-IconFile', path.join(root, 'assets', 'fleetcam.ico')],
    { stdio: 'ignore', windowsHide: true, detached: false },
  );
  child.on('error', (err) => log('warn', `tray process error: ${err.message}`));
  log('info', 'tray icon started');
  return child;
}

/** Open the browser when no window is possible; log either way. */
function tryBrowser(url: string, log: NonNullable<ShellOptions['log']>): boolean {
  if (process.env.FLEETCAM_NO_BROWSER === '1') return false;
  const ok = openInBrowser(url);
  if (ok) log('info', `opened the dashboard in the default browser: ${url}`);
  else log('warn', `could not open a browser — the dashboard is at ${url}`);
  return ok;
}

/**
 * Try to give the operator a real application window.
 *
 * Returns a handle describing what actually happened — callers print `detail`
 * so a headless start is obvious instead of looking like a broken install.
 */
export async function openShell(opts: ShellOptions): Promise<ShellHandle> {
  const log = opts.log ?? (() => undefined);
  const availability = windowAvailability();

  const trayWanted = opts.tray !== false;
  let trayChild: ChildProcess | null = null;

  if (!availability.ok) {
    // Still offer the tray when only the *window* is unavailable (e.g. an RDP
    // session with a desktop but no WebView2 runtime).
    if (trayWanted) trayChild = startTray(opts, log);
    // Never leave the operator staring at nothing with a URL only in a log
    // file: open the default browser instead. FLEETCAM_NO_BROWSER=1 disables
    // this for headless/servers, where a browser popup would be wrong.
    const browserNote = tryBrowser(opts.url, log);
    return {
      mode: browserNote ? 'browser' : trayChild ? 'tray' : 'none',
      detail: browserNote ? `${availability.reason}; opened the default browser` : availability.reason,
      close: () => trayChild?.kill(),
    };
  }

  let child: ChildProcess;
  try {
    child = await spawnWindow(opts, availability.binary!, log, opts.detach === true);
  } catch (err) {
    log('warn', `could not open window: ${(err as Error).message}`);
    if (trayWanted) trayChild = startTray(opts, log);
    const browserNote = tryBrowser(opts.url, log);
    return {
      mode: browserNote ? 'browser' : trayChild ? 'tray' : 'none',
      detail: (err as Error).message,
      close: () => trayChild?.kill(),
    };
  }

  if (trayWanted) trayChild = startTray(opts, log);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (opts.detach) return; // the window outlives this process on purpose
    try {
      if (!child.killed) child.kill();
    } catch {
      /* already gone */
    }
    try {
      trayChild?.kill();
    } catch {
      /* already gone */
    }
  };

  child.on('exit', (code) => {
    if (closed) return;
    closed = true;
    log('info', `window closed (code ${code ?? 'n/a'})`);
    opts.onWindowClosed?.();
  });

  return { mode: 'window', detail: `native window → ${opts.url}`, close };
}
