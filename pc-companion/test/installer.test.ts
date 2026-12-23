/**
 * Installer/desktop-packaging tests.
 *
 * These cover the parts of the .exe pipeline that can be checked without
 * Windows: PE header editing, icon parsing, installer script integrity, and the
 * path logic that decides where a packaged install reads and writes. The actual
 * NSIS compile is exercised by CI on windows-latest (`npm run dist`), because
 * makensis is a Windows/Debian tool that is not present everywhere.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findSubsystemOffset, readSubsystem, setSubsystem } from '../scripts/pe';
import { largestIcoImage, parseIco, isValidIco } from '../scripts/exeicon';
import { exeName, nodeRuntimePackage, runtimeBinaryPath, artifactLabel } from '../scripts/package';

const pkgRoot = path.resolve(__dirname, '..');

/** Build a minimal but structurally valid PE32+ header for testing. */
function fakePe(subsystem = 3): Buffer {
  const buf = Buffer.alloc(1024);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
  buf.write('PE\u0000\u0000', 0x80, 'latin1');
  const opt = 0x80 + 24;
  buf.writeUInt16LE(0x20b, opt); // PE32+
  buf.writeUInt16LE(subsystem, opt + 68);
  return buf;
}

test('PE: subsystem offset is found in a PE32+ header', () => {
  const buf = fakePe(3);
  const offset = findSubsystemOffset(buf);
  assert.equal(offset, 0x80 + 24 + 68);
  assert.equal(buf.readUInt16LE(offset!), 3);
});

test('PE: non-PE files are rejected rather than corrupted', () => {
  assert.equal(findSubsystemOffset(Buffer.from('not an exe at all')), null);
  assert.equal(findSubsystemOffset(Buffer.alloc(0)), null);
  // A file with "MZ" but a bogus e_lfanew must not be patched.
  const bogus = Buffer.alloc(64);
  bogus.write('MZ', 0, 'latin1');
  bogus.writeUInt32LE(0xffff, 0x3c);
  assert.equal(findSubsystemOffset(bogus), null);
});

test('PE: console subsystem is flipped to GUI in place, byte for byte', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-'));
  const file = path.join(dir, 'app.exe');
  const buf = fakePe(3);
  fs.writeFileSync(file, buf);
  const before = fs.readFileSync(file);

  assert.equal(readSubsystem(file), 3);
  const result = setSubsystem(file, 2);
  assert.equal(result.ok, true, result.reason);
  assert.equal(readSubsystem(file), 2);

  const after = fs.readFileSync(file);
  assert.equal(after.length, before.length, 'patching must not change the file size');
  // Exactly one 16-bit word changed.
  let diffs = 0;
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) diffs++;
  assert.equal(diffs, 1, 'only the subsystem byte may differ');
});

test('PE: setting the same subsystem twice is a no-op, not an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe2-'));
  const file = path.join(dir, 'app.exe');
  fs.writeFileSync(file, fakePe(2));
  const first = setSubsystem(file, 2);
  assert.equal(first.ok, true);
  assert.match(first.reason, /already/);
});

test('PE: a missing file reports failure instead of throwing', () => {
  const result = setSubsystem(path.join(os.tmpdir(), 'definitely-not-here.exe'), 2);
  assert.equal(result.ok, false);
  assert.match(result.reason, /could not patch/);
});

test('icon: the shipped .ico is valid and carries every Windows size', () => {
  const ico = path.join(pkgRoot, 'assets', 'fleetcam.ico');
  assert.ok(isValidIco(ico), 'assets/fleetcam.ico must parse');
  const images = parseIco(fs.readFileSync(ico));
  const sizes = images.map((i) => i.width).sort((a, b) => a - b);
  for (const required of [16, 32, 48, 256]) {
    assert.ok(sizes.includes(required), `icon set is missing ${required}px`);
  }
});

test('icon: largest image is picked for high-DPI tiles', () => {
  const images = parseIco(fs.readFileSync(path.join(pkgRoot, 'assets', 'fleetcam.ico')));
  const largest = largestIcoImage(images);
  assert.equal(largest.width, 256);
  assert.ok(largest.data.length > 0);
});

test('icon: malformed files are rejected', () => {
  assert.throws(() => parseIco(Buffer.from('nope')), /too short|not an \.ico/);
  // Correct magic but zero images: nothing usable to inject.
  const empty = Buffer.alloc(6);
  empty.writeUInt16LE(1, 2);
  empty.writeUInt16LE(0, 4);
  assert.throws(() => parseIco(empty), /no images/);
  // A directory entry claiming more bytes than the file holds must not be
  // followed blindly into the buffer.
  const truncated = Buffer.alloc(22);
  truncated.writeUInt16LE(1, 2);
  truncated.writeUInt16LE(1, 4);
  truncated.writeUInt32LE(9999, 6 + 8);
  assert.throws(() => parseIco(truncated), /truncated/);
});

