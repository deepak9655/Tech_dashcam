import type { GatewayConfig } from './config';
import type { GatewayState } from './state';
import type { Jt808Server } from './jt808Server';
import { bus } from './bus';
import { Logger } from './util/logger';
import {
  AVControl,
  CHANNEL_CABIN,
  CHANNEL_FRONT,
  MsgId,
  PARAM_IDS,
  PlaybackCommand,
  StreamDataType,
  StreamQuality,
  TerminalControlCommand,
  TextFlag,
  encodeControlRealtimeAV,
  encodeParamString,
  encodeParamU16,
  encodeParamU32,
  encodeParamsBody,
  encodePlaybackControl,
  encodePlaybackRequest,
  encodeStartRealtimeAV,
  encodeTerminalControl,
  encodeTextDispatch,
  type MediaResourceItem,
} from './protocol/jt808Parser';

const log = new Logger('commands');

export interface StartStreamOptions {
  channel: number;
  streamType?: number; // 0 main, 1 sub
  dataType?: number; // 0 AV, 1 video, 2 audio, 3 intercom
  /** Override the advertise host (tunnels / multi-NIC). */
  serverHost?: string;
}

/**
 * Single entry point for every control action — the REST API, WebSocket and
 * the Android client all land here so behaviour can never drift between them.
 */
export class CommandService {
  constructor(
    private readonly config: GatewayConfig,
    private readonly state: GatewayState,
    private readonly jt808: Jt808Server,
  ) {}

  private resolveTerminal(terminalId?: string): string {
    if (terminalId) return terminalId;
    const dev = this.state.primaryDevice();
    if (!dev) throw new Error('no registered device is online — power the dashcam or check the tunnel');
    return dev.terminalId;
  }

  private resolveMediaHost(explicit?: string): string {
    if (explicit) return explicit;
    return this.config.jt1078PublicHost || this.state.network.publicHost || this.state.network.preferredIp || '127.0.0.1';
  }

  // ------------------------------------------------------------------
  // Live video
  // ------------------------------------------------------------------

  startStream(opts: StartStreamOptions, terminalId?: string): { terminalId: string; command: string } {
    const id = this.resolveTerminal(terminalId);
    const body = encodeStartRealtimeAV({
      serverIp: this.resolveMediaHost(opts.serverHost),
      tcpPort: this.config.jt1078PublicPort,
      udpPort: this.config.jt1078PublicPort,
      channel: opts.channel,
      dataType: opts.dataType ?? StreamDataType.AV,
      streamType: opts.streamType ?? StreamQuality.Main,
    });
    this.jt808.send(id, MsgId.StartRealtimeAV, body);
    const dev = this.state.devices.get(id);
    if (dev) {
      dev.streamActive[opts.channel] = true;
      if (opts.dataType === StreamDataType.Intercom) dev.intercomActive = true;
    }
    bus.emit('device:changed', { terminalId: id });
    log.info(`start stream ch${opts.channel} (${opts.streamType === 1 ? 'sub' : 'main'}) for ${id}`);
    return { terminalId: id, command: `0x9101 ch${opts.channel}` };
  }

  startDualStream(terminalId?: string, quality: 'main' | 'sub' = 'main'): { terminalId: string } {
    const id = this.resolveTerminal(terminalId);
    const streamType = quality === 'sub' ? StreamQuality.Sub : StreamQuality.Main;
    this.startStream({ channel: CHANNEL_FRONT, streamType }, id);
    // Stagger the second request: some firmware drops the 2nd 0x9101 if it
    // arrives in the same TCP segment.
    setTimeout(() => {
      try {
        this.startStream({ channel: CHANNEL_CABIN, streamType }, id);
      } catch (err) {
        log.warn(`cabin stream failed: ${(err as Error).message}`);
      }
    }, 400);
    return { terminalId: id };
  }

  controlStream(
    action: 'stop' | 'pause' | 'resume' | 'switch',
    opts: { channel?: number; dataType?: number; quality?: 'main' | 'sub' } = {},
    terminalId?: string,
  ): { terminalId: string } {
    const id = this.resolveTerminal(terminalId);
    const channel = opts.channel ?? CHANNEL_FRONT;
    const command =
      action === 'stop'
        ? AVControl.Close
        : action === 'pause'
          ? AVControl.Pause
          : action === 'resume'
            ? AVControl.Resume
            : AVControl.SwitchStream;
    const body = encodeControlRealtimeAV({
      channel,
      command,
      streamType: opts.quality === 'sub' ? StreamQuality.Sub : StreamQuality.Main,
    });
    this.jt808.send(id, MsgId.ControlRealtimeAV, body);
    const dev = this.state.devices.get(id);
    if (dev && action === 'stop') dev.streamActive[channel] = false;
    bus.emit('device:changed', { terminalId: id });
    log.info(`${action} stream ch${channel} for ${id}`);
    return { terminalId: id };
  }

