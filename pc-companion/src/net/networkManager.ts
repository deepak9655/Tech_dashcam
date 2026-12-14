import dns from 'node:dns';
import os from 'node:os';
import type { NetworkAddress, NetworkSnapshot } from '../state';
import { bus } from '../bus';
import { Logger } from '../util/logger';

const log = new Logger('net');

const VIRTUAL_HINTS = ['vethernet', 'vmware', 'virtualbox', 'hyper-v', 'loopback', 'docker', 'wsl', 'tailscale', 'zerotier'];
const WIFI_HINTS = ['wi-fi', 'wifi', 'wlan', 'wireless'];
const CELLULAR_HINTS = ['cellular', 'mobile', 'wwan', 'lte', '4g', '5g'];

export interface Ipv4Info extends NetworkAddress {
  family: 'IPv4';
  isWifi: boolean;
  isCellular: boolean;
}

function macFor(iface: string): string {
  const nets = os.networkInterfaces();
  const entry = nets[iface]?.find((n) => !n.internal && n.mac && n.mac !== '00:00:00:00:00:00');
  return entry?.mac ?? '';
}

/** All usable IPv4 addresses, Wi-Fi/hotspot first, then Ethernet, then virtual. */
export function listIpv4(): Ipv4Info[] {
  const nets = os.networkInterfaces();
  const out: Ipv4Info[] = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const lower = name.toLowerCase();
      const virtual = VIRTUAL_HINTS.some((h) => lower.includes(h));
      const isWifi = WIFI_HINTS.some((h) => lower.includes(h));
      const isCellular = CELLULAR_HINTS.some((h) => lower.includes(h));
      const prefix = a.cidr ? Number(a.cidr.split('/')[1]) : 24;
      out.push({
        iface: name,
        address: a.address,
        netmask: a.netmask,
        cidr: a.cidr ?? null,
        mac: macFor(name),
        virtual,
        family: 'IPv4',
        isWifi,
        isCellular,
        // prefix is retained inside cidr; keep the score helper local
      } as Ipv4Info);
      void prefix;
    }
  }
  const score = (a: Ipv4Info) => {
    if (a.virtual) return 30;
    if (a.address.startsWith('169.254.')) return 40; // link-local APIPA
    if (a.isWifi || a.isCellular) return 0;
    if (a.address.startsWith('192.168.')) return 1;
    if (a.address.startsWith('10.')) return 2;
    if (a.address.startsWith('172.')) return 3;
    return 5;
  };
  return out.sort((a, b) => score(a) - score(b) || a.address.localeCompare(b.address));
}

/**
 * Detect the LAN IP the dashcam should dial.  When a phone hotspot is in play
 * the PC is usually 192.168.43.x / 192.168.137.x, which the Wi-Fi-first sort
 * already favours.  `PUBLIC_HOST` always wins so 4G tunnel setups work.
 */
export function preferredIp(publicHost?: string): string | null {
  if (publicHost) return publicHost;
  const all = listIpv4();
  return all[0]?.address ?? null;
}

export function sameSubnet(a: string, b: string, netmask = '255.255.255.0'): boolean {
  const toInt = (s: string) => s.split('.').reduce((acc, o) => (acc << 8) + (parseInt(o, 10) & 0xff), 0) >>> 0;
  const mask = toInt(netmask);
  return (toInt(a) & mask) === (toInt(b) & mask);
}

export class NetworkManager {
  private mdns: import('bonjour-service').Bonjour | null = null;
  private published: string[] = [];
  private snapshot: NetworkSnapshot;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly opts: {
      serviceName: string;
      apiPort: number;
      jt808Port: number;
      jt1078Port: number;
      webrtcPort: number;
      publicHost?: string;
      advertise: boolean;
    },
  ) {
    this.snapshot = {
      addresses: [],
      hostname: os.hostname(),
      platform: process.platform,
      preferredIp: null,
      mdnsName: null,
      publicHost: opts.publicHost || null,
    };
    this.refresh();
  }

  get current(): NetworkSnapshot {
    return this.snapshot;
  }

  refresh(): NetworkSnapshot {
    const addrs = listIpv4();
    const prev = this.snapshot.preferredIp;
    this.snapshot = {
      addresses: addrs.map(({ family: _f, isWifi: _w, isCellular: _c, ...rest }) => rest),
      hostname: os.hostname(),
      platform: process.platform,
      preferredIp: preferredIp(this.opts.publicHost),
      mdnsName: `${this.opts.serviceName}.local`,
      publicHost: this.opts.publicHost || null,
    };
    if (this.snapshot.preferredIp !== prev) {
      log.info(`preferred LAN address: ${this.snapshot.preferredIp ?? 'none'}`);
      bus.emit('network:changed', undefined);
    }
    return this.snapshot;
  }

  start(): void {
    if (this.timer) return;
    // Re-scan every 15s so plugging into a new hotspot is picked up automatically.
    this.timer = setInterval(() => this.refresh(), 15_000);
    this.timer.unref();
    if (this.opts.advertise) this.advertiseMdns();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unpublishMdns();
    this.mdns?.destroy();
    this.mdns = null;
  }

  private async advertiseMdns(): Promise<void> {
    try {
      const { Bonjour } = await import('bonjour-service');
      this.mdns = new Bonjour();
      this.unpublishMdns();
      for (const addr of listIpv4().slice(0, 3)) {
        const service = this.mdns.publish({
          name: `${this.opts.serviceName} (${addr.iface})`,
          type: 'fleetcam',
          port: this.opts.apiPort,
          host: os.hostname(),
          txt: {
            v: '1',
            api: String(this.opts.apiPort),
            jt808: String(this.opts.jt808Port),
            jt1078: String(this.opts.jt1078Port),
            webrtc: String(this.opts.webrtcPort),
            ip: addr.address,
            path: '/api/pairing',
          },
        });
        // bonjour-service types `up` loosely; the handler just logs for the UI.
        (service as unknown as { on: (ev: string, cb: () => void) => void }).on('up', () =>
          log.info(`mDNS advertised _fleetcam._tcp on ${addr.address}`),
        );
        this.published.push(`${this.opts.serviceName} (${addr.iface})`);
      }
      log.info(`mDNS advertising ${this.opts.serviceName}._fleetcam._tcp on ${this.published.length} interface(s)`);
    } catch (err) {
      log.warn(`mDNS advertisement unavailable: ${(err as Error).message}`);
    }
  }

  private unpublishMdns(): void {
    const anyMdns = this.mdns as unknown as { unpublishAll?: (cb?: () => void) => void } | null;
    anyMdns?.unpublishAll?.();
    this.published = [];
  }

  /** Reverse DNS of the machine, shown on the setup card when available. */
  async hostnameFqdn(): Promise<string | null> {
    try {
      const host = os.hostname();
      const rows = await dns.promises.lookup(host, { family: 4 });
      return rows.address ? `${host} (${rows.address})` : null;
    } catch {
      return null;
    }
  }
}
