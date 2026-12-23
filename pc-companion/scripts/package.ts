/**
 * Packaging: turn the gateway into a self-contained FleetCam.exe.
 *
 * ## Why this shape
 *
 * The requirement is "an installable .exe, nobody opens a command prompt".
 * That rules out anything that needs Node, npm, or a `dist/` folder on the
 * target machine, so the gateway is compiled into a Node **Single Executable
 * Application**: esbuild bundles the app to one .js, Node's own `--sea` tool
 * bakes that into a copy of the node binary, and postject writes the blob into
 * the executable. Result: one ~75 MB .exe with no runtime prerequisites.
 *
 * The alternative — Electron — would be ~150 MB, a second GUI process, and a
 * Chromium upgrade treadmill for a dashboard that is plain HTML. WebView2 is
 * already installed on Windows 10/11, so the window stays cheap.
 *
 * ## Building for Windows from Linux
 *
 * CI runs this on `windows-latest`, but it is also possible (and tested) to
 * cross-build from Linux: `node-win-x64` ships the official Windows binary via
 * npm, and postject edits it as a plain PE file. That matters because it keeps
 * the release reproducible from one workflow on one runner.
 *
 * ## Why the icon patch exists
 *
 * Windows Explorer and the taskbar take the icon from the PE resources of the
 * .exe. Node's binary has none of ours, so `applyExeIcon` rewrites the icon
 * group. It is best-effort by design: a missing or malformed .ico must never
 * fail the build, because the installer still works with the default icon.
 */
import { spawnSync } from 'node:child_process';
import { applyExeIcon, iconPath } from './exeicon';
import { makeWindowed, readSubsystem } from './pe';
import fs from 'node:fs';
import path from 'node:path';


/**
 * Package root, found by walking up for package.json rather than assuming
 * `../`: this file is run directly by tsx from scripts/, and also compiled into
 * dist/scripts/ by the build, and both must resolve to the same place.
 */
function findPkgRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not locate package.json above ${start}`);
}
const here = __dirname;
const pkgRoot = findPkgRoot(here);

export interface PackageOptions {
  /** node platform to build the exe for; defaults to the host. */
  platform?: 'win32' | 'linux' | 'darwin';
  arch?: 'x64' | 'arm64';
  /** Output directory. */
  outDir: string;
  /** Version stamped into the file names and the build info. */
  version?: string;
  /** Suppress esbuild's own logging in tests. */
  quiet?: boolean;
}

export interface PackageResult {
  exe: string;
  bundle: string;
  bundleBytes: number;
  exeBytes: number;
  platform: string;
  arch: string;
  /** Everything the installer must ship next to the exe. */
  sidecars: string[];
  /** Outcome of the icon patch, surfaced in the build log. */
  icon: string;
  /** Outcome of the console→GUI subsystem patch. */
  windowed: string;
}

/** Name of the built executable for a target. */
export function exeName(platform: string): string {
  return platform === 'win32' ? 'FleetCam.exe' : 'FleetCam';
}

/** npm package that carries the official Node binary for a target. */
export function nodeRuntimePackage(platform: string, arch: string): string {
  if (platform === 'win32') return `node-win-${arch}`;
  if (platform === 'darwin') return `node-darwin-${arch}`;
  return `node-linux-${arch}`;
}

/** Where the Node binary inside that package lives. */
export function runtimeBinaryPath(platform: string): string {
  return platform === 'win32' ? 'bin/node.exe' : 'bin/node';
}

/**
 * A short, stable description of the build target — used in artifact names so
 * two CI jobs never collide.
 */
export function artifactLabel(platform: string, arch: string): string {
  return `${platform}-${arch}`;
}

function run(cmd: string, args: string[], cwd = pkgRoot): void {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${res.status}):\n${res.stderr || res.stdout}`);
  }
}

