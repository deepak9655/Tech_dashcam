/**
 * Desktop-runtime concerns that only exist once the gateway is a packaged .exe.
 *
 * Three problems appear the moment the app stops being `node dist/index.js` and
 * becomes a double-clickable program:
 *
 *  1. **cwd is meaningless.** A shortcut can start the process in `C:\Windows\
 *     System32` or in the user's Downloads folder. Anything resolved relative to
 *     `process.cwd()` (data dir, bin/mediamtx.exe, public/) then points at the
 *     wrong place, or at a directory the user cannot write to. Everything must
 *     hang off the executable's own directory.
 *
 *  2. **stdout may not exist.** The shipped .exe is built for the Windows GUI
 *     subsystem so that double-clicking it does not paint a black console
 *     window. A GUI process has no console attached, so `process.stdout.write`
 *     can throw or silently discard. Logs must therefore go to a file as well,
 *     and the boot banner must be optional.
 *
 *  3. **Nobody can read the output.** If the packaged app fails to start, the
 *     user sees a window that does not open and no error anywhere. Uncaught
 *     errors and early boot failures must be captured to a log file, and startup
 *     failures must be surfaced as a visible dialog.
 *
 * All of this is inert when running from source, so tests and the CLI behave
 * exactly as before.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function seaIsSea(): boolean {
  try {
    // Present only on Node builds that support Single Executable Applications.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sea = require('node:sea') as { isSea?: () => boolean };
    return typeof sea.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}

/** True when this process is a packaged single-file executable (the .exe). */
export const IS_PACKAGED: boolean = (() => {
  if (process.env.FLEETCAM_FORCE_PACKAGED === '1') return true;
  return seaIsSea();
})();

/**
 * Directory that all runtime paths hang off.
 *
 * - Packaged: the folder holding FleetCam.exe (inside Program Files).
 * - From source: the package root, so behaviour is unchanged.
 */
export function appRoot(): string {
  if (IS_PACKAGED) return path.dirname(process.execPath);
  return path.resolve(__dirname, '..', '..');
}

/**
 * Where mutable state lives. Packaged installs must never write next to the
 * binary: `C:\Program Files` is read-only for normal users, and an installer
 * that needs admin rights just to record a pairing would be a support nightmare.
 */
export function defaultDataDir(): string {
  if (process.env.FLEETCAM_DATA_DIR) return process.env.FLEETCAM_DATA_DIR;
  if (!IS_PACKAGED) return path.resolve(process.cwd(), 'data');
  const programData = process.env.PROGRAMDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(programData, 'FleetCam');
}

/** Where bundled third-party binaries live (mediamtx.exe, ffmpeg.exe). */
export function binDir(): string {
  return path.join(appRoot(), 'bin');
}

/** Directory holding the dashboard's static files. */
export function publicDir(): string {
  return path.join(appRoot(), 'public');
}

/**
 * Was this process started with a console attached?
 *
 * On Windows a GUI-subsystem binary is detached from any console, which is
 * exactly what we want for double-click launches — but it also breaks the
 * smoke tests if they ever run the packaged binary, so it is observable.
 */
export function hasConsole(): boolean {
  if (process.platform !== 'win32') return true;
  if (process.env.FLEETCAM_FORCE_CONSOLE === '1') return true;
  try {
    // @ts-expect-error -- internal binding, only used as a probe
    const tty = process.binding('tty_wrap') as { isTTY?: unknown };
    void tty;
  } catch {
    /* not fatal */
  }
  // tty.WriteStream instances only exist when a console is attached.
  return typeof (process.stdout as { fd?: number }).fd === 'number' && process.stdout.isTTY !== undefined
    ? process.stdout.writable
    : false;
}

/**
 * Mirror log lines to a file so a packaged app that shows no console still
 * leaves a trail a technician can ask for over the phone.
 *
 * Appends, with a size cap, and never throws: logging must not be able to take
 * down the gateway (e.g. a full disk, or an antivirus holding the handle).
 */
