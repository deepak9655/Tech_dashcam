/**
 * Build the Windows installer: `npm run dist`.
 *
 * Three steps, all of which must be re-runnable on a clean checkout:
 *
 *   1. `packageApp`   — compile the gateway into FleetCam.exe (see package.ts).
 *   2. `buildInstaller` — run makensis over installer/fleetcam.nsi to wrap that
 *      exe, its sidecars and the icon into FleetCam-Setup-<version>.exe.
 *   3. report — print exactly which artifacts exist, with sizes, so CI (and a
 *      human) can tell a real build from a silently skipped one.
 *
 * makensis is expected on PATH: it is preinstalled on windows-latest, and on
 * Debian/Ubuntu it is `apt-get install nsis`. If it is missing, the exe is still
 * produced and the installer step is reported as skipped with the reason — a
 * usable artifact beats a red build caused by a missing optional tool.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { packageApp, type PackageResult } from './package';

function findMakensis(): string | null {
  const candidates = [
    process.env.MAKENSIS,
    'makensis',
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
    '/usr/bin/makensis',
    '/usr/local/bin/makensis',
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (candidate === 'makensis') {
      const res = spawnSync('makensis', ['-VERSION'], { encoding: 'utf8' });
      if (res.status === 0) return 'makensis';
      continue;
    }
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface InstallerResult {
  ok: boolean;
  reason: string;
  installer?: string;
  bytes?: number;
}

export function buildInstaller(stageDir: string, outFile: string, version: string): InstallerResult {
  const makensis = findMakensis();
  if (!makensis) {
    return {
      ok: false,
      reason: 'makensis (NSIS) not found — install NSIS or run on a Windows runner; FleetCam.exe was still built',
    };
  }
  const nsi = path.resolve(__dirname, '..', 'installer', 'fleetcam.nsi');
  if (!fs.existsSync(nsi)) return { ok: false, reason: `installer script missing at ${nsi}` };

  // makensis takes defines on the command line; paths are quoted because
  // Windows staging folders routinely contain spaces.
  const args = [
    // /V2 = warnings and errors only; a noisy compile hides the one real error.
    '/V2',
    `/DVERSION=${version}`,
    `/DSTAGE_DIR=${stageDir}`,
    `/DOUT_FILE=${outFile}`,
    // The script itself must be the final argument. Omitting it made makensis
    // print its usage banner and exit 1 -- with settings that were all valid.
    path.basename(nsi),
  ];
  const res = spawnSync(makensis, args, { encoding: 'utf8', cwd: path.dirname(nsi) });
  if (res.status !== 0) {
    // Log the command and the full output: the previous version only kept the
    // last line via the caller, which reduced a compile error to a fragment.
    const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    process.stdout.write(`  makensis ${args.join(' ')} (exit ${res.status})\n`);
    process.stdout.write(output.split('\n').slice(-40).map((l) => `  | ${l}`).join('\n') + '\n');
    return { ok: false, reason: `makensis failed (exit ${res.status})` };
  }
  if (!fs.existsSync(outFile)) return { ok: false, reason: 'makensis reported success but produced no file' };
  return { ok: true, reason: 'installer built', installer: outFile, bytes: fs.statSync(outFile).size };
}

/**
 * Assemble everything the installer needs into one staging folder.
 *
 * The staging folder is a straight mirror of what `packageApp` produced (minus
 * the intermediate bundle and NSIS artefacts). Keeping one source of truth is
 * deliberate: the previous version re-listed the files to copy here, drifted
 * from package.ts, and silently produced an installer that was missing assets
 * the packaged app loads at runtime.
 */
export function stageForInstaller(result: PackageResult, stageDir: string): string {
  const builtDir = path.dirname(result.exe);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const skip = new Set(['stage', 'fleetcam.bundle.js', '.work']);
  for (const entry of fs.readdirSync(builtDir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    // Never copy a previous installer into its own replacement.
    if (entry.isFile() && /^FleetCam-Setup-.*\.exe$/i.test(entry.name)) continue;
    const src = path.join(builtDir, entry.name);
    const dst = path.join(stageDir, entry.name);
    if (entry.isDirectory()) fs.cpSync(src, dst, { recursive: true });
    else fs.copyFileSync(src, dst);
  }
  return stageDir;
}

function main(): void {
  const version = process.env.FLEETCAM_VERSION ?? '1.0.0';
  const releaseDir = process.argv[2] ?? path.resolve(__dirname, '..', 'release');
  const stageDir = path.join(releaseDir, 'stage');
  fs.rmSync(stageDir, { recursive: true, force: true });

  const platform = process.env.FLEETCAM_TARGET_PLATFORM ?? process.platform;
  const arch = process.env.FLEETCAM_TARGET_ARCH ?? process.arch;

  process.stdout.write(`\n▸ building FleetCam for ${platform}/${arch} (v${version})\n`);
  const result = packageApp({ outDir: releaseDir, platform: platform as 'win32', arch: arch as 'x64', version });
  const mb = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;
  process.stdout.write(`  exe     ${path.basename(result.exe)} ${mb(result.exeBytes)}\n`);
  process.stdout.write(`  bundle  ${mb(result.bundleBytes)}\n`);
  process.stdout.write(`  icon    ${result.icon}\n`);

  stageForInstaller(result, stageDir);

  if (platform !== 'win32') {
    process.stdout.write(`  installer skipped: NSIS installer is Windows-only\n\n`);
    return;
  }

  process.stdout.write(`▸ building installer\n`);
  const outFile = path.join(releaseDir, `FleetCam-Setup-${version}.exe`);
  const installer = buildInstaller(stageDir, outFile, version);
  if (installer.ok) {
    process.stdout.write(`  installer ${path.basename(outFile)} ${mb(installer.bytes ?? 0)}\n\n`);
  } else {
    process.stdout.write(`  installer NOT built: ${installer.reason}\n\n`);
  }
}

if (require.main === module) main();
