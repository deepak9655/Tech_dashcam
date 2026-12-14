import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { GatewayConfig } from '../config';
import type { GatewayState } from '../state';
import type { RecordingInfo } from '../bus';
import { bus } from '../bus';
import { Logger } from '../util/logger';
import { splitAnnexB, type DepacketizedFrame } from '../protocol/jt1078Demuxer';

const log = new Logger('recorder');

interface ActiveRecording {
  info: RecordingInfo;
  proc: ChildProcessWithoutNullStreams;
  codec: 'h264' | 'h265' | 'unknown';
  channel: number;
}

/**
 * Writes the demuxed stream to disk.  `.mp4` recordings are remuxed live by a
 * second ffmpeg instance (`-c copy`, fragmented MP4 so a yanked cable still
 * leaves a playable file); snapshots go through a one-shot ffmpeg pass that
 * decodes a single keyframe to JPEG.
 */
export class Recorder {
  private readonly active = new Map<string, ActiveRecording>();

  constructor(
    private readonly config: GatewayConfig,
    private readonly state: GatewayState,
    private readonly dir = path.join(config.dataDir, 'recordings'),
  ) {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  start(channel: number, codec: 'h264' | 'h265' | 'unknown' = 'h265', label?: string): RecordingInfo {
    const id = randomUUID().slice(0, 8);
    const filename = `ch${channel}-${new Date().toISOString().replace(/[:.]/g, '-')}-${id}.mp4`;
    const fullPath = path.join(this.dir, filename);
    const inputFormat = codec === 'h264' ? 'h264' : 'hevc';
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', inputFormat,
      '-i', 'pipe:0',
      '-c', 'copy',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4',
      fullPath,
    ];
    const proc = spawn(this.config.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const info: RecordingInfo = {
      id,
      channel,
      label: label ?? (channel === 1 ? 'Front 1080p' : 'Cabin 720p IR'),
      startedAt: Date.now(),
      bytes: 0,
      path: fullPath,
      url: `/recordings/${filename}`,
    };
    this.active.set(id, { info, proc, codec, channel });
    this.state.recordings.set(id, info);
    bodySink(proc);
    proc.stdin.on('error', (err) => log.warn(`recorder ${id} stdin: ${err.message}`));
    proc.on('exit', (code) => {
      const rec = this.active.get(id);
      if (rec) {
        rec.info.bytes = safeSize(fullPath);
        rec.info.endedAt = Date.now();
        this.active.delete(id);
        bus.emit('recording:stop', rec.info);
        log.info(`recording ${id} finished (${code}), ${(rec.info.bytes / 1e6).toFixed(1)} MB`);
      }
    });
    bus.emit('recording:start', info);
    log.info(`recording ch${channel} -> ${filename}`);
    return info;
  }

  stop(id: string): RecordingInfo | null {
    const rec = this.active.get(id);
    if (!rec) return null;
    try {
      rec.proc.stdin.end();
    } catch {
      /* noop */
    }
    setTimeout(() => rec.proc.kill('SIGKILL'), 1500).unref?.();
    rec.info.bytes = safeSize(rec.info.path);
    rec.info.endedAt = Date.now();
    this.active.delete(id);
    bus.emit('recording:stop', rec.info);
    return rec.info;
  }

  stopAll(): void {
    for (const id of [...this.active.keys()]) this.stop(id);
  }

  feed(frame: DepacketizedFrame): void {
    if (frame.kind !== 'video') return;
    for (const rec of this.active.values()) {
      if (rec.channel !== frame.channel) continue;
      try {
        rec.proc.stdin.write(frame.payload);
        rec.info.bytes += frame.payload.length;
      } catch {
        /* the exit handler cleans up */
      }
    }
  }

  list(): RecordingInfo[] {
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.mp4'))
      .map((f) => {
        const full = path.join(this.dir, f);
        const stat = fs.statSync(full);
        return {
          id: f,
          channel: Number(f.match(/^ch(\d)/)?.[1] ?? 0),
          label: f,
          startedAt: stat.birthtimeMs || stat.mtimeMs,
          endedAt: stat.mtimeMs,
          bytes: stat.size,
          path: full,
          url: `/recordings/${f}`,
        } satisfies RecordingInfo;
      })
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  remove(id: string): boolean {
    const rec = this.active.get(id);
    if (rec) this.stop(id);
    const target = this.list().find((r) => r.id === id);
    if (!target) return false;
    fs.unlinkSync(target.path);
    this.state.recordings.delete(id);
    return true;
  }

  /** Decode the next keyframe from a raw stream into a JPEG on disk. */
  async snapshot(rawAnnexB: Buffer, codec: 'h264' | 'h265' = 'h265', name?: string): Promise<string> {
    const filename = name ?? `snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
    const out = path.join(this.dir, filename);
    const input = path.join(this.dir, `.tmp-${Date.now()}.${codec === 'h264' ? 'h264' : 'hevc'}`);
    fs.writeFileSync(input, rawAnnexB);
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', codec === 'h264' ? 'h264' : 'hevc', '-i', input, '-frames:v', '1', '-q:v', '3', out];
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(this.config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      proc.on('exit', (code) => {
        fs.unlink(input, () => undefined);
        if (code === 0 && fs.existsSync(out)) resolve();
        else reject(new Error(`snapshot failed (${code}): ${stderr.slice(0, 200)}`));
      });
      proc.on('error', reject);
    });
    return `/recordings/${filename}`;
  }
}

function bodySink(proc: ChildProcessWithoutNullStreams): void {
  proc.stdout.on('data', () => undefined);
  proc.stderr.on('data', (d: Buffer) => {
    const t = d.toString().trim();
    if (t) log.debug(t.slice(0, 200));
  });
}

function safeSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

export { splitAnnexB };