test('packaging: artifact names and npm runtime packages per platform', () => {
  assert.equal(exeName('win32'), 'FleetCam.exe');
  assert.equal(exeName('linux'), 'FleetCam');
  assert.equal(runtimeBinaryPath('win32'), 'bin/node.exe');
  assert.equal(nodeRuntimePackage('win32', 'x64'), 'node-win-x64');
  assert.equal(nodeRuntimePackage('linux', 'arm64'), 'node-linux-arm64');
  // Labels must never collide between CI jobs.
  assert.notEqual(artifactLabel('win32', 'x64'), artifactLabel('win32', 'arm64'));
});

test('installer: NSIS script exists and wires the user-facing essentials', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  // Per-user install: no admin password for a technician on a customer PC.
  assert.match(nsi, /InstallDir "\$LOCALAPPDATA\\Programs\\FleetCam"/);
  // Must appear in Programs and Features with a real uninstaller.
  assert.match(nsi, /WriteUninstaller/);
  assert.match(nsi, /CurrentVersion\\Uninstall/);
  // Firewall rules exist, and only for private/domain networks.
  assert.match(nsi, /localport=7808/);
  assert.match(nsi, /localport=7107/);
  assert.match(nsi, /profile=private,domain/);
  // Uninstall must not silently destroy customer data.
  assert.match(nsi, /RMDir \/r "\$PROGRAMDATA\\FleetCam"/);
  assert.match(nsi, /keepData/);
  // Upgrade path must stop a running instance or files stay locked.
  assert.match(nsi, /taskkill \/IM \$\{APP_EXE\} \/F/);
});

test('installer: finish page starts the app so the user never hunts for it', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  assert.match(nsi, /MUI_FINISHPAGE_RUN/);
  assert.match(nsi, /MUI_FINISHPAGE_RUN_TEXT/);
});

test('runtime: packaged path logic resolves under the exe, not the cwd', () => {
  // Importing outside a packaged process must not throw, and must fall back to
  // source-relative paths so tests keep working.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const runtime = require('../src/desktop/runtime') as typeof import('../src/desktop/runtime');
  assert.equal(runtime.IS_PACKAGED, false);
  assert.ok(runtime.appRoot().endsWith('pc-companion'), runtime.appRoot());
  assert.ok(runtime.binDir().endsWith(path.join('pc-companion', 'bin')));
  assert.ok(runtime.publicDir().endsWith(path.join('pc-companion', 'public')));
});

test('runtime: FLEETCAM_DATA_DIR wins over the default data location', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const runtime = require('../src/desktop/runtime') as typeof import('../src/desktop/runtime');
  const previous = process.env.FLEETCAM_DATA_DIR;
  process.env.FLEETCAM_DATA_DIR = path.join(os.tmpdir(), 'fleetcam-test-data');
  try {
    assert.equal(runtime.defaultDataDir(), path.join(os.tmpdir(), 'fleetcam-test-data'));
  } finally {
    if (previous === undefined) delete process.env.FLEETCAM_DATA_DIR;
    else process.env.FLEETCAM_DATA_DIR = previous;
  }
});

test('runtime: port failures are explained in language a technician can act on', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const runtime = require('../src/desktop/runtime') as typeof import('../src/desktop/runtime');
  const inUse = runtime.describePortFailure(3000, { code: 'EADDRINUSE' });
  assert.match(inUse, /already in use/);
  assert.match(inUse, /notification area/, 'must tell them where to look for the running copy');
  const denied = runtime.describePortFailure(3000, { code: 'EACCES' });
  assert.match(denied, /administrator/);
});

test('logging: file sink writes lines and survives a bad directory', async () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const runtime = require('../src/desktop/runtime') as typeof import('../src/desktop/runtime');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-'));
  const sink = runtime.enableFileLogging(dir);
  sink.write('hello from the test');
  sink.close();
  const logFile = path.join(dir, 'fleetcam.log');
  // Writes are buffered and flushed synchronously on close, so the line is on
  // disk the moment close() returns — no event loop turn required. That is the
  // property the "already running" exit path depends on.
  assert.match(fs.readFileSync(logFile, 'utf8'), /hello from the test/);

  // Writes are unbuffered: a line written while the app is still running must
  // already be readable. (Buffering meant `fleetcam.log` stayed empty until
  // shutdown, so the tray's "View log" showed nothing on a live install.)
  const sink2 = runtime.enableFileLogging(dir, 'second.log');
  sink2.write('visible immediately');
  assert.match(fs.readFileSync(path.join(dir, 'second.log'), 'utf8'), /visible immediately/);
  sink2.close();

  // Writing after close must be ignored, not throw or recreate the file.
  assert.doesNotThrow(() => sink.write('after close'));

  // An unwritable directory must degrade, not crash or hang the gateway.
  // (A read-only dir is used rather than a path under /proc, which blocks
  // mkdirSync indefinitely in this sandbox and is not the failure we care about.)
  const roDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-'));
  fs.chmodSync(roDir, 0o500);
  try {
    const unwritable = runtime.enableFileLogging(roDir);
    assert.doesNotThrow(() => unwritable.write('still fine'));
    unwritable.close();
  } finally {
    fs.chmodSync(roDir, 0o700);
  }
});

