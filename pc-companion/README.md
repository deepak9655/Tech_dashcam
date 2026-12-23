# FleetCam Studio — PC Companion Gateway

Onsite gateway for the **BSJ T98 4G dual-channel dashcam**. It speaks **JT/T 808**
(telematics + device control) and **JT/T 1078-2016** (live video / playback).
The gateway and data stay on the PC. A direct public-IP route needs no relay;
when a site is behind CGNAT, an optional TCP tunnel provider can supply the
reachability path (that provider then carries the tunneled traffic).

```
Dashcam (4G / Wi-Fi) ──► :7808 JT/T 808  ──► gateway ──► dashboard (REST+WS)
        │                                     │
        └────────────────► :7107 JT/T 1078  ──┴─► ffmpeg ─► MediaMTX ─► WebRTC / RTSP / HLS ─► PC + Android
```

---

## Two ways to run it

### A. Installed app (what a customer gets)

`FleetCam-Setup-<version>.exe` — double-click, Next, Next, Finish. No Node, no
npm, no command prompt, no browser. Full guide: **[INSTALL.md](INSTALL.md)**.

FleetCam.exe is a **self-contained** executable (~100 MB) built with Node's
single-executable support, so the PC needs no runtime installed. The window is
WebView2, which ships with Windows 10/11; the tray is PowerShell + WinForms.

Build it yourself (Windows, or cross-compile from Linux):

```bash
npm install
npm run dist            # → release/FleetCam.exe + release/FleetCam-Setup-1.0.0.exe
```

### B. From source (development)

```bash
cd pc-companion
npm install
npm run provision      # fetches MediaMTX + ffmpeg into ./bin (see below)
npm start
```

**You never type an address.** On Windows `npm start` opens a native application
window (WebView2 — preinstalled on Win 10/11) and drops a tray icon; closing the
window stops the gateway, the way normal software behaves. Nothing is served to
the public internet and there is no browser address bar to remember.

If the GUI runtime is unavailable — headless Linux, a server, an RDP session
without a desktop, or CI — the gateway keeps running and simply prints the URL.
The same switches apply to the installed app:

```bash
FLEETCAM_NO_WINDOW=1 npm start     # headless (servers/systemd)
FLEETCAM_NO_TRAY=1   npm start     # window, no tray
FLEETCAM_KEEP_RUNNING=1 npm start  # keep serving after the window closes
FleetCam.exe --server              # headless 4G/on-site mode (no browser/window)
```

For the dedicated 24/7 onsite-PC deployment with remote 4G cameras, see
**[4G onsite server setup](docs/4g-onsite-server.md)**. `--server` leaves the
JT/T listeners running without a browser/window, disables mDNS discovery, and
keeps the admin HTTP API loopback-only. It does not remove the need for a
reachable public route (tunnel or public IP) when the camera is on a remote
cellular network.

The tray menu gives **Open**, **Copy dashboard URL**, **Open data folder** and
**Quit**, and shows whether the gateway is answering.

The banner printed on startup lists every endpoint you need:

```
Dashboard   http://localhost:3000
LAN         http://192.168.43.5:3000
JT/T 808    0.0.0.0:7808   (dashcam control + telemetry)
JT/T 1078   0.0.0.0:7107   (RTP-over-TCP media in)
RTSP        rtsp://192.168.43.5:8554/cam1  ·  /cam2
WebRTC      http://192.168.43.5:8889/cam1  ·  /cam2
SMS setup   *TCP1#192.168.43.5,7808*
  Next step   Pair a camera
```

## Installing the media engine (provisioning)

