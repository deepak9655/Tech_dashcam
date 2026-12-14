import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Reader, Writer, xorChecksum } from '../src/protocol/binary';
import {
  ChecksumError,
  FrameSplitter,
  MsgId,
  decodeLocationReport,
  decodeParamsBody,
  decodeRegister,
  decodeResourceList,
  decodeResourceListQuery,
  encodeControlRealtimeAV,
  encodeFrame,
  encodeLocationReport,
  encodeParamsBody,
  encodeRegisterReply,
  encodeResourceList,
  encodeResourceListQuery,
  encodeStartRealtimeAV,
  decodeStartRealtimeAV,
  parseFrame,
  escape,
  unescape,
} from '../src/protocol/jt808Parser';
import { bcdToString, decodeJtTime, encodeJtTime, normalizeTerminalId, stringToBcd } from '../src/protocol/bcd';
import { Jt1078Demuxer, Subpackage, toAnnexB, splitAnnexB, sniffCodec, isKeyframe } from '../src/protocol/jt1078Demuxer';
import { buildAudioPacket, buildHevcKeyframe, buildHevcPFrame, buildVideoPacket } from '../src/tools/deviceSimulator';

const TID = '866402080570';

test('BCD round-trip', () => {
  assert.equal(bcdToString(stringToBcd('866402080570')), '866402080570');
  assert.equal(stringToBcd('12345').toString('hex'), '12345f');
  // 15-digit IMEI on the label -> 12 digits on the wire
  assert.equal(normalizeTerminalId('866402080570493'), '866402080570');
  assert.equal(normalizeTerminalId('1234'), '000000001234');
});

test('JT time is Beijing time and round-trips', () => {
  const d = new Date('2026-12-13T08:15:30Z');
  const enc = encodeJtTime(d);
  // 08:15:30Z = 16:15:30 in UTC+8
  assert.equal(enc.toString('hex'), '261213161530');
  assert.equal(decodeJtTime(enc).toISOString(), d.toISOString());
});

test('escape / unescape handles 0x7E and 0x7D', () => {
  const raw = Buffer.from([0x7e, 0x7d, 0x01, 0x02, 0x7d, 0x02, 0x7e]);
  const esc = escape(raw);
  assert.ok(!esc.includes(0x7e));
  assert.deepEqual(unescape(esc), raw);
});

test('checksum verified and tampering rejected', () => {
  const body = new Writer().u16(1).u16(0x0200).u8(0).toBuffer();
  const frame = encodeFrame({ msgId: MsgId.PlatformGeneralReply, terminalId: TID, msgSeq: 7, body });
  assert.equal(frame[0], 0x7e);
  assert.equal(frame[frame.length - 1], 0x7e);
  const inner = frame.subarray(1, frame.length - 1);
  const parsed = parseFrame(inner);
  assert.equal(parsed.header.msgId, MsgId.PlatformGeneralReply);
  assert.equal(parsed.header.msgSeq, 7);
  assert.deepEqual(parsed.body, body);
  assert.equal(inner[inner.length - 1], xorChecksum(inner.subarray(0, inner.length - 1)));

  const corrupted = Buffer.from(inner);
  corrupted[5] = (corrupted[5]! ^ 0xff) & 0xff;
  assert.throws(() => parseFrame(corrupted), ChecksumError);
});

test('frames containing 0x7E / 0x7D in the body survive escaping', () => {
  // A 0x0200 body with literal 7E and 7D bytes — exactly what GPS coordinates
  // produce, and the historical cause of spurious checksum failures.
  const body = Buffer.from([0x7e, 0x7d, 0x00, 0x7e, 0x7d, 0x02, 0x7e, 0x7d, 0x01]);
  const frame = encodeFrame({ msgId: MsgId.LocationReport, terminalId: TID, msgSeq: 11, body });
  // The wire form must not contain unescaped 0x7E between the flags.
  const inner = frame.subarray(1, frame.length - 1);
  let bareFlags = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === 0x7e) bareFlags++;
    if (inner[i] === 0x7d) i++;
  }
  assert.equal(bareFlags, 0, 'payload 0x7E must be escaped');

  const splitter = new FrameSplitter();
  const [parsedFrame] = splitter.push(frame);
  assert.ok(parsedFrame);
  const parsed = parseFrame(parsedFrame!);
  assert.equal(parsed.header.msgSeq, 11);
  assert.deepEqual(parsed.body, body);

  // Feed the same bytes split at every possible offset: the framer must always
  // recover exactly one frame with the identical body.
  for (let cut = 1; cut < frame.length; cut++) {
    const s2 = new FrameSplitter();
    const out = [...s2.push(frame.subarray(0, cut)), ...s2.push(frame.subarray(cut))];
    assert.equal(out.length, 1, `split at ${cut} produced ${out.length} frames`);
    assert.deepEqual(parseFrame(out[0]!).body, body, `split at ${cut} corrupted the body`);
  }
});