test('installer: uninstaller keeps data by default', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  // The destructive choice must be the one the user has to opt into, and the
  // safe default must be explicit so an unattended /S run cannot wipe data.
  assert.match(nsi, /\/SD IDYES/);
  assert.ok(
    nsi.indexOf('/SD IDYES IDYES keepData') < nsi.indexOf('RMDir /r "$PROGRAMDATA\\FleetCam"'),
    'data deletion must come after the safe default',
  );
});

test('installer: autostart is opt-in, never default', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  // A gateway that starts on every login before it is configured is a surprise;
  // it must be a checked-by-hand component.
  assert.match(nsi, /Section \/o "Start headless gateway when I sign in"/);
  assert.match(nsi, /--server/);
  const mainSection = nsi.slice(nsi.indexOf('Section "!${APP_NAME} (required)"'), nsi.indexOf('Section /o'));
  assert.match(mainSection, /DeleteRegValue HKCU .*Run.* "FleetCam"/);
});

test('packaging: build info records what was produced', () => {
  // Guards against a silent regression where a build reports success but the
  // windowed/icon steps were skipped: both are recorded in build-info.json.
  const source = fs.readFileSync(path.join(pkgRoot, 'scripts', 'package.ts'), 'utf8');
  assert.match(source, /windowed: windowedResult\.reason/);
  assert.match(source, /icon: iconResult\.reason/);
  assert.match(source, /makeWindowed\(exe\)/);
});

test('packaging: runtime assets sit where the bundled app looks for them', () => {
  // __dirname inside the SEA bundle is the folder holding the exe, so tray.ps1
  // must be a sibling of the exe, not under dist/. This regressed once and
  // produced an installer whose tray silently never appeared.
  const source = fs.readFileSync(path.join(pkgRoot, 'scripts', 'package.ts'), 'utf8');
  assert.match(source, /copyFileSync\(traySrc, path\.join\(outDir, 'tray\.ps1'\)\)/);
  assert.doesNotMatch(source, /dist', 'desktop'/);
});

test('packaging: staging mirrors the build output instead of re-listing files', () => {
  // A hand-maintained copy list drifted from package.ts and shipped an
  // installer missing assets. Staging must iterate the built directory.
  const source = fs.readFileSync(path.join(pkgRoot, 'scripts', 'dist.ts'), 'utf8');
  assert.match(source, /readdirSync\(builtDir/);
  assert.match(source, /skip\.has\(entry\.name\)/);
});

test('installer: references every asset the packaged app needs at runtime', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  for (const needed of ['FleetCam.exe', 'tray.ps1', 'assets\\fleetcam.ico', 'provision-engine.ps1', 'public\\*.*']) {
    assert.ok(nsi.includes(needed), `installer does not ship ${needed}`);
  }
});

test('tray: offers the actions a technician needs without a terminal', () => {
  const tray = fs.readFileSync(path.join(pkgRoot, 'src', 'desktop', 'tray.ps1'), 'utf8');
  assert.match(tray, /Install media engine/);
  assert.match(tray, /View log/);
  assert.match(tray, /Copy dashboard URL/);
  assert.match(tray, /Open data folder/);
  // Buttons that just print a path are useless on an installed app.
  assert.match(tray, /Start-Process notepad\.exe \$log/);
});

test('provisioning helper: stages then moves, so a partial download never looks installed', () => {
  const ps1 = fs.readFileSync(path.join(pkgRoot, 'installer', 'provision-engine.ps1'), 'utf8');
  assert.match(ps1, /\$staging = "\$target\.part"/);
  assert.match(ps1, /Move-Item -LiteralPath \$staging -Destination \$target/);
  // Must report through a file the tray can read, since it runs hidden.
  assert.match(ps1, /provision-result\.txt/);
  // Vendor bundle first: campus networks block GitHub release assets.
  assert.match(ps1, /Get-FromVendor/);
});

test('installer: writes the shared data dir so the app can actually log', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  // The installer runs elevated; inherited ACLs would leave the app unable to
  // write %PROGRAMDATA%\FleetCam, i.e. no log file on a customer machine.
  assert.match(nsi, /icacls .*\$PROGRAMDATA\\FleetCam.*\/grant/);
});