function runAllowFail(cmd: string, args: string[], cwd = pkgRoot): { ok: boolean; out: string } {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  return { ok: res.status === 0, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

/**
 * esbuild the TypeScript entry point into one CommonJS file.
 *
 * Uses the esbuild JS API rather than its CLI: the CLI is a native binary whose
 * exec bit npm does not always preserve, and shelling out to it broke the build
 * on Linux. The API is a plain function call and behaves the same everywhere.
 */
export function bundleEntry(outDir: string, quiet = false): string {
  fs.mkdirSync(outDir, { recursive: true });
  const bundle = path.join(outDir, 'fleetcam.bundle.js');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const esbuild = require('esbuild') as typeof import('esbuild');
  esbuild.buildSync({
    entryPoints: [path.join(pkgRoot, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: bundle,
    logLevel: quiet ? 'error' : 'warning',
    // The desktop window is an optional dependency resolved at runtime by path
    // probing, so it must not be pulled into the bundle.
    external: ['webview'],
    // Optional native accelerators for `ws`; SEA cannot load .node from a blob.
    ...({ external: ['webview', 'bufferutil', 'utf-8-validate'] } as object),
  });
  return bundle;
}

/**
 * Fetch the Node binary for the target platform via npm and copy it out.
 *
 * Using npm rather than nodejs.org keeps the build working on runners where
 * only the npm registry is reachable — which is the common case in CI and in
 * the campus networks this app is deployed into.
 */
export function fetchNodeBinary(platform: string, arch: string, workDir: string): string {
  fs.mkdirSync(workDir, { recursive: true });
  if (platform === process.platform && arch === process.arch) {
    // Fast path: the running interpreter is already the right target.
    return process.execPath;
  }
  const pkg = nodeRuntimePackage(platform, arch);
  const res = runAllowFail('npm', ['pack', pkg, '--silent'], workDir);
  if (!res.ok) throw new Error(`could not download ${pkg}: ${res.out.trim()}`);
  const tgz = fs
    .readdirSync(workDir)
    .filter((f) => f.startsWith(pkg.replace(/^node-/, 'node-')) && f.endsWith('.tgz'));
  if (tgz.length === 0) throw new Error(`npm pack ${pkg} produced no tarball`);
  const tarball = path.join(workDir, tgz[0]!);
  run('tar', ['xzf', tarball, '-C', workDir]);
  const binary = path.join(workDir, 'package', runtimeBinaryPath(platform));
  if (!fs.existsSync(binary)) throw new Error(`${pkg} did not contain ${runtimeBinaryPath(platform)}`);
  return binary;
}

/** Copy the dashboard + sidecars next to the exe so the exe is relocatable. */
export function copySidecars(outDir: string, platform: string = process.platform): string[] {
  const sidecars: string[] = [];
  const publicSrc = path.join(pkgRoot, 'public');
  const publicDst = path.join(outDir, 'public');
  fs.rmSync(publicDst, { recursive: true, force: true });
  fs.cpSync(publicSrc, publicDst, { recursive: true });
  sidecars.push('public/index.html');

  // Runtime assets that live outside public/: the tray script is spawned by
  // path, the provisioning helper is invoked by the tray, and the icon is used
  // for the tray and the shortcuts.
  const assetsDst = path.join(outDir, 'assets');
  fs.mkdirSync(assetsDst, { recursive: true });
  const icoSrc = path.join(pkgRoot, 'assets', 'fleetcam.ico');
  if (fs.existsSync(icoSrc)) {
    fs.copyFileSync(icoSrc, path.join(assetsDst, 'fleetcam.ico'));
    sidecars.push('assets/fleetcam.ico');
  }
  const traySrc = path.join(pkgRoot, 'src', 'desktop', 'tray.ps1');
  if (fs.existsSync(traySrc)) {
    // `__dirname` inside the SEA bundle resolves to the folder holding the exe
    // (verified by inspecting the bundle), and shell.ts looks for tray.ps1 next
    // to itself — so it belongs beside FleetCam.exe, not in a dist/ subfolder.
    fs.copyFileSync(traySrc, path.join(outDir, 'tray.ps1'));
    sidecars.push('tray.ps1');
  }
  const provSrc = path.join(pkgRoot, 'installer', 'provision-engine.ps1');
  if (fs.existsSync(provSrc)) {
    fs.copyFileSync(provSrc, path.join(outDir, 'provision-engine.ps1'));
    sidecars.push('provision-engine.ps1');
  }

  // ---- Desktop shell binaries (the native window) ----
  //
  // This is the piece that was missing from the first installer, and why a
  // shortcut opened nothing: the app looked for node_modules/webview/bin/<target>
  // relative to FleetCam.exe, found nothing (node_modules is never shipped), and
  // fell back to printing a URL — leaving the user to type localhost by hand.
  //
  // On Windows the entry point MUST be launcher.exe, not webview.exe: WebView2
  // runs in an app container that is denied loopback access by default, and
  // launcher.exe applies the loopback exemption (CheckNetIsolation
  // LoopbackExempt) before starting the real binary. Shipping webview.exe alone
  // produces a window that loads forever with a blank page.
  const webviewSrc = path.join(pkgRoot, 'node_modules', 'webview', 'bin');
  if (fs.existsSync(webviewSrc)) {
    const target = platform === 'win32' ? 'windows-amd64' : platform === 'darwin' ? 'darwin-amd64' : 'linux-amd64';
    const from = path.join(webviewSrc, target);
    if (fs.existsSync(from)) {
      const to = path.join(outDir, 'node_modules', 'webview', 'bin', target);
      fs.mkdirSync(to, { recursive: true });
      for (const file of fs.readdirSync(from)) {
        const src = path.join(from, file);
        if (!fs.statSync(src).isFile()) continue;
        fs.copyFileSync(src, path.join(to, file));
        // npm does not preserve the exec bit on the shipped binary.
        if (platform !== 'win32' && (file === 'webview' || file === 'launcher')) fs.chmodSync(path.join(to, file), 0o755);
        sidecars.push(`node_modules/webview/bin/${target}/${file}`);
      }
    } else {
      console.warn(`  warning: no webview binary for ${target}; the app will fall back to opening a browser`);
    }
  } else {
    console.warn('  warning: the optional "webview" package is not installed; the app will fall back to opening a browser');
  }

  // Docs a technician may need offline.
  for (const doc of ['README.md', 'DEPLOY.md', 'INSTALL.md']) {
    const src = path.join(pkgRoot, doc);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(outDir, doc));
      sidecars.push(doc);
    }
  }

  // Packaged operators configure persistent settings under %PROGRAMDATA%.
  const envExample = path.join(pkgRoot, '.env.example');
  if (fs.existsSync(envExample)) {
    fs.copyFileSync(envExample, path.join(outDir, 'gateway.env.example'));
    sidecars.push('gateway.env.example');
  }

  // Deployment and vendor command reference documents used during 4G setup.
  const docsSrc = path.join(pkgRoot, 'docs');
  if (fs.existsSync(docsSrc)) {
    const docsDst = path.join(outDir, 'docs');
    fs.cpSync(docsSrc, docsDst, { recursive: true });
    sidecars.push('docs/4g-onsite-server.md', 'docs/vendor/EH15-sms-command-catalog.csv');
  }

  // Bundled engine binaries, if provisioning already fetched them.
  const binSrc = path.join(pkgRoot, 'bin');
  const binDst = path.join(outDir, 'bin');
  fs.mkdirSync(binDst, { recursive: true });
  if (fs.existsSync(binSrc)) {
    for (const file of fs.readdirSync(binSrc)) {
      if (file === 'README.txt') continue;
      const src = path.join(binSrc, file);
      if (!fs.statSync(src).isFile()) continue;
      fs.copyFileSync(src, path.join(binDst, file));
      sidecars.push(`bin/${file}`);
    }
  }
  return sidecars;
}

/** Build the .exe (or the plain binary on other platforms). */
export function packageApp(opts: PackageOptions): PackageResult {
  const platform = opts.platform ?? (process.platform as PackageOptions['platform']);
  const arch = opts.arch ?? (process.arch as PackageOptions['arch']);
  const version = opts.version ?? '1.0.0';
  const outDir = path.resolve(opts.outDir);
  const workDir = path.join(outDir, '.work');
  fs.mkdirSync(outDir, { recursive: true });

  const bundle = bundleEntry(outDir, opts.quiet);
  const sidecars = copySidecars(outDir, platform!);

  const nodeBinary = fetchNodeBinary(platform!, arch!, workDir);
  const exe = path.join(outDir, exeName(platform!));
  fs.copyFileSync(nodeBinary, exe);
  if (platform !== 'win32') fs.chmodSync(exe, 0o755);

  // SEA preparation: describe the blob, then inject it.
  const seaConfig = path.join(workDir, 'sea.json');
  fs.writeFileSync(
    seaConfig,
    JSON.stringify(
      {
        main: bundle,
        output: path.join(workDir, 'fleetcam.blob'),
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
      },
      null,
      2,
    ),
  );
  run(process.execPath, ['--experimental-sea-config', seaConfig], pkgRoot);

  const postject = path.join(pkgRoot, 'node_modules', 'postject', 'dist', 'cli.js');
  if (!fs.existsSync(postject)) {
    throw new Error('postject is missing — run `npm install` before packaging');
  }
  const fuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
  const args = [postject, exe, 'NODE_SEA_BLOB', path.join(workDir, 'fleetcam.blob'), '--sentinel-fuse', fuse];
  if (platform === 'darwin') args.push('--macho-segment-name', 'NODE_SEA');
  run(process.execPath, args, pkgRoot);

  // Icon: Explorer/taskbar take it from PE resources, and without this the app
  // looks like the plain Node binary. Best-effort by design.
  const iconResult = platform === 'win32' || process.env.FLEETCAM_ALLOW_CROSS_ICON === '1'
    ? applyExeIcon(exe, iconPath(pkgRoot))
    : { ok: false, reason: `not a Windows target (${platform})` };

  // Console → GUI: without this, double-clicking the installed app opens the
  // black console window the whole exercise is meant to remove.
  const windowedResult = platform === 'win32'
    ? makeWindowed(exe)
    : { ok: false, reason: 'only Windows uses the PE GUI subsystem' };

  const buildInfo = {
    name: 'FleetCam Companion',
    version,
    platform,
    arch,
    builtAt: new Date().toISOString(),
    node: process.version,
    icon: iconResult.reason,
    subsystem: platform === 'win32' ? readSubsystem(exe) : null,
    windowed: windowedResult.reason,
  };
  fs.writeFileSync(path.join(outDir, 'build-info.json'), JSON.stringify(buildInfo, null, 2));

  // Keep the staging folder free of the intermediate blob; the installer
  // copies everything except .work.
  fs.rmSync(workDir, { recursive: true, force: true });

  return {
    exe,
    bundle,
    bundleBytes: fs.statSync(bundle).size,
    exeBytes: fs.statSync(exe).size,
    platform: platform!,
    arch: arch!,
    sidecars,
    icon: iconResult.reason,
    windowed: windowedResult.reason,
  };
}

if (require.main === module) {
  const outDir = process.argv[2] ?? path.join(pkgRoot, 'release');
  const platform = (process.env.FLEETCAM_TARGET_PLATFORM as PackageOptions['platform']) ?? undefined;
  const arch = (process.env.FLEETCAM_TARGET_ARCH as PackageOptions['arch']) ?? undefined;
  const result = packageApp({ outDir, platform, arch, version: process.env.FLEETCAM_VERSION });
  const mb = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;
  process.stdout.write(
    `\npackaged ${path.basename(result.exe)} (${mb(result.exeBytes)}) ` +
      `for ${result.platform}/${result.arch}\n  ${result.exe}\n` +
      `  sidecars: ${result.sidecars.join(', ') || 'none'}\n` +
      `  icon: ${result.icon}\n` +
      `  window: ${result.windowed}\n\n`,
  );
}