test('framer recovers two frames from one chunk plus a leftover', () => {
  const f1 = encodeFrame({ msgId: MsgId.Heartbeat, terminalId: TID, msgSeq: 1, body: Buffer.alloc(0) });
  const f2 = encodeFrame({ msgId: MsgId.Heartbeat, terminalId: TID, msgSeq: 2, body: Buffer.alloc(0) });
  const splitter = new FrameSplitter();
  const first = splitter.push(Buffer.concat([f1, f2, f1.subarray(0, 6)]));
  assert.equal(first.length, 2);
  const rest = splitter.push(f1.subarray(6));
  assert.equal(rest.length, 1);
  assert.equal(parseFrame(rest[0]!).header.msgSeq, 1);
});

test('register body decodes model / manufacturer / plate', () => {
  const body = new Writer()
    .u16(32).u16(3201)
    .string('BSJKJ')
    .string('T98-4G'.padEnd(20, '\0'))
    .string('T98N-AI', 'latin1')
    .u8(2)
    .string('SU32A9999'.padEnd(20, '\0'))
    .toBuffer();
  const info = decodeRegister(body);
  assert.equal(info.provinceId, 32);
  assert.equal(info.manufacturerId, 'BSJKJ');
  assert.equal(info.terminalModel, 'T98-4G');
  assert.equal(info.plate, 'SU32A9999');
});

test('0x8100 register reply carries result + token', () => {
  const reply = encodeRegisterReply(42, 0, 'ABCDEF0123456789');
  const r = new Reader(reply);
  assert.equal(r.u16(), 42);
  assert.equal(r.u8(), 0);
  assert.equal(reply.subarray(3).toString('latin1'), 'ABCDEF0123456789');
});

test('0x0200 location report decodes GPS, speed, ACC and alarm bits', () => {
  const body = encodeLocationReport({
    alarm: (1 << 11) | (1 << 9), // SD fault + video loss
    status: 1 | (1 << 1) | (1 << 8), // ACC on, positioned, running
    latitude: 13.0827,
    longitude: 80.2707,
    altitude: 12,
    speedKmh: 42.7,
    heading: 271,
    time: new Date('2026-12-13T09:00:00Z'),
    mileageKm: 12345.6,
  });
  const loc = decodeLocationReport(body);
  assert.equal(loc.latitude, 13.0827);
  assert.equal(loc.longitude, 80.2707);
  assert.equal(loc.speedKmh, 42.7);
  assert.equal(loc.heading, 271);
  assert.equal(loc.altitude, 12);
  assert.equal(loc.statusFlags.accOn, true);
  assert.equal(loc.statusFlags.positioned, true);
  assert.equal(loc.alarmFlags.mediaStorageFault, true);
  assert.equal(loc.alarmFlags.videoLoss, true);
  assert.equal(loc.alarmFlags.cameraOcclusion, false);
  assert.equal(loc.time.toISOString(), '2026-12-13T09:00:00.000Z');
  assert.equal(loc.mileageKm, 12345.6);
});

test('southern/western hemispheres negate coordinates', () => {
  const body = encodeLocationReport({
    alarm: 0,
    status: (1 << 2) | (1 << 3), // south + west
    latitude: 33.86,
    longitude: 151.2,
    altitude: 5,
    speedKmh: 0,
    heading: 0,
    time: new Date(),
  });
  const loc = decodeLocationReport(body);
  assert.equal(loc.latitude, -33.86);
  assert.equal(loc.longitude, -151.2);
});