test('installer: every Call resolves to a definition (install and uninstall)', () => {
  // NSIS aborts at compile time on an unresolvable call, and the uninstall
  // section needs its own `un.` functions -- calling a plain helper from there
  // fails with "resolving uninstall function". Both are compile-time-only
  // failures, so they are checked statically here.
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  const defined = new Set(
    [...nsi.matchAll(/^Function ([A-Za-z0-9_.]+)/gm)].map((m) => m[1]!),
  );
  const called = [...nsi.matchAll(/^\s*Call ([A-Za-z0-9_.]+)/gm)].map((m) => m[1]!);
  assert.ok(called.length >= 4, 'expected the installer to call its helpers');
  const missing = called.filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `unresolved Call targets: ${missing.join(', ')}`);
});

test('installer: no line has an unterminated string', () => {
  // NSIS has no multi-line string literals; a wrapped string is reported as
  // "unterminated string parsing line at ..." only at compile time.
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  const offenders = nsi
    .split('\n')
    .map((line, index) => ({ line, index: index + 1 }))
    .filter(({ line }) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(';')) return false;
      return (trimmed.match(/"/g)?.length ?? 0) % 2 === 1;
    })
    .map(({ index, line }) => `${index}: ${line.trim().slice(0, 60)}`);
  assert.deepEqual(offenders, []);
});

test('installer: nsExec results are popped, or popped deliberately', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  // nsExec::ExecToLog pushes an exit code. Leaving it on the stack shifts every
  // later Pop, so the counts must match.
  const execs = (nsi.match(/nsExec::ExecToLog/g) ?? []).length;
  const pops = (nsi.match(/^\s*Pop \$0/gm) ?? []).length;
  assert.ok(execs > 0, 'expected the installer to run netsh/icacls');
  assert.ok(pops <= execs, `more Pops (${pops}) than nsExec calls (${execs})`);
});

test('packaging: the native window runtime is bundled as a sidecar', () => {
  // The first installer shipped none of these, so openShell reported
  // "optional dependency webview missing" and the shortcut opened nothing --
  // the user had to type localhost into a browser by hand.
  const source = fs.readFileSync(path.join(pkgRoot, 'scripts', 'package.ts'), 'utf8');
  assert.match(source, /node_modules.*webview.*bin/);
  assert.match(source, /windows-amd64/);
  // launcher.exe is the entry point on Windows: it applies the WebView2
  // loopback exemption, without which the window cannot reach localhost.
  assert.match(source, /launcher\.exe is the entry point|entry point MUST be launcher\.exe/);
});

test('shell: prefers launcher.exe on Windows, for the loopback exemption', () => {
  const source = fs.readFileSync(path.join(pkgRoot, 'src', 'desktop', 'shell.ts'), 'utf8');
  // Order matters: launcher first, webview.exe only as a fallback.
  const match = source.match(/process\.platform === 'win32' \? \[([^\]]+)\]/);
  assert.ok(match, 'win32 binary preference list not found');
  const first = match![1]!.split(',')[0]!.trim().replace(/^'|'$/g, '');
  assert.equal(first, 'launcher.exe');
});

test('installer: installs the offline 4G deployment guide and vendor CSV', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  assert.ok(nsi.includes('File /r "${STAGE_DIR}\\docs\\*.*"'));
  assert.ok(nsi.includes('File /oname=gateway.env.example'));
  assert.ok(nsi.includes('RMDir /r "$INSTDIR\\docs"'));
});

test('installer: ships the webview binaries beside the exe', () => {
  const nsi = fs.readFileSync(path.join(pkgRoot, 'installer', 'fleetcam.nsi'), 'utf8');
  assert.match(nsi, /node_modules\\webview\\bin\\windows-amd64/);
  assert.match(nsi, /File "\$\{STAGE_DIR\}\\node_modules\\webview\\bin\\windows-amd64\\\*\.\*"/);
  // Upgrades and uninstall must not leave a stale runtime behind.
  assert.match(nsi, /RMDir \/r "\$INSTDIR\\node_modules\\webview"/);
  assert.match(nsi, /RMDir \/r "\$INSTDIR\\node_modules"/);
});

test('shell: opens the default browser when no window can be shown', () => {
  const source = fs.readFileSync(path.join(pkgRoot, 'src', 'desktop', 'shell.ts'), 'utf8');
  // The old fallback printed a URL and stopped, which is the "type localhost
  // yourself" experience. It must now actually open something.
  assert.match(source, /export function openInBrowser/);
  assert.match(source, /mode: browserNote \? 'browser'/);
  assert.match(source, /FLEETCAM_NO_BROWSER/);
});
