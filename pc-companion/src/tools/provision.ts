/**
 * One-command provisioning of the external binaries the gateway depends on.
 *
 *   npm run provision                       # download for this machine
 *   npm run provision -- --offline <dir>    # copy from a vendor bundle
 *   npm run provision -- --check            # report status, change nothing
 *   npm run provision -- --bundle           # build a vendor bundle for others
 *
 * Design constraints, learned from deploying this to machines we do not control:
 *
 *  - Campus and corporate networks frequently block GitHub *release assets*
 *    (they redirect to objects.githubusercontent.com) while leaving github.com
 *    itself reachable. So we try a list of sources and say clearly what failed.
 *  - The same networks often block downloads entirely. A technician can therefore
 *    carry one `vendor/` folder on a USB stick and provision offline.
 *  - Provisioning must never panic halfway and leave a broken install: each
 *    artifact is staged to a temp file and only moved into place when complete.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { artifactsFor, detectTarget, fallbackUrls, DIST_MIRROR, type Artifact } from '../deploy/artifacts';

const run = promisify(execFile);
const root = path.resolve(__dirname, '..', '..');
const target = detectTarget();
const binDir = path.join(root, target.binDir);
const vendorDir = path.join(root, 'vendor');

export interface StepResult {
  name: string;
  ok: boolean;
  /** where the binary ended up */
  path?: string;
  via?: string;
  detail?: string;
}

const log = (msg: string) => console.log(msg);

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Try one URL; resolves to the bytes or throws with a readable reason. */
async function fetchTo(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  if (!res.body) throw new Error(`empty response from ${new URL(url).host}`);
  const tmp = `${dest}.part`;
  await fsp.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
  await fsp.rename(tmp, dest);
}

/** Extract the wanted member from an archive into `bin`. */
async function extract(file: string, a: Artifact, outName: string): Promise<string> {
  const dest = path.join(binDir, outName);
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'fleetcam-provision-'));
  try {
    if (a.extract === 'none') {
      await fsp.copyFile(file, dest);
    } else {
      // `tar` handles both .tar.gz and .tar.xz; `unzip` handles .zip. Both ship
      // with Windows 10+, macOS and every mainstream Linux.
      if (a.extract === 'zip') {
        await run('unzip', ['-o', '-q', file, '-d', scratch]);
      } else {
        await run('tar', ['-xf', file, '-C', scratch]);
      }
      const wanted = path.join(scratch, a.member ?? '');
      if (!(await exists(wanted))) {
        throw new Error(`archive did not contain ${a.member ?? '(root)'}`);
      }
      await fsp.copyFile(wanted, dest);
    }
    if (target.platform !== 'windows') await fsp.chmod(dest, 0o755);
    return dest;
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(file, { force: true }).catch(() => undefined);
  }
}

/** Copy a binary out of a vendor bundle if the bundle has it. */
async function fromVendor(a: Artifact, outName: string): Promise<string | null> {
  const dirs = [vendorDir, process.env.FLEETCAM_VENDOR_DIR].filter((d): d is string => !!d);
  for (const dir of dirs) {
    const candidate = path.join(dir, a.file);
    if (await exists(candidate)) {
      log(`  using bundled ${a.file}`);
      return extract(candidate, a, outName);
    }
  }
  return null;
}

async function provisionOne(
  name: string,
  a: Artifact,
  outName: string,
): Promise<StepResult> {
  const dest = path.join(binDir, outName);
  log(`\n${name}`);

  // A vendor bundle wins over the network: it is the offline story.
  const bundled = await fromVendor(a, outName);
  if (bundled) return { name, ok: true, path: bundled, via: 'vendor bundle' };

  const staging = path.join(os.tmpdir(), `fleetcam-${a.file}`);
  const sources = [a.url, ...fallbackUrls(a)];
  const failures: string[] = [];
  for (const url of sources) {
    try {
      log(`  downloading ${url}`);
      await fetchTo(url, staging);
      const out = await extract(staging, a, outName);
      return { name, ok: true, path: out, via: new URL(url).host };
    } catch (err) {
      failures.push(`  ${new URL(url).host}: ${(err as Error).message}`);
      log(`  failed — ${(err as Error).message}`);
    }
  }

  const hint = [
    `Could not download ${a.file}.`,
    ...failures,
    '',
    'This usually means the network blocks GitHub release assets or the internet',
    'entirely. Options, in order of least effort:',
    `  1. Put ${a.file} in ${path.relative(root, vendorDir)}/ and re-run (works offline).`,
    '  2. Set FLEETCAM_DIST_MIRROR to an internal HTTP mirror holding that file.',
    '  3. Download it on another machine and copy it into vendor/.',
  ].join('\n');
  return { name, ok: false, detail: hint, path: dest };
}

async function provision(offlineFirst: boolean): Promise<number> {
  const { mediamtx, ffmpeg } = artifactsFor(target);
  log(`FleetCam provisioning — ${target.platform}/${target.arch}`);
  log(`bin: ${path.relative(root, binDir)}${DIST_MIRROR ? `  mirror: ${DIST_MIRROR}` : ''}`);
  if (offlineFirst) log('offline-first: a populated vendor/ folder will be used before any download');

  await fsp.mkdir(binDir, { recursive: true });

  const results: StepResult[] = [];
  results.push(await provisionOne('MediaMTX', mediamtx, `mediamtx${target.exeSuffix}`));
  // Always attempt both: a missing ffmpeg has a different remedy than a blocked
  // host, and the summary below explains each independently.
  results.push(await provisionOne('ffmpeg', ffmpeg, `ffmpeg${target.exeSuffix}`));

  log('\n────────────────────────────────────────');
  for (const r of results) {
    if (r.ok) log(`  ✓ ${r.name} → ${path.relative(root, r.path!)}  (${r.via})`);
    else log(`  ✗ ${r.name}\n${r.detail}`);
  }
  const allOk = results.every((r) => r.ok);
  log(allOk ? '\nProvisioning complete.\n' : '\nProvisioning incomplete — see notes above.\n');
  return allOk ? 0 : 1;
}

async function check(): Promise<number> {
  const want = [
    path.join(binDir, `mediamtx${target.exeSuffix}`),
    path.join(binDir, `ffmpeg${target.exeSuffix}`),
  ];
  let missing = 0;
  for (const p of want) {
    const ok = await exists(p);
    if (!ok) missing++;
    log(`${ok ? '✓' : '✗'} ${path.relative(root, p)}`);
  }
  log(missing === 0 ? '\nEverything needed is present.' : `\n${missing} binary/binaries missing — run: npm run provision`);
  return missing === 0 ? 0 : 1;
}

/** Build a vendor/ folder so another machine can provision with no internet. */
async function bundle(): Promise<number> {
  const { mediamtx, ffmpeg } = artifactsFor(target);
  await fsp.mkdir(vendorDir, { recursive: true });
  for (const a of [mediamtx, ffmpeg]) {
    const dest = path.join(vendorDir, a.file);
    if (await exists(dest)) {
      log(`✓ ${a.file} already bundled`);
      continue;
    }
    log(`↓ ${a.file}`);
    await fetchTo(a.url, dest);
  }
  log(`\nBundle ready in ${path.relative(root, vendorDir)}/ — copy that folder next to the app on any machine, then run: npm run provision`);
  return 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--check')) process.exit(await check());
  if (argv.includes('--bundle')) process.exit(await bundle());
  process.exit(await provision(argv.includes('--offline')));
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
