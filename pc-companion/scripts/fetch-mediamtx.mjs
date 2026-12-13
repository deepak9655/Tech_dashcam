#!/usr/bin/env node
/**
 * Downloads the MediaMTX release for the current OS into ./bin.
 *
 *   node scripts/fetch-mediamtx.mjs            # auto-detect platform/arch
 *   node scripts/fetch-mediamtx.mjs --force    # re-download
 *   MEDIAMTX_VERSION=v1.11.3 node scripts/fetch-mediamtx.mjs
 *
 * Works on Windows (zip), Linux and macOS (tar.gz).  No external deps beyond
 * what ships with Node 20+ (fetch + zlib) plus `unzip`/`tar` for extraction.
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
const VERSION = process.env.MEDIAMTX_VERSION || 'v1.11.3';
const root = path.resolve(import.meta.dirname, '..');
const binDir = path.join(root, 'bin');

function target() {
  const platform = { win32: 'windows', linux: 'linux', darwin: 'darwin' }[os.platform()];
  const arch = { x64: 'amd64', arm64: 'arm64', ia32: '386' }[os.arch()];
  if (!platform || !arch) throw new Error(`unsupported platform ${os.platform()}/${os.arch()}`);
  const ext = platform === 'windows' ? 'zip' : 'tar.gz';
  const archive = `mediamtx_${VERSION}_${platform}_${arch}.${ext}`;
  return {
    platform,
    archive,
    url: `https://github.com/bluenviron/mediamtx/releases/download/${VERSION}/${archive}`,
    binary: platform === 'windows' ? 'mediamtx.exe' : 'mediamtx',
  };
}

async function main() {
  const force = process.argv.includes('--force');
  const t = target();
  await fs.mkdir(binDir, { recursive: true });
  const dest = path.join(binDir, t.binary);

  if (!force) {
    try {
      await fs.access(dest);
      console.log(`✓ MediaMTX already present: ${dest}`);
      return;
    } catch {
      /* not downloaded yet */
    }
  }

  console.log(`↓ Downloading ${t.archive} …`);
  const res = await fetch(t.url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${t.url}`);
  const tmp = path.join(binDir, t.archive);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));

  console.log(`… extracting`);
  if (t.archive.endsWith('.zip')) {
    // PowerShell ships on every Win10/11; tar ships on modern Win10 too, but
    // Expand-Archive is the most reliable for zip.
    if (os.platform() === 'win32') {
      await run('powershell', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${tmp}' -DestinationPath '${binDir}' -Force`,
      ]);
    } else {
      await run('unzip', ['-o', tmp, '-d', binDir]);
    }
  } else {
    await run('tar', ['-xzf', tmp, '-C', binDir]);
  }
  await fs.rm(tmp, { force: true });
  if (t.platform !== 'windows') await fs.chmod(dest, 0o755);

  const stat = await fs.stat(dest);
  console.log(`✓ MediaMTX ${VERSION} installed → ${dest} (${(stat.size / 1e6).toFixed(1)} MB)`);
  console.log('  The gateway starts it automatically; mediamtx.yml is generated in ./data.');
}

main().catch((err) => {
  console.error(`✗ ${err.message}`);
  console.error(`
Manual install:
  1. Download ${target().archive} from
     https://github.com/bluenviron/mediamtx/releases
  2. Extract ${target().binary} into ${binDir}
  3. Re-run "npm start"`);
  process.exit(1);
});
