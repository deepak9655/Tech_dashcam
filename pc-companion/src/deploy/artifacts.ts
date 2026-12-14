/**
 * Deployment matrix: where to get MediaMTX and ffmpeg for each platform.
 *
 * Kept as pure data so the installer can be unit-tested without touching the
 * network, and so a self-hosted mirror is a one-line change (`FLEETCAM_DIST_MIRROR`).
 */

export type Platform = 'windows' | 'linux' | 'darwin';
export type Arch = 'amd64' | 'arm64';

export interface Artifact {
  /** Release asset file name. */
  file: string;
  /** direct download URL */
  url: string;
  /** how to extract it; `none` copies the single file as-is */
  extract: 'zip' | 'tar.gz' | 'none';
  /** path of the executable inside the archive ('.' means the archive itself) */
  member?: string;
  /** approximate compressed size, for the progress UI */
  approxBytes?: number;
}

export interface PlatformTarget {
  platform: Platform;
  arch: Arch;
  /** base path MediaMTX/ffmpeg are installed to, relative to the project root */
  binDir: string;
  exeSuffix: string;
}

export const MEDIAMTX_VERSION = process.env.MEDIAMTX_VERSION ?? 'v1.11.3';
const FFMPEG_TAG = process.env.FFMPEG_TAG ?? 'latest';

/** Optional mirror, e.g. `https://dist.mycollege.edu/fleetcam`. */
export const DIST_MIRROR = (process.env.FLEETCAM_DIST_MIRROR ?? '').replace(/\/+$/, '');

const GH = 'https://github.com';
const MEDIAMTX_BASE = `${GH}/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}`;
const FFMPEG_BASE = `${GH}/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_TAG}`;

/** Map Node's `process.platform`/`process.arch` onto our vocabulary. */
export function detectTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformTarget {
  const p: Platform =
    platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux';
  const a: Arch = arch === 'arm64' ? 'arm64' : 'amd64';
  return {
    platform: p,
    arch: a,
    binDir: 'bin',
    exeSuffix: p === 'windows' ? '.exe' : '',
  };
}

function mediamtxArtifact(t: PlatformTarget): Artifact {
  const { platform, arch } = t;
  const version = MEDIAMTX_VERSION;
  if (platform === 'windows') {
    const file = `mediamtx_${version}_windows_${arch}.zip`;
    return { file, url: `${MEDIAMTX_BASE}/${file}`, extract: 'zip', member: 'mediamtx.exe' };
  }
  if (platform === 'darwin') {
    const file = `mediamtx_${version}_darwin_${arch}.tar.gz`;
    return { file, url: `${MEDIAMTX_BASE}/${file}`, extract: 'tar.gz', member: 'mediamtx' };
  }
  const file = `mediamtx_${version}_linux_${arch}.tar.gz`;
  return { file, url: `${MEDIAMTX_BASE}/${file}`, extract: 'tar.gz', member: 'mediamtx' };
}

function ffmpegArtifact(t: PlatformTarget): Artifact {
  const { platform, arch } = t;
  if (platform === 'windows') {
    // BtbN publishes win64 + winarm64; the gpl build includes hevc/hevc_parser.
    const variant = arch === 'arm64' ? 'winarm64' : 'win64';
    const file = `ffmpeg-master-latest-${variant}-gpl.zip`;
    return {
      file,
      url: `${FFMPEG_BASE}/${file}`,
      extract: 'zip',
      member: `ffmpeg-master-latest-${variant}-gpl/bin/ffmpeg.exe`,
    };
  }
  if (platform === 'darwin') {
    const file = `ffmpeg-master-latest-macos${arch === 'arm64' ? 'arm64' : '64'}-gpl.zip`;
    return {
      file,
      url: `${FFMPEG_BASE}/${file}`,
      extract: 'zip',
      member: `ffmpeg-master-latest-macos${arch === 'arm64' ? 'arm64' : '64'}-gpl/bin/ffmpeg`,
    };
  }
  const variant = arch === 'arm64' ? 'linuxarm64' : 'linux64';
  const file = `ffmpeg-master-latest-${variant}-gpl.tar.xz`;
  return {
    file,
    url: `${FFMPEG_BASE}/${file}`,
    extract: 'tar.gz', // tar auto-detects xz
    member: `ffmpeg-master-latest-${variant}-gpl/bin/ffmpeg`,
  };
}

/** Apply the mirror, if one is configured. */
function mirrored(a: Artifact): Artifact {
  if (!DIST_MIRROR) return a;
  return { ...a, url: `${DIST_MIRROR}/${a.file}` };
}

export function artifactsFor(t: PlatformTarget): { mediamtx: Artifact; ffmpeg: Artifact } {
  return {
    mediamtx: mirrored(mediamtxArtifact(t)),
    ffmpeg: mirrored(ffmpegArtifact(t)),
  };
}

/**
 * Alternate sources tried when the primary fails.
 *
 * GitHub release bodies live on `objects.githubusercontent.com`, which some
 * corporate and campus networks block outright. MediaMTX is a single static Go
 * binary, so jsDelivr can serve the same bytes straight from the repo tag.
 */
export function fallbackUrls(a: Artifact, version = MEDIAMTX_VERSION): string[] {
  if (DIST_MIRROR) return [];
  if (!a.file.startsWith('mediamtx_')) return [];
  return [
    `https://cdn.jsdelivr.net/gh/bluenviron/mediamtx@${version}/${a.file}`,
    `https://cdn.statically.io/gh/bluenviron/mediamtx/${version}/${a.file}`,
  ];
}