test('0x9101 start-AV round-trips', () => {
  const body = encodeStartRealtimeAV({ serverIp: '192.168.1.20', tcpPort: 7107, udpPort: 7107, channel: 2, dataType: 3, streamType: 1 });
  const back = decodeStartRealtimeAV(body);
  assert.equal(back.serverIp, '192.168.1.20');
  assert.equal(back.tcpPort, 7107);
  assert.equal(back.channel, 2);
  assert.equal(back.dataType, 3);
  assert.equal(back.streamType, 1);
});

test('0x9102 control encodes channel/command/stream', () => {
  const body = encodeControlRealtimeAV({ channel: 1, command: 1, streamType: 0 });
  assert.deepEqual([...body], [1, 1, 0]);
});

test('0x9205 query and 0x1205 reply round-trip', () => {
  const start = new Date('2026-12-13T00:00:00Z');
  const end = new Date('2026-12-13T23:59:59Z');
  const q = encodeResourceListQuery({ channel: 2, startTime: start, endTime: end, alarmFlag: 1, mediaType: 0, streamType: 0, memoryType: 0 });
  const back = decodeResourceListQuery(q);
  assert.equal(back.channel, 2);
  assert.equal(back.alarmFlag, 1);
  assert.equal(back.startTime.toISOString(), start.toISOString());

  const items = [
    { channel: 1, startTime: start, endTime: end, alarmFlag: 0, mediaType: 0, streamType: 0, memoryType: 1, fileSizeBytes: 52_000_000 },
    { channel: 1, startTime: end, endTime: end, alarmFlag: 4, mediaType: 1, streamType: 0, memoryType: 1, fileSizeBytes: 1_000 },
  ];
  const decoded = decodeResourceList(encodeResourceList(9, items));
  assert.equal(decoded.seq, 9);
  assert.equal(decoded.total, 2);
  assert.equal(decoded.items[0]!.fileSizeBytes, 52_000_000);
  assert.equal(decoded.items[1]!.alarmFlag, 4);
});

test('parameter TLV body round-trips', () => {
  const map = new Map<number, Buffer>([
    [0x0011, Buffer.from('internet')],
    [0x0019, new Writer().u32(7808).toBuffer()],
    [0x00e0, new Writer().u16(232).toBuffer()],
  ]);
  const decoded = decodeParamsBody(encodeParamsBody(map));
  assert.equal(decoded.size, 3);
  assert.equal(decoded.get(0x0011)!.toString(), 'internet');
  assert.equal(decoded.get(0x0019)!.readUInt32BE(0), 7808);
});

// ---------------------------------------------------------------------------
// JT/T 1078
// ---------------------------------------------------------------------------

test('1078 video packet header parses', () => {
  const packet = buildVideoPacket({ channel: 2, sequence: 33, timestamp: 1320, payload: buildHevcKeyframe(2, 1), subpackage: 0, keyframe: true });
  const demuxer = new Jt1078Demuxer();
  const frames = demuxer.push(packet);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.kind, 'video');
  assert.equal(frames[0]!.channel, 2);
  assert.equal(frames[0]!.sequence, 33);
  assert.equal(demuxer.packets, 1);
});

test('1078 fragments are reassembled (first/middle/last)', () => {
  const payload = Buffer.concat([new Uint8Array([0, 0, 0, 1, 0x26, 0x01]), Buffer.alloc(20_000, 0xab)]);
  const parts = [payload.subarray(0, 8000), payload.subarray(8000, 16000), payload.subarray(16000)];
  const demuxer = new Jt1078Demuxer();
  const out: ReturnType<Jt1078Demuxer['push']> = [];
  [Subpackage.First, Subpackage.Middle, Subpackage.Last].forEach((sub, i) => {
    out.push(...demuxer.push(buildVideoPacket({ channel: 1, sequence: 1, timestamp: 100, payload: parts[i]!, subpackage: sub as 1 | 3 | 2, keyframe: true })));
  });
  const frames = out.flat();
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.payload.length, payload.length);
});

