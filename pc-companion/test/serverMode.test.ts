import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config';
import { NetworkManager } from '../src/net/networkManager';
import { TunnelManager } from '../src/net/tunnelManager';
import { PairingService } from '../src/pairing/pairingService';

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const old = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    old.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('headless server mode keeps the management API private and disables LAN discovery', () => {
  withEnv({ FLEETCAM_SERVER_MODE: '1', HTTP_HOST: undefined, MDNS_ADVERTISE: undefined }, () => {
    const config = loadConfig();
    assert.equal(config.serverMode, true);
    assert.equal(config.httpHost, '127.0.0.1');
    assert.equal(config.advertise, false);
    assert.equal(config.jt808Port, 7808);
    assert.equal(config.jt1078Port, 7107);
  });
});

test('desktop mode retains current LAN dashboard/discovery defaults', () => {
  withEnv({ FLEETCAM_SERVER_MODE: undefined, HTTP_HOST: undefined, MDNS_ADVERTISE: undefined }, () => {
    const config = loadConfig();
    assert.equal(config.serverMode, false);
    assert.equal(config.httpHost, '0.0.0.0');
    assert.equal(config.advertise, true);
  });
});

test('server-mode HTTP bind can be explicitly overridden', () => {
  withEnv({ FLEETCAM_SERVER_MODE: '1', HTTP_HOST: '0.0.0.0' }, () => {
    assert.equal(loadConfig().httpHost, '0.0.0.0');
  });
});

test('pairing SMS uses the configured public 808 tunnel host and port', () => {
  const config = loadConfig({ jt808PublicHost: 'relay.example.net', jt808PublicPort: 24567 });
  const network = new NetworkManager({
    serviceName: 'FleetCam', apiPort: config.httpPort, jt808Port: config.jt808Port,
    jt1078Port: config.jt1078Port, webrtcPort: config.webrtcPort, advertise: false,
  });
  const tunnel = new TunnelManager(config);
  const pairing = new PairingService(config, network, tunnel);
  assert.equal(pairing.smsTemplates().tcpServer, '*TCP1#relay.example.net,24567*');
});

test('4G runbook clearly separates SMS destination from network reachability', () => {
  const doc = fs.readFileSync(path.resolve(__dirname, '../docs/4g-onsite-server.md'), 'utf8');
  assert.match(doc, /TCP1#host,port/);
  assert.match(doc, /CGNAT/);
  assert.match(doc, /does \*\*not\*\* tunnel video/);
  assert.match(doc, /CSV conversion of an XLSX/);
});
