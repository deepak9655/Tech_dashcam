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

export type ShellMode = 'window' | 'tray' | 'none';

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

/** Resolve the bundled webview binary for this platform, if it ships one. */
export function findWebviewBinary(): string | null {
  const target =
    process.platform === 'win32'
      ? 'windows-amd64'
      : process.platform === 'darwin'
        ? 'darwin-amd64'
        : 'linux-amd64';
  for (const base of [
    path.join(root, 'node_modules', 'webview', 'bin', target),
    path.join(root, 'node_modules', 'webview', 'bin', target, 'launcher.exe'),
  ]) {
    const candidate = fs.existsSync(base) && fs.statSync(base).isDirectory()
      ? path.join(base, process.platform === 'win32' ? 'webview.exe' : 'webview')
      : base;
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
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
    return {
      mode: trayChild ? 'tray' : 'none',
      detail: availability.reason,
      close: () => trayChild?.kill(),
    };
  }

  let child: ChildProcess;
  try {
    child = await spawnWindow(opts, availability.binary!, log, opts.detach === true);
  } catch (err) {
    log('warn', `could not open window: ${(err as Error).message}`);
    if (trayWanted) trayChild = startTray(opts, log);
    return { mode: trayChild ? 'tray' : 'none', detail: (err as Error).message, close: () => trayChild?.kill() };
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