test('1078 packets split across TCP reads are buffered', () => {
  const packet = buildVideoPacket({ channel: 1, sequence: 5, timestamp: 500, payload: buildHevcPFrame(1, 5), subpackage: 0, keyframe: false });
  const demuxer = new Jt1078Demuxer();
  const half = Math.floor(packet.length / 2);
  assert.equal(demuxer.push(packet.subarray(0, half)).length, 0);
  assert.equal(demuxer.push(packet.subarray(half)).length, 1);
});

test('demuxer resyncs after garbage bytes', () => {
  const packet = buildVideoPacket({ channel: 1, sequence: 6, timestamp: 600, payload: buildHevcKeyframe(1, 6), subpackage: 0, keyframe: true });
  const demuxer = new Jt1078Demuxer();
  const frames = demuxer.push(Buffer.concat([Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00]), packet]));
  assert.equal(frames.length, 1);
  assert.ok(demuxer.dropped > 0);
});

test('interleaved channels stay separated', () => {
  const demuxer = new Jt1078Demuxer();
  const a = buildVideoPacket({ channel: 1, sequence: 1, timestamp: 1, payload: buildHevcKeyframe(1, 1), subpackage: 0, keyframe: true });
  const b = buildVideoPacket({ channel: 2, sequence: 1, timestamp: 1, payload: buildHevcKeyframe(2, 1), subpackage: 0, keyframe: true });
  const frames = demuxer.push(Buffer.concat([a, b, a]));
  assert.equal(frames.length, 3);
  assert.equal(frames[0]!.channel, 1);
  assert.equal(frames[1]!.channel, 2);
});

test('audio packet demuxes as G.711A', () => {
  const demuxer = new Jt1078Demuxer();
  const frameSet = demuxer.push(buildAudioPacket(1, 10, Buffer.alloc(320, 0xd5), 200));
  assert.equal(frameSet.length, 1);
  assert.equal(frameSet[0]!.kind, 'audio');
  assert.equal(frameSet[0]!.payload.length, 320);
});

test('Annex-B helpers: prefix, split, codec sniff, keyframe', () => {
  const raw = Buffer.from([0x26, 0x01, 0xaf, 0x12]);
  assert.deepEqual(toAnnexB(raw), Buffer.concat([Buffer.from([0, 0, 0, 1]), raw]));
  assert.deepEqual(toAnnexB(Buffer.concat([Buffer.from([0, 0, 0, 1]), raw])), Buffer.concat([Buffer.from([0, 0, 0, 1]), raw]));

  const kf = buildHevcKeyframe(1, 1);
  const nals = splitAnnexB(kf);
  assert.equal(nals.length, 4); // VPS, SPS, PPS, IDR
  assert.equal(sniffCodec(nals), 'h265');
  assert.equal(isKeyframe(nals[3]!, 'h265'), true);
  assert.equal(isKeyframe(splitAnnexB(buildHevcPFrame(1, 2))[0]!, 'h265'), false);
});

// --- regression: 32-bit writer range --------------------------------------
test('Writer.u32 rejects values that do not fit 32 bits', () => {
  // A "64 GB in bytes" literal used to wrap to 0 and the SD card showed empty.
  assert.throws(() => new Writer().u32(64 * 1024 * 1024 * 1024), RangeError);
  assert.throws(() => new Writer().u32(-1), RangeError);
  assert.throws(() => new Writer().u32(1.5), RangeError);
  assert.equal(new Writer().u32(0xffffffff).toBuffer().length, 4);
  assert.equal(new Writer().u32(0).toBuffer().readUInt32BE(0), 0);
});

test('JT/T 808 0x0107 storage fields are megabytes and survive the round trip', () => {
  // 64 GB card -> 65536 MB, which the attribute walker must publish as 64 GiB.
  const mb = 64 * 1024;
  const encoded = new Writer().u8(0x04).u8(4).u32(mb).toBuffer();
  assert.equal(encoded.length, 6);
  assert.equal(encoded.readUInt32BE(2), 65536);
  // bytes = MB * 1024 * 1024, safely inside Number.MAX_SAFE_INTEGER
  const bytes = encoded.readUInt32BE(2) * 1024 * 1024;
  assert.equal(bytes, 68719476736);
  assert.ok(Number.isSafeInteger(bytes));
});
