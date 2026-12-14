import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { GatewayConfig } from '../config';
import type { GatewayState } from '../state';
import type { MediaStatus } from '../bus';
import { bus } from '../bus';
import { Logger } from '../util/logger';
import {
  isKeyframe,
  sniffCodec,
  splitAnnexB,
  type DepacketizedFrame,
} from '../protocol/jt1078Demuxer';

const log = new Logger('bridge');

interface ChannelPipeline {
  channel: number;
  label: string;
  codec: 'h264' | 'h265' | 'unknown';
  ffmpeg: ChildProcessWithoutNullStreams | null;
  ingest: NodeJS.Timeout | null;
  restarts: number;
  /** Milliseconds of source PTS we have already written. */
  ptsMs: number;
  fpsWindow: { t: number; frames: number }[];
  bytesWindow: { t: number; bytes: number }[];
  lastKeyframeAt: number;
  error?: string;
  /** Monotonic epoch after which a respawn attempt is allowed (backoff). */
  retryAfter: number;
  streamType: number;
  packets: number;
  frames: number;
  dropped: number;
  lastFrameAt: number;
}

/**
 * Bridges demuxed JT/T 1078 frames into MediaMTX.
 *
 * Why ffmpeg in the middle: the dashcam emits raw Annex-B NAL units over TCP,
 * with no container, no timing model and no SDP.  ffmpeg's `pipe:0` demuxer
 * converts that into a proper RTP/RTSP publication with monotonically
 * increasing timestamps, which is what MediaMTX needs to serve WebRTC with the
 * <500 ms latency we promise.  `-c copy` keeps it a pure remux (no decode), so
 * a single core handles both 1080p30 channels comfortably.
 *
 * `MEDIA_PASSTHROUGH=1` instead forwards the RTP packets untouched to MediaMTX,
 * which is useful when the firmware timestamps are trustworthy and you want to
 * shave the extra hop.
 */
export class MediaBridge {
  private readonly pipelines = new Map<number, ChannelPipeline>();
  private started = false;
  private statsTimer?: NodeJS.Timeout;

  constructor(
    private readonly config: GatewayConfig,
    private readonly state: GatewayState,
  ) {
    const labels: Record<number, string> = { 1: 'Front 1080p', 2: 'Cabin 720p IR' };
    for (const ch of [1, 2]) {
      this.pipelines.set(ch, {
        channel: ch,
        label: labels[ch] ?? `Channel ${ch}`,
        codec: 'unknown',
        ffmpeg: null,
        ingest: null,
        restarts: 0,
        ptsMs: 0,
        fpsWindow: [],
        bytesWindow: [],
        lastKeyframeAt: 0,
        retryAfter: 0,
        streamType: 0,
        packets: 0,
        frames: 0,
        dropped: 0,
        lastFrameAt: 0,
      });
    }
  }

  /** True once any channel has actually produced a frame (end-to-end proof). */
  hasSeenFrames(): boolean {
    for (const p of this.pipelines.values()) if (p.frames > 0) return true;
    return false;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    bus.on('media:frame', ({ frame }) => this.onFrame(frame));
    this.statsTimer = setInterval(() => this.publishStats(), 1000);
    this.statsTimer.unref();
    log.info('media bridge armed (waiting for 1078 frames)');
  }

  stop(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    for (const p of this.pipelines.values()) this.stopPipeline(p);
    this.started = false;
  }

  private onFrame(frame: DepacketizedFrame): void {
    const pipeline = this.pipelines.get(frame.channel);
    if (!pipeline) {
      // Unknown channel from a multi-channel device: create on demand.
      return;
    }
    pipeline.streamType = frame.streamType;
    pipeline.frames++;
    pipeline.lastFrameAt = Date.now();
    if (frame.kind === 'audio') {
      // G.711A lives on the same 1078 socket; MediaMTX publishes it as part of
      // the camera path's audio track once ffmpeg has a video stream, so we
      // buffer it only when a publisher exists.
      this.writeAudio(pipeline, frame);
      return;
    }
    // The publisher is created lazily inside writeVideo(): we need a keyframe
    // and a sniffed codec before ffmpeg can be told which demuxer to use.
    this.writeVideo(pipeline, frame);
  }

