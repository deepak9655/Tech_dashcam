# FleetCam Studio — PC Companion Gateway

Local, zero-cloud server for the **BSJ T98 4G dual-channel dashcam**. It speaks
**JT/T 808** (telematics + device control) and **JT/T 1078-2016** (live video /
playback) so the camera can be tested, configured and streamed entirely from a
technician's Windows laptop — no vendor cloud, no SIM data to a third party.

```
Dashcam (4G / Wi-Fi) ──► :7808 JT/T 808  ──► gateway ──► dashboard (REST+WS)
        │                                     │
        └────────────────► :7107 JT/T 1078  ──┴─► ffmpeg ─► MediaMTX ─► WebRTC / RTSP / HLS ─► PC + Android
```

---

## Quick start

```bash
cd pc-companion
npm install
npm run setup          # downloads MediaMTX + ffmpeg into ./bin (Windows/Linux/macOS)
npm start              # or: npm run dev
```

Open <http://localhost:3000>. The banner printed on startup lists every endpoint
you need:

```
Dashboard   http://localhost:3000
LAN         http://192.168.43.5:3000
JT/T 808    0.0.0.0:7808   (dashcam control + telemetry)
JT/T 1078   0.0.0.0:7107   (RTP-over-TCP media in)
RTSP        rtsp://192.168.43.5:8554/cam1  ·  /cam2
WebRTC      http://192.168.43.5:8889/cam1  ·  /cam2
SMS setup   *TCP1#192.168.43.5,7808*
```

### Point the dashcam at the PC

Two ways, both on the dashboard's **One-Click Setup** card:

1. **SMS (cold device)** — send `*TCP1#<PC_IP>,7808*` to the dashcam's SIM, then
   `*APN#<apn>*` if the SIM is new. The T98 reboots and dials in.
2. **Over TCP (already online)** — *Device settings → Apply over TCP* writes APN /
   server host / port / heartbeat via `0x8103`. No SMS credits used.

Then hit **Start stream**. The dashboard sends `0x9101` for channel 1 (front
1080p) and channel 2 (cabin 720p IR); the camera opens the 1078 socket and video
appears in both tiles.

### Bench-test without hardware

```bash
npm run simulator                              # full dual-channel device
npm run simulator -- --noise sd,video,lowv      # raise alarms
npm run simulator -- --no-media                 # signalling only
```

The simulator registers, authenticates, reports GPS, answers parameter queries,
serves a clip list and pushes real 1078 packets with synthetic H.265 NAL units.

---

## Architecture

| File | Responsibility |
| --- | --- |
| `src/protocol/jt808Parser.ts` | 0x7E framing, 0x7D escaping, XOR checksum, subpackage reassembly, every body codec (`0x0100/0x0102/0x0200/0x8103/0x1205/0x9101/0x9201/...`) |
| `src/protocol/jt1078Demuxer.ts` | RTP-over-TCP magic sync, 30/26-byte headers, First/Middle/Last reassembly, Annex-B normalisation, H.264/H.265 sniffing |
| `src/protocol/bcd.ts` | Terminal-id BCD + JT timestamps (Beijing time, UTC+8) |
| `src/jt808Server.ts` | Device lifecycle (`REGISTERED → AUTHENTICATED → ONLINE`), command queue, reply correlation |
| `src/jt1078Server.ts` | Media listener, per-socket demuxers, frame fan-out |
| `src/media/mediaBridge.ts` | ffmpeg `-c copy` publishers into MediaMTX (keyframe-gated, exponential backoff) |
| `src/media/mediamtxManager.ts` | Generates `mediamtx.yml` (RTSP 8554, WebRTC 8889, HLS 8888, API 9997) and supervises the binary |
| `src/media/recorder.ts` | Fragmented-MP4 capture + JPEG snapshots |
| `src/commands.ts` | One place where API/UI/Android actions become 808 messages |
| `src/http/api.ts` + `src/http/wsHub.ts` | REST + WebSocket surface |
| `src/pairing/pairingService.ts` | Pairing QR (compact payload) and SMS templates |
| `src/net/networkManager.ts` | IPv4 detection, mDNS `_fleetcam._tcp` advertisement |
| `src/net/tunnelManager.ts` | playit / ngrok / cloudflared wrapper for 4G-CGNAT testing |
| `public/index.html` | The dashboard (vanilla ES2020, no build step) |

### Protocol notes worth knowing

* **Escaping.** `FrameSplitter` must skip `0x7D` escape pairs when looking for the
  closing `0x7E`, and must **unescape** before checksumming. Getting this wrong
  breaks only the frames whose GPS bytes happen to contain `0x7E`/`0x7D` — a
  classic intermittent 808 bug (there is a regression test for it).
* **Terminal id.** The label prints a 15-digit IMEI; the 6-byte BCD header field
  carries the leading 12 digits. Both are kept and shown.