  /** Intercom: 0x9101 with dataType=3 opens a talk-back channel on ch1. */
  intercom(action: 'start' | 'stop', terminalId?: string): { terminalId: string } {
    const id = this.resolveTerminal(terminalId);
    if (action === 'start') {
      this.startStream({ channel: CHANNEL_FRONT, dataType: StreamDataType.Intercom, streamType: StreamQuality.Main }, id);
    } else {
      this.controlStream('stop', { channel: CHANNEL_FRONT }, id);
    }
    const dev = this.state.devices.get(id);
    if (dev) dev.intercomActive = action === 'start';
    return { terminalId: id };
  }

  // ------------------------------------------------------------------
  // Playback / SD card
  // ------------------------------------------------------------------

  async listResources(
    opts: { channel?: number; date?: string; start?: string; end?: string; alarmOnly?: boolean; mediaType?: number },
    terminalId?: string,
  ): Promise<{ terminalId: string; items: MediaResourceItem[] }> {
    const id = this.resolveTerminal(terminalId);
    const channel = opts.channel ?? CHANNEL_FRONT;
    const base = opts.date ? new Date(`${opts.date}T00:00:00`) : new Date();
    const start = opts.start ? new Date(opts.start) : new Date(base.setHours(0, 0, 0, 0));
    const end = opts.end ? new Date(opts.end) : new Date(new Date(start).setHours(23, 59, 59, 0));
    const items = await this.jt808.requestResourceList(id, {
      channel,
      start,
      end,
      mediaType: opts.mediaType ?? 0,
      alarmOnly: opts.alarmOnly ?? false,
    });
    this.state.setResources(id, channel, items);
    return { terminalId: id, items };
  }

  /** Start remote playback of a specific time window onto the MediaMTX path. */
  startPlayback(
    opts: { channel?: number; start: string; end: string; quality?: 'main' | 'sub'; speed?: number; serverHost?: string },
    terminalId?: string,
  ): { terminalId: string; path: string } {
    const id = this.resolveTerminal(terminalId);
    const channel = opts.channel ?? CHANNEL_FRONT;
    const body = encodePlaybackRequest({
      serverIp: this.resolveMediaHost(opts.serverHost),
      tcpPort: this.config.jt1078PublicPort,
      channel,
      dataType: 1, // playback by time
      streamType: opts.quality === 'sub' ? StreamQuality.Sub : StreamQuality.Main,
      startTime: new Date(opts.start),
      endTime: new Date(opts.end),
      speed: Math.round((opts.speed ?? 1) * 10),
    });
    this.jt808.send(id, MsgId.PlaybackRequest, body);
    log.info(`playback ${opts.start} → ${opts.end} ch${channel} for ${id}`);
    return { terminalId: id, path: `cam${channel}` };
  }

  playbackControl(
    opts: { channel?: number; action: 'play' | 'pause' | 'stop' | 'ff' | 'seek'; speed?: number; time?: string },
    terminalId?: string,
  ): { terminalId: string } {
    const id = this.resolveTerminal(terminalId);
    const channel = opts.channel ?? CHANNEL_FRONT;
    const command =
      opts.action === 'play'
        ? PlaybackCommand.Start
        : opts.action === 'pause'
          ? PlaybackCommand.Pause
          : opts.action === 'stop'
            ? PlaybackCommand.Stop
            : opts.action === 'ff'
              ? PlaybackCommand.FastForward
              : PlaybackCommand.Seek;
    const body = encodePlaybackControl({
      channel,
      command,
      speed: opts.speed,
      seekTime: opts.time ? new Date(opts.time) : undefined,
    });
    this.jt808.send(id, MsgId.PlaybackControl, body);
    return { terminalId: id };
  }

  // ------------------------------------------------------------------
  // Parameters / diagnostics
  // ------------------------------------------------------------------

