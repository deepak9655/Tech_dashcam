# FleetCam Studio

A zero-cloud bench & field toolkit for the **BSJ T98 4G dual-channel dashcam**,
built as two tightly integrated apps:

| | | |
| --- | --- | --- |
| **PC Companion Gateway** | `pc-companion/` | Node.js + TypeScript. JT/T 808 + JT/T 1078-2016 server, ffmpeg → MediaMTX bridge (WebRTC / RTSP / HLS), mDNS + QR pairing, 4G tunnel wrapper, browser dashboard on `http://localhost:3000`. |
| **Android Client** | `android-client/` | Kotlin + Jetpack Compose. mDNS/QR pairing, dual-camera live view, intercom, OSM live map, SD-card timeline playback, on-device diagnostics. |

```
                   ┌──────────────── PC Companion Gateway ─────────────────┐
BSJ T98 ──808───►  │ :7808  device control / telemetry / SD queries        │
 (4G or Wi-Fi)     │ :7107  JT/T 1078 RTP-over-TCP media in                │
        │          │   └─► ffmpeg -c copy ─► MediaMTX ─► WebRTC/RTSP/HLS   │
        └──1078───►│ :3000  dashboard + REST + WebSocket ◄── Android app    │
                   └───────────────────────────────────────────────────────┘
```

Nothing leaves the technician's network: no vendor cloud, no third-party account,
no API keys. The only outbound traffic is optional OpenStreetMap tiles on the
phone and whatever tunnel provider you consciously enable for 4G testing.

## Get running in two minutes

```bash
# 1) PC gateway
cd pc-companion
npm install
npm run setup      # fetches MediaMTX + ffmpeg into ./bin
npm start          # dashboard at http://localhost:3000

# 2) prove it works with no hardware
npm run simulator  # registers, authenticates, streams synthetic H.265

# 3) phone
cd ../android-client && ./gradlew assembleDebug   # or open in Android Studio
```

On the dashboard: copy the SMS line (`*TCP1#<ip>,7808*`) to the dashcam SIM, or
let the phone find the PC over mDNS and tap **Connect**. Then press **Start stream**.

## What is implemented

**Protocol engine**
- 0x7E framing with 0x7D escaping, XOR checksum, 1 KB subpackage fragmentation.
- `0x0100/0x8100` register, `0x0102` auth + token, `0x0002` heartbeat, session
  lifecycle (`REGISTERED → AUTHENTICATED → ONLINE → OFFLINE`).
- `0x0200` telemetry decode: latitude/longitude, speed, heading, altitude, ACC,
  GPS fix and the full 32-bit alarm mask (SD fault, video loss, occlusion, low
  voltage, power cut, overspeed, SOS…).
- `0x9101/0x9102/0x9105` live AV start/stop/pause/resume/switch + intercom.
- `0x9205 → 0x1205` SD resource listing, `0x9201/0x9202` playback + control
  (play/pause/stop/1×–8×/seek).
- `0x8103/0x8104` parameter read/write over TCP, `0x8105` reboot, `0x8106/0x0107`
  attributes, `0x8300` text dispatch.
- JT/T 1078 demuxer: magic sync, 30/26-byte headers, First/Middle/Last
  reassembly per channel, Annex-B normalisation, H.264/H.265 keyframe sniffing.

**Media pipeline**
- ffmpeg `-c copy` publishers gated on keyframes, with exponential backoff when
  the binary is missing.
- MediaMTX config generated per start (ICE hosts follow the PC's live IPs, so
  hotspot changes just work). Paths `cam1` (front) and `cam2` (cabin).
- WebRTC (WHEP) player in the dashboard with LL-HLS fallback, no CDN dependency.
- Fragmented-MP4 recording and JPEG snapshots to `pc-companion/data/recordings`.

**Dashboard** (vanilla ES2020, no build step)
- One-Click Setup: QR pairing, detected IPs, ready-to-copy SMS commands.
- Live split-screen monitors with fps/kbps overlays, telemetry map, alarm feed,
  raw packet inspector with hex, structured log, playback timeline, tunnel
  control, maintenance actions and diagnostics.

**Android**
- mDNS discovery (`_fleetcam._tcp`) with multicast lock and hotspot probe
  fallback; ML Kit QR scanning; manual entry; remembered gateway.
- Dual-camera live view with fullscreen, pinch zoom, quality switch, intercom,
  snapshots, and measured stream stats.
- osmdroid live map with heading marker, trail and alarm toasts.
- SD timeline built from real clip boundaries, seek, speeds, clip list.
- Parameter writes, diagnostics, reboot, SD format, text dispatch.

## Verification

```
pc-companion:   npm test                      23 protocol unit tests
                npm run smoke                 33 end-to-end checks (live sockets)
android-client: ./gradlew testDebugUnitTest   10 codec/QR/SMS tests
```

The end-to-end test boots the real gateway on ephemeral ports, drives it with the
bundled T98 simulator over TCP, and asserts registration → auth → telemetry →
parameters → 1078 demux → resource list → playback → WebSocket commands → offline.

### Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request:

| Job | What it proves |
|---|---|
| Gateway (ubuntu-latest) | typecheck, `dist/` build, unit tests, e2e |
| Gateway (windows-latest) | the same on the actual shipping platform |
| Android client | JDK 17 + Android SDK: `testDebugUnitTest`, `assembleDebug`, `lintDebug` |

All three are green. The Android job publishes a **debug APK** as a build
artifact, so the client can be installed on a phone straight from a CI run —
no local Android Studio needed.

[![CI](https://github.com/deepak9655/Tech_dashcam/actions/workflows/ci.yml/badge.svg)](https://github.com/deepak9655/Tech_dashcam/actions/workflows/ci.yml)

## Repository layout

```
pc-companion/
  src/protocol/      jt808Parser.ts, jt1078Demuxer.ts, bcd.ts, binary.ts
  src/               jt808Server.ts, jt1078Server.ts, commands.ts, state.ts, bus.ts
  src/media/         mediaBridge.ts, mediamtxManager.ts, recorder.ts
  src/net/           networkManager.ts, tunnelManager.ts
  src/http/          api.ts, wsHub.ts
  src/pairing/       pairingService.ts
  src/tools/         deviceSimulator.ts
  public/index.html  dashboard
  scripts/           fetch-mediamtx.mjs, fetch-ffmpeg.mjs
  test/              protocol.test.ts, smoke.e2e.ts
android-client/
  app/src/main/java/com/fleetcam/companion/…   (see its README)
  gradle/libs.versions.toml                    version catalog
```

## Field notes

- **Intermittent checksum failures?** 808 bodies containing `0x7E`/`0x7D` must be
  unescaped before checksumming, and the closing flag must skip escape pairs.
  Both cases have regression tests here because they are easy to get wrong and
  only bite on some GPS coordinates.
- **Terminal IDs** are 12 digits on the wire (6 BCD bytes) even though the label
  prints a 15-digit IMEI; both are surfaced in the UI.
- **SD capacity** in `0x0107` is reported in megabytes by this firmware; the
  parser tolerates both MB and byte reporting.
- **Latency** target is <500 ms glass-to-glass; the ffmpeg flags and
  `hlsVariant: lowLatency` are tuned for that, and the dashboard shows the real
  measured fps/kbps so you can tell when the radio, not the code, is the problem.

## Licence

MIT.