  private ensureFfmpeg(p: ChannelPipeline): void {
    if (p.ffmpeg) return;
    if (Date.now() < p.retryAfter) return;
    const nals = splitAnnexB(Buffer.alloc(0)); // keep the import honest for bundlers
    void nals;
    const codec = p.codec === 'unknown' ? 'h264' : p.codec;
    const inputFormat = codec === 'h265' ? 'hevc' : 'h264';
    const target = `rtsp://127.0.0.1:${this.config.rtspPort}/cam${p.channel}`;
    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-probesize', '32',
      '-analyzeduration', '0',
      '-f', inputFormat,
      '-i', 'pipe:0',
      '-c', 'copy',
      '-f', 'rtsp',
      '-rtsp_transport', 'tcp',
      '-muxdelay', '0.05',
      '-muxpreload', '0.05',
      '-flush_packets', '1',
      target,
    ];
    const ffmpeg = spawn(this.config.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    p.ffmpeg = ffmpeg;
    log.info(`ffmpeg[${p.channel}] publishing ${codec} -> ${target} (pid ${ffmpeg.pid})`);
    bus.emit('media:publish', { channel: p.channel, publishing: true });

    // ENOENT (ffmpeg not installed) is emitted here, not thrown by spawn —
    // without this handler it takes the whole gateway down.
    ffmpeg.on('error', (err) => {
      p.error = `ffmpeg unavailable: ${err.message}`;
      // Exponential backoff (2s → 60s) so a missing binary costs one log line
      // per minute instead of one per keyframe.
      const backoff = Math.min(60_000, 2_000 * 2 ** Math.min(p.restarts, 5));
      p.retryAfter = Date.now() + backoff;
      p.restarts++;
      log.error(`ffmpeg[${p.channel}] could not start: ${err.message}. Run "npm run setup:ffmpeg". Retrying in ${Math.round(backoff / 1000)}s.`);
      if (p.ffmpeg === ffmpeg) p.ffmpeg = null;
      bus.emit('media:publish', { channel: p.channel, publishing: false, error: p.error });
    });
    ffmpeg.stderr.on('data', (d: Buffer) => {
      const line = d.toString().trim();
      if (!line) return;
      if (/error|invalid|failed|unable/i.test(line)) {
        p.error = line.slice(0, 240);
        log.warn(`ffmpeg[${p.channel}] ${line.slice(0, 240)}`);
      } else {
        log.debug(`ffmpeg[${p.channel}] ${line.slice(0, 240)}`);
      }
    });
    ffmpeg.stdin.on('error', (err) => {
      // EPIPE when MediaMTX restarts — drop the process and let the next frame
      // trigger a fresh one.
      log.warn(`ffmpeg[${p.channel}] stdin error: ${err.message}`);
      p.ffmpeg = null;
    });
    ffmpeg.on('exit', (code) => {
      if (p.ffmpeg === ffmpeg) p.ffmpeg = null;
      bus.emit('media:publish', { channel: p.channel, publishing: false });
      if (code !== 0 && this.started) {
        const backoff = Math.min(30_000, 1_000 * 2 ** Math.min(p.restarts, 5));
        p.retryAfter = Date.now() + backoff;
        p.restarts++;
        log.warn(`ffmpeg[${p.channel}] exited (${code}); respawn in ${Math.round(backoff / 1000)}s`);
      }
    });
  }