Live video needs two external binaries: **MediaMTX** (RTSP/WebRTC/HLS server) and
**ffmpeg** (remuxes the camera's H.265/H.264 into RTSP). `npm run provision`
puts both in `./bin`.

```bash
npm run provision              # detect platform/arch and download
npm run provision:check        # report what is present, change nothing
npm run provision -- --offline # never touch the network; use vendor/ only
npm run provision:bundle       # build a vendor/ folder to carry to other machines
```

### When the network blocks GitHub

Campus and corporate networks very often allow `github.com` but block the
`objects.githubusercontent.com` host that release *assets* actually live on —
the download 302s and then dies. The provisioner knows this:

1. It prefers a **`vendor/` bundle** in the app folder. This is the offline story:
   run `npm run provision:bundle` once on a machine with internet, copy `vendor/`
   next to the app on a USB stick, then `npm run provision -- --offline` at the
   site. No internet required.
2. Otherwise it tries the official URL, then a CDN fallback for MediaMTX.
3. If every source fails it prints exactly which file to put in `vendor/` and
   says to set `FLEETCAM_DIST_MIRROR` for an internal HTTP mirror.

For a fleet, the cleanest setup is an internal mirror:

```bash
FLEETCAM_DIST_MIRROR=https://dist.internal.example/fleetcam npm run provision
```

The mirror only has to serve the file names listed by `npm run provision -- --check`
on the same platform.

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

## Onboarding checklist

Installing this at a site means answering one question: *what does this box still
need before it is useful?* That answer used to be spread across five dashboard
panels, the console output and this README. It is now one computed object.

* `GET /api/onboarding` returns the checklist.
* The dashboard renders it at the top of the Console and hides itself once
  everything required is done.
* The startup banner prints the single next step, with the exact command or SMS.
* The rules live in `src/onboarding/checklist.ts` as a pure function, so they are
  unit-tested (`test/deploy.test.ts`) and cannot drift between surfaces.

| Step | Done when |
| --- | --- |
| Install the media engine | `bin/mediamtx` and `bin/ffmpeg` exist |
| Give the camera an address | A non-loopback IPv4 was selected; payload is the SMS |
| Pair a camera | A device session is ONLINE |
| Confirm live video | The bridge has demuxed at least one frame |
| Replace the default auth token | `AUTH_TOKEN` is not the shipped default |
| Remote access *(optional)* | Skipped unless a tunnel is configured |

The step list is deliberately ordered: an operator who follows it top to bottom
cannot reach a dead end, because each step names what must exist first.

---

## API surface

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/snapshot` | Full state (devices, media, packets, logs, stats) |
| GET | `/api/onboarding` | Setup checklist: what is done, what is next, copyable payloads |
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
npm test      # 75 unit tests (protocol, PE/icon/installer, paths, port selection, onboarding)
npm run smoke # 37-check end-to-end run against a live gateway + simulator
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

## Packaging and the installer

| Piece | File | What it does |
|---|---|---|
| Bundler | `scripts/package.ts` | esbuild → one .js, then Node SEA → `FleetCam.exe` |
| Icon | `scripts/exeicon.ts` | rewrites PE resources via `resedit` (7 sizes) |
| Windowed | `scripts/pe.ts` | console → GUI subsystem, so no black console window |
| Installer | `installer/fleetcam.nsi` | NSIS: shortcuts, firewall, uninstall, autostart |
| Staging | `scripts/dist.ts` | mirrors the build output for the installer |
| Provisioner | `installer/provision-engine.ps1` | tray-driven MediaMTX/ffmpeg download |

Two details are load-bearing and easy to break:

- **`FleetCam.exe` is built for the Windows *GUI* subsystem.** Node's own binary
  is a console app; shipped as-is, double-clicking it opens the black window this
  whole change exists to remove. `scripts/pe.ts` flips one word in the optional
  header. The consequence — there may be no stdout — is handled by
  `src/desktop/runtime.ts` (file log) and the MessageBox on fatal start.
- **`tray.ps1` must sit beside the exe.** `__dirname` inside the SEA bundle is
  the executable's folder, so the tray script, `assets/`, `public/` and `bin/`
  are all siblings of `FleetCam.exe`. `test/installer.test.ts` asserts this
  layout, and `test/packaged.e2e.ts` exercises the real binary.

### Verifying

```bash
npm test                     # unit: PE, icon, installer script, paths, checklist
npx tsx test/packaged.e2e.ts release   # runs the packaged exe end to end
```

`packaged.e2e.ts` starts the built binary with a detached stdio, checks the
dashboard and onboarding API, confirms the log file appears in the data dir,
then starts a second copy on the same port and asserts it exits with a
plain-language explanation rather than hanging or dumping a stack trace.
