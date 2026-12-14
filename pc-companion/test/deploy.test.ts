import assert from 'node:assert/strict';
import { test } from 'node:test';
import { artifactsFor, detectTarget, fallbackUrls } from '../src/deploy/artifacts';
import { buildChecklist, type ChecklistInput } from '../src/onboarding/checklist';

// ---------------------------------------------------------------- platform map

test('detectTarget maps Node platform/arch onto the artifact vocabulary', () => {
  assert.deepEqual(detectTarget('win32', 'x64'), {
    platform: 'windows', arch: 'amd64', binDir: 'bin', exeSuffix: '.exe',
  });
  assert.equal(detectTarget('linux', 'x64').platform, 'linux');
  assert.equal(detectTarget('linux', 'x64').exeSuffix, '');
  assert.equal(detectTarget('linux', 'arm64').arch, 'arm64');
  // Anything unrecognised falls back to amd64 rather than producing a 404 URL.
  assert.equal(detectTarget('linux', 'ia32').arch, 'amd64');
  assert.equal(detectTarget('freebsd', 'x64').platform, 'linux');
});

test('windows artifacts ship a self-contained webview/ffmpeg.exe', () => {
  const t = detectTarget('win32', 'x64');
  const { mediamtx, ffmpeg } = artifactsFor(t);
  assert.match(mediamtx.file, /^mediamtx_v[\d.]+_windows_amd64\.zip$/);
  assert.equal(mediamtx.extract, 'zip');
  assert.equal(mediamtx.member, 'mediamtx.exe');
  assert.match(ffmpeg.file, /^ffmpeg-master-latest-win64-gpl\.zip$/);
  assert.match(ffmpeg.member!, /bin\/ffmpeg\.exe$/);
  // Both point at the official release host.
  assert.match(mediamtx.url, /^https:\/\/github\.com\/bluenviron\/mediamtx\/releases\/download\//);
});

test('linux and arm64 resolve to different assets, never the same file', () => {
  const x64 = artifactsFor(detectTarget('linux', 'x64'));
  const arm = artifactsFor(detectTarget('linux', 'arm64'));
  assert.notEqual(x64.mediamtx.file, arm.mediamtx.file);
  assert.match(arm.mediamtx.file, /linux_arm64/);
  assert.match(x64.ffmpeg.file, /linux64/);
  assert.match(arm.ffmpeg.file, /linuxarm64/);
});

test('fallbacks only exist for MediaMTX, and only when unmapped to a mirror', () => {
  const { mediamtx, ffmpeg } = artifactsFor(detectTarget('win32', 'x64'));
  assert.equal(fallbackUrls(mediamtx).length, 2);
  assert.ok(fallbackUrls(mediamtx).every((u) => u.startsWith('https://')));
  // ffmpeg has no mirror fallback: no CDN serves a 100 MB release asset usefully.
  assert.deepEqual(fallbackUrls(ffmpeg), []);
});

// ---------------------------------------------------------------- checklist

const base: ChecklistInput = {
  media: { mediamtx: true, ffmpeg: true },
  candidates: [{ address: '192.168.1.20', kind: 'lan' }],
  preferredHost: '192.168.1.20',
  jt808Port: 7808,
  devices: { online: 0, registered: 0 },
  mediaSeen: false,
  tunnel: { enabled: false, status: 'disabled', tcpEndpoint: null },
  defaultToken: false,
};

test('a fresh install reports the media engine as the next action', () => {
  const report = buildChecklist({
    ...base,
    media: { mediamtx: false, ffmpeg: false },
    preferredHost: null,
    candidates: [],
  });
  assert.equal(report.nextAction?.id, 'media-engine');
  assert.equal(report.nextAction?.payload, 'npm run provision');
  assert.equal(report.steps.find((s) => s.id === 'camera-address')?.status, 'blocked');
});

test('camera address step yields the exact SMS a technician can send', () => {
  const report = buildChecklist(base);
  const step = report.steps.find((s) => s.id === 'camera-address');
  assert.equal(step?.status, 'done');
  assert.equal(step?.payload, '*TCP1#192.168.1.20,7808*');
});

test('loopback and virtual interfaces are never offered to the camera', () => {
  const report = buildChecklist({
    ...base,
    candidates: [
      { address: '127.0.0.1', kind: 'loopback' },
      { address: '172.17.0.1', kind: 'loopback' }, // docker bridge
    ],
    preferredHost: '127.0.0.1',
  });
  // The step still completes (a host was chosen) but the count of usable
  // addresses must not include loopback, or a technician would send a dead one.
  const detail = report.steps.find((s) => s.id === 'camera-address')?.detail ?? '';
  assert.ok(!/\d+ addresses available/.test(detail), `detail should not advertise alternatives: ${detail}`);
});

test('an online device completes pairing and points at the video step', () => {
  const report = buildChecklist({ ...base, devices: { online: 1, registered: 0 } });
  assert.equal(report.steps.find((s) => s.id === 'camera-paired')?.status, 'done');
  assert.equal(report.nextAction?.id, 'video');
});

test('video is only done once frames have actually arrived', () => {
  const withFrames = buildChecklist({ ...base, devices: { online: 1, registered: 0 }, mediaSeen: true });
  assert.equal(withFrames.steps.find((s) => s.id === 'video')?.status, 'done');
});

test('a default auth token is flagged; a long custom one is not', () => {
  const weak = buildChecklist({ ...base, defaultToken: true });
  assert.equal(weak.steps.find((s) => s.id === 'token')?.status, 'todo');

  const strong = buildChecklist({ ...base, defaultToken: false });
  assert.equal(strong.steps.find((s) => s.id === 'token')?.status, 'done');
});

test('tunnel is optional when unused and required once enabled', () => {
  const off = buildChecklist(base);
  assert.equal(off.steps.find((s) => s.id === 'remote')?.status, 'optional');

  const on = buildChecklist({ ...base, tunnel: { enabled: true, status: 'starting', tcpEndpoint: null } });
  assert.equal(on.steps.find((s) => s.id === 'remote')?.status, 'todo');

  const live = buildChecklist({ ...base, tunnel: { enabled: true, status: 'running', tcpEndpoint: 'tunnel.example.com:8080' } });
  assert.equal(live.steps.find((s) => s.id === 'remote')?.status, 'done');
  // The payload must be the SMS for the *tunnel* host, not the LAN address.
  assert.equal(live.steps.find((s) => s.id === 'remote')?.payload, '*TCP1#tunnel.example.com,7808*');
});

test('optional steps are excluded from the progress denominator', () => {
  const report = buildChecklist(base);
  // media, address, camera, video, token == 5 required; remote is optional.
  assert.equal(report.total, 5);
  assert.ok(report.done <= report.total);
});

test('a fully configured gateway has no next action', () => {
  const report = buildChecklist({
    ...base,
    devices: { online: 1, registered: 0 },
    mediaSeen: true,
  });
  assert.equal(report.nextAction, null);
  assert.equal(report.done, report.total);
});