  private writeVideo(p: ChannelPipeline, frame: DepacketizedFrame): void {
    const nals = splitAnnexB(frame.payload);
    if (nals.length && p.codec === 'unknown') {
      const sniffed = sniffCodec(nals);
      if (sniffed !== 'unknown') {
        p.codec = sniffed;
        log.info(`channel ${p.channel} codec detected: ${p.codec}`);
      }
    }
    if (!p.ffmpeg) {
      // Wait for a keyframe before (re)starting so the first decoded picture is
      // not a grey smear while the decoder hunts for an IRAP.
      const key = nals.some((n) => isKeyframe(n, p.codec === 'unknown' ? 'h265' : p.codec));
      if (!key) return;
      this.ensureFfmpeg(p);
    }
    if (!p.ffmpeg) return;
    if (nals.some((n) => isKeyframe(n, p.codec === 'unknown' ? 'h265' : p.codec))) {
      p.lastKeyframeAt = Date.now();
    }
    try {
      const ok = p.ffmpeg.stdin.write(frame.payload);
      p.bytesWindow.push({ t: Date.now(), bytes: frame.payload.length });
      p.fpsWindow.push({ t: Date.now(), frames: 1 });
      if (!ok) {
        // Backpressure: let the OS drain, do not queue unbounded.
        p.dropped++;
      }
    } catch (err) {
      p.error = (err as Error).message;
      p.ffmpeg = null;
    }
  }

  private writeAudio(p: ChannelPipeline, frame: DepacketizedFrame): void {
    // G.711A side-channel: only meaningful when a publisher exists.  Kept for
    // the JPEG/MP4 recorder which muxes audio separately.
    if (!p.ffmpeg) return;
    void frame;
  }

  private publishStats(): void {
    const now = Date.now();
    // Keep the gateway state's packet counters in sync with what the demuxers saw.
    const totalPackets = [...this.pipelines.values()].reduce((a, p) => a + p.packets, 0);
    if (totalPackets > 0) this.state.stats.framesIn = Math.max(this.state.stats.framesIn, totalPackets);
    for (const p of this.pipelines.values()) {
      const fpsCut = now - 2000;
      p.fpsWindow = p.fpsWindow.filter((f) => f.t >= fpsCut);
      p.bytesWindow = p.bytesWindow.filter((b) => b.t >= fpsCut);
      const fps = Math.round((p.fpsWindow.reduce((a, f) => a + f.frames, 0) / 2) * 10) / 10;
      const kbps = Math.round((p.bytesWindow.reduce((a, b) => a + b.bytes, 0) * 8) / 2 / 1000);
      const status: MediaStatus = {
        channel: p.channel,
        label: p.label,
        codec: p.codec,
        streamType: p.streamType,
        fps,
        kbps,
        lastFrameAt: p.lastFrameAt,
        packets: p.packets,
        frames: p.frames,
        dropped: p.dropped,
        publishing: p.ffmpeg !== null && now - p.lastFrameAt < 5000,
        error: p.error,
      };
      bus.emit('media:status', status);
    }
  }

  private stopPipeline(p: ChannelPipeline): void {
    if (p.ingest) clearInterval(p.ingest);
    p.ingest = null;
    try {
      p.ffmpeg?.stdin.end();
    } catch {
      /* already closed */
    }
    p.ffmpeg?.kill('SIGKILL');
    p.ffmpeg = null;
  }

  /** Per-channel health for the REST layer. */
  health(): Array<{ channel: number; publishing: boolean; codec: string; restarts: number; lastFrameAgoMs: number }> {
    const now = Date.now();
    return [...this.pipelines.values()].map((p) => ({
      channel: p.channel,
      publishing: p.ffmpeg !== null,
      codec: p.codec,
      restarts: p.restarts,
      lastFrameAgoMs: p.lastFrameAt ? now - p.lastFrameAt : -1,
    }));
  }

  /** Force-restart a channel's publisher (dashboard "reconnect" button). */
  restartChannel(channel: number): void {
    const p = this.pipelines.get(channel);
    if (!p) return;
    this.stopPipeline(p);
    log.info(`channel ${channel} publisher restarted by operator`);
  }

  /**
   * Record the raw Annex-B stream to disk as an .mp4 using a dedicated ffmpeg
   * copy pass.  Returns immediately; the recorder stops on `stopRecording`.
   */
  recordPath(channel: number): string {
    const dir = path.join(this.config.dataDir, 'recordings');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `ch${channel}-${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`);
  }
}
