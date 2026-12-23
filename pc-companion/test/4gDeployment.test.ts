import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copySidecars } from '../scripts/package';

test('packaged sidecars include the 4G runbook and original CSV command catalog', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetcam-4g-'));
  try {
    const sidecars = copySidecars(out, 'linux');
    assert.ok(sidecars.includes('gateway.env.example'));
    assert.ok(fs.existsSync(path.join(out, 'gateway.env.example')));
    assert.ok(sidecars.includes('docs/4g-onsite-server.md'));
    assert.ok(sidecars.includes('docs/vendor/EH15-sms-command-catalog.csv'));
    assert.ok(fs.existsSync(path.join(out, 'docs', '4g-onsite-server.md')));
    const csv = fs.readFileSync(path.join(out, 'docs', 'vendor', 'EH15-sms-command-catalog.csv'), 'utf8');
    assert.match(csv, /Command Name,Command,Format,Example,Reply/);
    assert.match(csv, /TCP1#120\.78\.205\.178,7788/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