export function enableFileLogging(dir: string, filename = 'fleetcam.log'): {
  path: string;
  write: (line: string) => void;
  close: () => void;
  /** No-op kept for callers that want an explicit flush point. */
  flush: () => void;
} {
  const target = path.join(dir, filename);
  let fd: number | null = null;
  let closed = false;

  try {
    fs.mkdirSync(dir, { recursive: true });
    rotateIfLarge(target, 5 * 1024 * 1024);
    // Open the handle synchronously.
    //
    // `createWriteStream` is asynchronous: on an unwritable path (a full disk, a
    // read-only volume, `Program Files` without rights) the first write can block
    // in the threadpool while the open is retried, which hangs the whole gateway
    // at boot. Opening the fd first turns that into an immediate, catchable error
    // and the app starts without file logging instead.
    fd = fs.openSync(target, 'a');
  } catch {
    fd = null;
  }

  /**
   * Write straight through to the fd.
   *
   * Buffering looked tidier, but a live install with a healthy disk never
   * reaches the 64-line boundary while idle, so `fleetcam.log` stayed empty
   * until shutdown — and "View log" in the tray showed nothing. Small
   * synchronous writes are the right trade for a file read by a technician.
   */
  const writeThrough = (text: string): void => {
    if (fd === null || closed) return;
    try {
      fs.writeSync(fd, text);
    } catch {
      /* disk full, handle closed by antivirus — never fatal */
    }
  };

  return {
    path: target,
    write(line: string): void {
      writeThrough(`${line}\n`);
    },
    flush(): void {
      /* writes are unbuffered; kept for callers that want the flush point */
    },
    close(): void {
      if (closed) return;
      closed = true;
      try {
        if (fd !== null) fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      fd = null;
    },
  };
}

function rotateIfLarge(file: string, maxBytes: number): void {
  try {
    const st = fs.statSync(file);
    if (st.size <= maxBytes) return;
    const previous = `${file}.1`;
    fs.rmSync(previous, { force: true });
    fs.renameSync(file, previous);
  } catch {
    /* first run, or no permission — not worth failing over */
  }
}

/**
 * Show a blocking error dialog so a failed start is not a silent no-op.
 *
 * Uses PowerShell + WinForms, matching the tray: it is present on every Windows
 * install and needs no native module. Resolves immediately elsewhere.
 */
export function showErrorDialog(title: string, message: string, logPath?: string): void {
  const body = logPath ? `${message}\n\nLog file:\n${logPath}` : message;
  // A MessageBox waits for a click. In an unattended context (CI, a scheduled
  // task, a server) nobody is there to click it, so the process would hang until
  // the timeout instead of exiting -- which looks like a frozen app. Callers that
  // cannot show UI set FLEETCAM_NO_DIALOG=1.
  if (process.env.FLEETCAM_NO_DIALOG === '1') {
    try {
      process.stderr.write(`${title}: ${body}\n`);
    } catch {
      /* no console */
    }
    return;
  }
  if (process.platform === 'win32') {
    const powershell = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    const escaped = (s: string): string => s.replace(/'/g, "''");
    const script =
      'Add-Type -AssemblyName System.Windows.Forms;' +
      `[System.Windows.Forms.MessageBox]::Show('${escaped(body)}','${escaped(title)}',` +
      '[System.Windows.Forms.MessageBoxButtons]::OK,[System.Windows.Forms.MessageBoxIcon]::Error)';
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
      spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 60_000,
      });
      return;
    } catch {
      /* fall through to the console path */
    }
  }
  try {
    process.stderr.write(`${title}: ${body}\n`);
  } catch {
    /* nothing else we can do */
  }
}

/**
 * Human-readable reason a port could not be bound, since this is the single
 * most likely first-run failure on a real desk (another copy already running,
 * or a corporate agent squatting on port 3000).
 */
export function describePortFailure(port: number, err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'EADDRINUSE') {
    return (
      `Port ${port} is already in use. FleetCam may already be running — look for its ` +
      `icon in the notification area (bottom-right of the taskbar). If it is not there, ` +
      `another program is using port ${port}.`
    );
  }
  if (code === 'EACCES') {
    return `Port ${port} needs administrator rights. Right-click FleetCam and choose "Run as administrator".`;
  }
  return `Could not start the dashboard on port ${port}: ${(err as Error)?.message ?? String(err)}`;
}
