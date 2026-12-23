import QRCode from 'qrcode';
import type { GatewayConfig } from '../config';
import type { PairingPayload } from '../state';
import type { NetworkManager } from '../net/networkManager';
import type { TunnelManager } from '../net/tunnelManager';
import { bus } from '../bus';
import { Logger } from '../util/logger';

const log = new Logger('pairing');

export interface SmsTemplates {
  tcpServer: string;
  apn: string;
  lowVoltage: string;
  info: string;
  reboot: string;
  stream: string;
}

/**
 * Builds the one-scan pairing payload + the ready-to-copy SMS strings the
 * bench technician sends to the T98 from their phone before the gateway can
 * ever talk to it.  Keeping both in one place means the dashboard and the
 * Android app never disagree about ports or paths.
 */
export class PairingService {
  constructor(
    private readonly config: GatewayConfig,
    private readonly network: NetworkManager,
    private readonly tunnel: TunnelManager,
  ) {}

  payload(hostOverride?: string): PairingPayload {
    const net = this.network.current;
    const host = hostOverride || net.publicHost || net.preferredIp || '127.0.0.1';
    const remoteHost = this.config.jt808PublicHost || this.tunnel.status.tcpEndpoint?.split(':')[0];
    const wsBase = `ws://${host}:${this.config.httpPort}/ws`;
    return {
      v: 1,
      name: `FleetCam Companion (${net.hostname || 'PC'})`,
      host,
      remoteHost,
      apiPort: this.config.httpPort,
      jt808Port: this.config.jt808Port,
      jt1078Port: this.config.jt1078Port,
      rtspPort: this.config.rtspPort,
      webrtcPort: this.config.webrtcPort,
      hlsPort: this.config.hlsPort,
      ws: wsBase,
      http: `http://${host}:${this.config.httpPort}`,
      streamFront: `http://${host}:${this.config.webrtcPort}/cam1`,
      streamCabin: `http://${host}:${this.config.webrtcPort}/cam2`,
      rtspFront: `rtsp://${host}:${this.config.rtspPort}/cam1`,
      rtspCabin: `rtsp://${host}:${this.config.rtspPort}/cam2`,
      hlsFront: `http://${host}:${this.config.hlsPort}/cam1/index.m3u8`,
      hlsCabin: `http://${host}:${this.config.hlsPort}/cam2/index.m3u8`,
      // The API key is deliberately embedded: the QR is shown on the
      // technician's own screen and scanned locally, never transmitted.
      apiKey: this.config.apiKey || undefined,
      mdnsService: '_fleetcam._tcp',
    };
  }

  /**
   * Compact wire form used only inside the QR code.  Every URL can be derived
   * from the host + ports, so we drop them: the resulting payload is ~120 bytes
   * (QR version 5 instead of 11) which scans in milliseconds even on a cheap
   * phone camera.  The Android client accepts both this form and the verbose
   * `/api/pairing` JSON.
   */
  compact(payload: PairingPayload): Record<string, unknown> {
    return {
      v: 1,
      n: payload.name,
      h: payload.host,
      x: payload.remoteHost,
      p: payload.apiPort,
      s: payload.jt808Port,
      m: payload.jt1078Port,
      w: payload.webrtcPort,
      r: payload.rtspPort,
      l: payload.hlsPort,
      k: payload.apiKey,
    };
  }

  async qrDataUrl(hostOverride?: string): Promise<{ payload: PairingPayload; dataUrl: string; ascii: string }> {
    const payload = this.payload(hostOverride);
    const json = JSON.stringify(this.compact(payload));
    const [dataUrl, ascii] = await Promise.all([
      QRCode.toDataURL(json, {
        errorCorrectionLevel: 'M',
        margin: 2,
        scale: 6,
        color: { dark: '#0b1220', light: '#ffffff' },
      }),
      QRCode.toString(json, { type: 'terminal', small: true, errorCorrectionLevel: 'M' }),
    ]);
    return { payload, dataUrl, ascii };
  }

  smsTemplates(hostOverride?: string): SmsTemplates {
    const payload = this.payload(hostOverride);
    const tcpHost = this.config.jt808PublicHost
      ? `${this.config.jt808PublicHost}:${this.config.jt808PublicPort}`
      : this.tunnel.status.tcpEndpoint ?? `${payload.host}:${this.config.jt808Port}`;
    const [host, port] = tcpHost.includes(':') ? tcpHost.split(':') : [tcpHost, String(this.config.jt808PublicPort)];
    return {
      tcpServer: `*TCP1#${host},${port}*`,
      apn: '*APN#internet*',
      lowVoltage: '*lowV#23.2*',
      info: '*getinfo#gprs*',
      reboot: '*reboot#1*',
      stream: '*video#1,1,0#stream*',
    };
  }

  refresh(): void {
    bus.emit('pairing', undefined);
    log.debug('pairing payload refreshed');
  }
}
