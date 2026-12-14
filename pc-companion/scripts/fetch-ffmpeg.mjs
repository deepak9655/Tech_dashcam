#!/usr/bin/env node
/**
 * Downloads a static ffmpeg build into ./bin.
 *
 *   node scripts/fetch-ffmpeg.mjs
 *
 * Windows: BtbN/FFmpeg-Builds (win64-gpl).  Linux/macOS: prefers a system
 * ffmpeg if one is already on PATH (MediaMTX + distros ship it), otherwise
 * pulls the same BtbN build for linux64.
 */
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const binDir = path.join(root, 'bin');
const BUILD = process.env.FFMPEG_BUILD || 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip';

async function haveSystemFfmpeg() {
  try {
    const { stdout } = await run('ffmpeg', ['-version']);
    const version = stdout.split('\n')[0];
    return version ?? 'ffmpeg';
  } catch {
    return null;
  }
}

async function main() {
  const force = process.argv.includes('--force');
  await fs.mkdir(binDir, { recursive: true });

  const sys = await haveSystemFfmpeg();
  if (sys && os.platform() !== 'win32' && !force) {
    console.log(`✓ Using system ffmpeg — ${sys}`);
    return;
  }

  const binary = os.platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const dest = path.join(binDir, binary);
  if (!force) {
    try {
      await fs.access(dest);
      console.log(`✓ ffmpeg already present: ${dest}`);
      return;
    } catch {
      /* download */
    }
  }

  const url = os.platform() === 'linux'
    ? 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz'
    : BUILD;
  const archive = path.join(binDir, path.basename(url));

  console.log(`↓ Downloading ${path.basename(url)} (~40 MB) …`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));

  console.log('… extracting');
  const tmp = path.join(binDir, '.ffmpeg-extract');
  await fs.mkdir(tmp, { recursive: true });
  if (archive.endsWith('.zip')) {
    if (os.platform() === 'win32') {
      await run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${tmp}' -Force`]);
    } else {
      await run('unzip', ['-o', archive, '-d', tmp]);
    }
    // copy bin/ffmpeg.exe up one level
    const found = await findFile(tmp, 'ffmpeg.exe');
    if (!found) throw new Error('ffmpeg.exe not found in archive');
    await fs.copyFile(found, dest);
  } else {
    await run('tar', ['-xJf', archive, '-C', tmp]);
    const found = await findFile(tmp, 'ffmpeg');
    if (!found) throw new Error('ffmpeg not found in archive');
    await fs.copyFile(found, dest);
    await fs.chmod(dest, 0o755);
  }
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.rm(archive, { force: true });
  console.log(`✓ ffmpeg installed → ${dest}`);
}

async function findFile(dir, name) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const nested = await findFile(full, name);
      if (nested) return nested;
    } else if (e.name === name) {
      return full;
    }
  }
  return null;
}

main().catch((err) => {
  console.error(`✗ ${err.message}`);
  console.error(`
Manual install:
  • Windows: extract ffmpeg.exe from https://github.com/BtbN/FFmpeg-Builds/releases
    into ${binDir}
  • macOS:   brew install ffmpeg
  • Debian:  sudo apt install ffmpeg`);
  process.exit(1);
});