  async writeParams(
    values: {
      apn?: string;
      apnUser?: string;
      apnPassword?: string;
      serverHost?: string;
      serverPort?: number;
      heartbeatInterval?: number;
      lowVoltage?: number;
    },
    terminalId?: string,
  ): Promise<{ terminalId: string; applied: string[] }> {
    const id = this.resolveTerminal(terminalId);
    const map = new Map<number, Buffer>();
    const applied: string[] = [];
    if (values.apn) {
      const [k, v] = encodeParamString(PARAM_IDS.apn, values.apn);
      map.set(k, v);
      applied.push('apn');
    }
    if (values.apnUser) {
      const [k, v] = encodeParamString(PARAM_IDS.apnUser, values.apnUser);
      map.set(k, v);
      applied.push('apnUser');
    }
    if (values.apnPassword) {
      const [k, v] = encodeParamString(PARAM_IDS.apnPassword, values.apnPassword);
      map.set(k, v);
      applied.push('apnPassword');
    }
    if (values.serverHost) {
      const [k, v] = encodeParamString(PARAM_IDS.mainServerHost, values.serverHost);
      map.set(k, v);
      applied.push('serverHost');
    }
    if (values.serverPort) {
      const [k, v] = encodeParamU32(PARAM_IDS.mainServerTcpPort, values.serverPort);
      map.set(k, v);
      applied.push('serverPort');
    }
    if (values.heartbeatInterval) {
      const [k, v] = encodeParamU32(PARAM_IDS.heartbeatInterval, values.heartbeatInterval);
      map.set(k, v);
      applied.push('heartbeatInterval');
    }
    if (values.lowVoltage !== undefined) {
      const [k, v] = encodeParamU16(PARAM_IDS.lowVoltageThreshold, Math.round(values.lowVoltage * 10));
      map.set(k, v);
      applied.push('lowVoltage');
    }
    if (!map.size) throw new Error('no parameter values supplied');
    this.jt808.send(id, MsgId.SetTerminalParams, encodeParamsBody(map));
    log.info(`params applied to ${id}: ${applied.join(', ')}`);
    return { terminalId: id, applied };
  }

  reboot(terminalId?: string): { terminalId: string } {
    const id = this.resolveTerminal(terminalId);
    this.jt808.send(id, MsgId.TerminalControl, encodeTerminalControl(TerminalControlCommand.Reboot));
    return { terminalId: id };
  }

  shutdown(terminalId?: string): { terminalId: string } {
    const id = this.resolveTerminal(terminalId);
    this.jt808.send(id, MsgId.TerminalControl, encodeTerminalControl(TerminalControlCommand.Shutdown));
    return { terminalId: id };
  }

  /** SD format = text dispatch of a vendor command + 0x8105 factory reset of media. */
  formatSd(terminalId?: string): { terminalId: string; note: string } {
    const id = this.resolveTerminal(terminalId);
    this.jt808.send(id, MsgId.TerminalControl, encodeTerminalControl(TerminalControlCommand.Reboot, 'FMT_SD'));
    this.jt808.send(id, MsgId.TextDispatch, encodeTextDispatch(TextFlag.TerminalDisplay, 'FMT_SD'));
    return {
      terminalId: id,
      note: 'Format request queued. The T98 formats the card on next boot; the card is unavailable for ~60s.',
    };
  }

  sendText(text: string, terminalId?: string, flag = TextFlag.TerminalDisplay | TextFlag.TerminalTTS): { terminalId: string } {
    const id = this.resolveTerminal(terminalId);
    this.jt808.send(id, MsgId.TextDispatch, encodeTextDispatch(flag, text));
    return { terminalId: id };
  }

  async diagnostics(terminalId?: string): Promise<Record<string, unknown>> {
    const id = this.resolveTerminal(terminalId);
    const params = await this.jt808.queryParams(id).catch(() => undefined);
    const dev = this.state.devices.get(id);
    return {
      terminalId: id,
      online: dev?.state === 'ONLINE',
      remoteAddress: dev?.remoteAddress,
      imei: dev?.imei,
      firmware: dev?.firmwareVersion,
      params: params ?? dev?.params ?? null,
      sd: { totalBytes: dev?.sdTotalBytes, freeBytes: dev?.sdFreeBytes },
      location: dev?.location ?? null,
      alarms: dev?.alarms.slice(0, 10) ?? [],
    };
  }
}
