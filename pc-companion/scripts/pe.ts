/**
 * Flip the PE subsystem from console (3) to GUI (2).
 *
 * ## Why this matters more than it sounds
 *
 * Node's official `node.exe` is a **console** application. Baked into a
 * single-file executable and installed with a Start-menu shortcut, double-
 * clicking it pops a black console window that sits there for the life of the
 * app — and that window is the entire thing the customer complained about
 * ("nobody should see a command prompt").
 *
 * Changing the subsystem to `IMAGE_SUBSYSTEM_WINDOWS_GUI` (2) makes Windows
 * launch the program without allocating a console. For a Node SEA this is safe
 * and is the standard trick used by packaged Node apps: Node does not require a
 * console, and when one *is* wanted (CI, `--console`, running from a terminal
 * that already owns one) stdout still works because the handles are inherited.
 *
 * What we must then handle ourselves, and do:
 *  - stdout may be gone        → Logger writes to a guarded stream (src/util/logger.ts)
 *  - crashes are invisible     → fatal handler shows a MessageBox and a log file
 *  - users cannot see progress → the window itself is the UI
 *
 * When the app *is* started from an existing console (`FleetCam.exe` typed into
 * cmd, or run by CI), the attachment is inherited, so output still appears.
 * That keeps this debuggable while removing the popup for normal users.
 */
import fs from 'node:fs';

/** PE subsystem values we care about. */
export const SUBSYSTEM_WINDOWS_GUI = 2;
export const SUBSYSTEM_WINDOWS_CUI = 3;

/** Locate the Optional Header's Subsystem field. Null when not a valid PE. */
export function findSubsystemOffset(buf: Buffer): number | null {
  if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) return null; // "MZ"
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length) return null;
  if (buf.toString('latin1', peOffset, peOffset + 4) !== 'PE\u0000\u0000') return null;
  const optionalHeader = peOffset + 24;
  if (optionalHeader + 70 > buf.length) return null;
  const magic = buf.readUInt16LE(optionalHeader);
  // 0x10b = PE32, 0x20b = PE32+ (64-bit). Subsystem sits at the same offset in
  // both layouts: 68 bytes into the optional header.
  if (magic !== 0x10b && magic !== 0x20b) return null;
  return optionalHeader + 68;
}

/** Read the current subsystem value, or null if the file is not a PE. */
export function readSubsystem(file: string): number | null {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(1024);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      const offset = findSubsystemOffset(head.subarray(0, read));
      if (offset === null) return null;
      return head.readUInt16LE(offset);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Set the subsystem in place. Returns a reason string describing the outcome. */
export function setSubsystem(file: string, subsystem: number): { ok: boolean; reason: string } {
  try {
    const fd = fs.openSync(file, 'r+');
    try {
      const head = Buffer.alloc(1024);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      const offset = findSubsystemOffset(head.subarray(0, read));
      if (offset === null) return { ok: false, reason: 'not a valid PE executable' };
      const current = head.readUInt16LE(offset);
      if (current === subsystem) {
        return { ok: true, reason: `subsystem already ${subsystem}` };
      }
      const patch = Buffer.alloc(2);
      patch.writeUInt16LE(subsystem, 0);
      fs.writeSync(fd, patch, 0, 2, offset);
      return { ok: true, reason: `subsystem ${current} → ${subsystem}` };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { ok: false, reason: `could not patch subsystem: ${(err as Error).message}` };
  }
}

/**
 * Make a packaged Windows exe console-free.
 *
 * Only the main program binary gets this treatment: `mediamtx.exe` and
 * `ffmpeg.exe` are spawned children whose output we capture, so they must stay
 * console applications.
 */
export function makeWindowed(file: string): { ok: boolean; reason: string } {
  return setSubsystem(file, SUBSYSTEM_WINDOWS_GUI);
}
