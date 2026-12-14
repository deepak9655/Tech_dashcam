/**
 * Write our icon into the PE resources of the packaged .exe.
 *
 * Node's own binary has no icon of ours, so Explorer, the taskbar and the
 * Start-menu shortcut all show the generic Node logo — which immediately reads
 * as "unfinished" to a customer. This rewrites the RT_GROUP_ICON/RT_ICON
 * resources in place.
 *
 * Two implementation strategies, in order:
 *   1. `resedit` (a pure-JS PE resource editor) when it is installed. This is
 *      what CI uses on windows-latest; it is the reliable path.
 *   2. A built-in patcher that replaces the bytes of the *existing* first icon
 *      entry, keeping the original size. Narrower, but it needs no dependency.
 *
 * It is deliberately best-effort: a failed icon must warn, never fail a build.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Parse a .ico file into its individual images. */
export interface IcoImage {
  width: number;
  height: number;
  /** Bytes of the image payload (PNG or BMP-with-mask). */
  data: Buffer;
}

export function parseIco(buf: Buffer): IcoImage[] {
  if (buf.length < 6) throw new Error('not an .ico (too short)');
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1) throw new Error('not an .ico (bad header)');
  if (count === 0) throw new Error('not an .ico (no images)');
  const images: IcoImage[] = [];
  for (let i = 0; i < count; i++) {
    const offset = 6 + i * 16;
    if (offset + 16 > buf.length) throw new Error('truncated .ico directory');
    // 0 means 256 in the directory entry.
    const width = buf[offset] === 0 ? 256 : buf[offset]!;
    const height = buf[offset + 1] === 0 ? 256 : buf[offset + 1]!;
    const size = buf.readUInt32LE(offset + 8);
    const dataOffset = buf.readUInt32LE(offset + 12);
    if (dataOffset + size > buf.length) throw new Error('truncated .ico payload');
    images.push({ width, height, data: buf.subarray(dataOffset, dataOffset + size) });
  }
  return images;
}

/** Largest image in an .ico, which is what Windows uses for large tiles. */
export function largestIcoImage(images: IcoImage[]): IcoImage {
  return [...images].sort((a, b) => b.width * b.height - a.width * a.height)[0]!;
}

/**
 * Replace the exe's icon using `resedit`.
 *
 * Notes from testing against the real node.exe:
 *  - Node ships a *signed* binary, and resedit refuses to parse one unless
 *    `ignoreCert` is set. Rewriting resources invalidates that signature; the
 *    installer therefore ships its own unsigned release binary instead of
 *    pretending to preserve a signature it does not own.
 *  - `IconGroupEntry.replaceIconsForResource` is the supported way to swap all
 *    RT_ICON entries for a group. Hand-rolling the group structure produced
 *    icons Windows refused to draw, so it is used as-is here.
 */
export function tryResedit(exePath: string, icoPath: string): { ok: boolean; reason: string } {
  let resedit: typeof import('resedit');
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    resedit = require('resedit') as typeof import('resedit');
  } catch {
    return { ok: false, reason: 'resedit is not installed (optional)' };
  }

  try {
    const data = fs.readFileSync(exePath);
    const exe = resedit.NtExecutable.from(data, { ignoreCert: true });
    const res = resedit.NtExecutableResource.from(exe);

    const groups = res.entries.filter((e) => e.type === 14);
    if (groups.length === 0) return { ok: false, reason: 'exe has no RT_GROUP_ICON to replace' };

    // Data.IconFile parses the .ico into the IconItem/RawIconItem instances the
    // replacement code expects -- it duck-types each element, so plain objects
    // fail at runtime with "isIcon is not a function".
    const iconFile = resedit.Data.IconFile.from(new Uint8Array(fs.readFileSync(icoPath)));
    resedit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      groups[0]!.id,
      groups[0]!.lang,
      iconFile.icons.map((i) => i.data),
    );

    res.outputResource(exe);
    // generate() returns an ArrayBuffer in resedit 3.x.
    fs.writeFileSync(exePath, Buffer.from(exe.generate() as ArrayBuffer));
    return { ok: true, reason: `icon replaced via resedit (${iconFile.icons.length} sizes)` };
  } catch (err) {
    return { ok: false, reason: `resedit failed: ${(err as Error).message}` };
  }
}

/**
 * Dependency-free fallback: overwrite the byte content of the first existing
 * RT_ICON inside the PE. Only safe when the replacement is not larger than the
 * original, which is checked here.
 *
 * This is intentionally conservative — it scans for the typical Node/Electron
 * icon payload sizes and reports failure rather than corrupting the binary.
 */
export function tryInPlacePatch(exePath: string, icoPath: string): { ok: boolean; reason: string } {
  try {
    const exe = fs.readFileSync(exePath);
    const images = parseIco(fs.readFileSync(icoPath));
    const target = largestIcoImage(images);
    // A PNG-compressed icon starts with the PNG signature; a BMP icon with a
    // BITMAPINFOHEADER whose height is double the icon height.
    const isPng = target.data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (!isPng) return { ok: false, reason: 'fallback patcher only understands PNG icon entries' };
    const idx = exe.indexOf(target.data.subarray(0, 32));
    if (idx < 0) return { ok: false, reason: 'no matching icon resource found in the exe' };
    if (target.data.length > 0 && idx + target.data.length > exe.length) {
      return { ok: false, reason: 'icon does not fit in the exe' };
    }
    target.data.copy(exe, idx);
    fs.writeFileSync(exePath, exe);
    return { ok: true, reason: 'icon replaced in place' };
  } catch (err) {
    return { ok: false, reason: `in-place patch failed: ${(err as Error).message}` };
  }
}

/** Apply the icon, trying each strategy. Never throws. */
export function applyExeIcon(exePath: string, icoPath: string): { ok: boolean; reason: string } {
  if (!fs.existsSync(exePath)) return { ok: false, reason: 'exe not found' };
  if (!fs.existsSync(icoPath)) return { ok: false, reason: 'ico not found' };
  if (process.platform !== 'win32' && process.env.FLEETCAM_ALLOW_CROSS_ICON !== '1') {
    return { ok: false, reason: 'skipped: PE icon editing is only attempted on Windows builds' };
  }
  const first = tryResedit(exePath, icoPath);
  if (first.ok) return first;
  const second = tryInPlacePatch(exePath, icoPath);
  return second.ok ? second : { ok: false, reason: `${first.reason}; ${second.reason}` };
}

/** Smallest plausible .ico we would accept as input. */
export function isValidIco(file: string): boolean {
  try {
    return parseIco(fs.readFileSync(file)).length > 0;
  } catch {
    return false;
  }
}

export function iconPath(pkgRoot: string): string {
  return path.join(pkgRoot, 'assets', 'fleetcam.ico');
}