* **Subpackages.** Video frames >8 KB arrive fragmented; `Jt1078Demuxer` keys
  fragments by `channel:streamType:kind` so front and cabin never interleave.
* **Latency.** `-fflags nobuffer -flags low_delay -probesize 32 -muxdelay 0.05`
  plus MediaMTX LL-HLS keep glass-to-glass under ~500 ms on a healthy 4G link.
* **SD capacity is in megabytes.** `0x0107` reports total/free as 32-bit **MB**.
  Writing a byte count overflows: `64 * 1024 * 1024 * 1024` wraps to `0` and the
  dashboard shows an empty card. `Writer.u32()` now throws `RangeError` rather
  than truncating, and the attribute walker tolerates firmware that does report
  bytes (`> 10_000_000` is treated as bytes, otherwise MB).
* **Never `throw` from a timer.** `send()` throws when the device has vanished.
  Called from a `setTimeout` callback that exception is unhandled and takes down
  the whole gateway, so the session-priming probe is wrapped in an async helper
  and a `connections.has()` guard. This is how a camera dropping at the 1.5 s
  post-auth mark used to crash the PC app.

---

## Configuration (`.env`)

```ini
HTTP_PORT=3000
JT808_PORT=7808
JT1078_PORT=7107
RTSP_PORT=8554
WEBRTC_PORT=8889
HLS_PORT=8888
API_KEY=                # empty = open LAN bench mode; set it to require X-Api-Key
AUTH_TOKEN=             # 808 auth token; random per boot if unset
PUBLIC_HOST=            # tunnel domain, advertised to the camera instead of LAN IP
MDNS_ADVERTISE=1
TUNNEL_MODE=none        # none | playit | ngrok | cloudflared
TUNNEL_COMMAND=         # overrides the built-in command line
HEARTBEAT_TIMEOUT_MS=180000
MEDIA_PASSTHROUGH=0     # 1 = push raw RTP instead of remuxing to Annex-B
```

### 4G tunnel (CGNAT)

```bash
TUNNEL_MODE=playit npm start          # or ngrok / cloudflared
```

The tunnel's TCP endpoint replaces the LAN IP in the SMS template and the pairing
QR automatically. The provider CLI must be on `PATH`.

---

## API surface

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/snapshot` | Full state (devices, media, packets, logs, stats) |
| GET | `/api/pairing` | Pairing payload + QR data URL + SMS templates |
| GET | `/api/pairing/qr.png` | QR image |
| GET | `/api/network` | IPv4 interfaces, mDNS, tunnel |
| GET | `/api/devices` | Device sessions + 808/1078 sockets |
| GET | `/api/telemetry` | Latest `0x0200` decode |
| POST | `/api/stream/start` | `0x9101` for both channels (`quality: main\|sub`) |
| POST | `/api/stream/control` | `0x9102` stop / pause / resume / switch |
| POST | `/api/intercom` | Talk-back channel |
| GET | `/api/resources?channel=&date=` | `0x9205` → `0x1205` clip list |
| POST | `/api/playback/start` · `/control` | `0x9201` / `0x9202` |
| GET/POST | `/api/params/:id` · `/api/params` | `0x8104` / `0x8103` |
| POST | `/api/device/reboot` · `/format-sd` · `/text` | `0x8105` / `0x8300` |
| GET | `/api/diagnostics` | Params + SD + alarms in one call |
| GET | `/api/media/health` | MediaMTX paths + bridge health |
| POST | `/api/recordings/start` · `/stop` | MP4 capture to `data/recordings` |
| POST | `/api/snapshot` | JPEG from the last keyframe |
| GET/POST | `/api/tunnel/start` · `/stop` | 4G tunnel control |
| POST | `/api/raw/send` | Bench escape hatch: hand-crafted 808 body |
| WS | `/ws` | Snapshot + telemetry/alarms/media/packets + `command` envelopes |

WebSocket command envelope (shared with the Android client):

```json
{ "type": "command", "id": "abc", "action": "resources.list",
  "payload": { "channel": 1, "date": "2026-12-13" } }
```

Replies are `{ "type": "ack", "id": "abc", "data": {...} }` or
`{ "type": "error", "id": "abc", "message": "..." }`.

---

## Tests

```bash
npm test      # 23 protocol unit tests (framing, escaping, checksums, codecs, 1078, u32 range)
npm run smoke # 33-check end-to-end run against a live gateway + simulator
```

`npm run smoke` boots the real servers on ephemeral ports, drives the simulator
over TCP, and verifies registration → auth → telemetry → params → media demux →
resource list → playback → WS commands → offline transition.

## Packaging a single .exe (optional)

```bash
npm run build
npx pkg dist/index.js --targets node20-win-x64 --output FleetCamCompanion.exe
```

Ship it next to `bin/mediamtx.exe`, `bin/ffmpeg.exe`, `public/` and `data/`.
