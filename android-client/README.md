# FleetCam Studio — Android Client

Native Kotlin / Jetpack Compose companion for the **FleetCam PC Gateway**. Pairs
in one tap over mDNS (or one QR scan), then gives the technician a commercial-
grade fleet console: dual-camera live view, intercom, live map, SD-card playback
and full device configuration.

```
┌─ Connect ──────┐  ┌─ Live ─────────────┐  ┌─ Track ─┐  ┌─ Playback ─┐  ┌─ Device ─┐
│ mDNS discovery │  │ CH1 front 1080p    │  │ OSM map │  │ 24h bar    │  │ params   │
│ QR scan        │  │ CH2 cabin 720p IR  │  │ speed   │  │ clip list  │  │ health   │
│ SMS helper     │  │ intercom / zoom    │  │ alarms  │  │ 1–8×      │  │ reboot   │
└────────────────┘  └────────────────────┘  └─────────┘  └────────────┘  └──────────┘
```

## Build

```bash
cd android-client
# Point at your Android SDK (Android Studio sets this automatically)
echo "sdk.dir=$HOME/Android/Sdk" > local.properties
./gradlew assembleDebug          # or open in Android Studio and press Run
```

* **min SDK 26 / target SDK 35**, Kotlin 2.0, AGP 8.7, Compose BOM 2024.10.
* No Play Services account needed. osmdroid renders OpenStreetMap tiles directly.
* Debug builds get the `.debug` application-id suffix, so they install beside a
  release build.

The Gradle wrapper is committed, so no local Gradle install is needed.

### Builds without a local Android Studio

`.github/workflows/ci.yml` compiles this module on every push (JDK 17 + the
runner's Android SDK) and uploads the debug APK as an artifact. If you only want
to install the app, download `fleetcam-debug-apk` from the latest green run
instead of setting up a toolchain:

```bash
gh run download --name fleetcam-debug-apk --dir apk   # needs the gh CLI
adb install -r apk/*.apk
```

## Pairing

| Method | How |
| --- | --- |
| **mDNS** | Open the app on the same Wi-Fi/hotspot as the PC; the companion appears in the list. Tap **Connect**. |
| **QR** | Dashboard → *One-Click Setup* → **Scan PC QR**. The QR carries a compact payload (`h,p,s,m,w,r,l`) that the app expands into every stream URL. |
| **Manual** | Type `192.168.43.1` (or a Tailscale IP) + port 3000. |
| **Deep link** | `fleetcam://pair?host=…&port=3000` |

The last gateway is remembered (DataStore) and auto-reconnected on cold start.

## SMS configurator

A brand-new T98 has no server address, so the app builds the exact SMS the
firmware understands and hands it to your messaging app (`ACTION_SENDTO`, no SMS
permission required):

```
*TCP1#192.168.43.5,7808*     server address + port
*APN#internet*               carrier APN
*lowV#23.2*                  battery cutoff (23.2 V for a 24 V bus, 11.6 V for 12 V)
*getinfo#gprs*               report current GPRS config
```

## Screens

**Live cockpit** — split-screen portrait, double-tap any feed for fullscreen
(landscape), pinch-to-zoom up to 5×. `HD Main` / `Data Saver` maps to the
`0x9102` switch-stream command. Intercom opens the talk-back channel
(`0x9101`, dataType 3). Cabin audio can be muted separately. The overlay shows
measured fps / kbps / codec from the gateway, not guesses.

**Track** — osmdroid map with a rotating heading marker and a capped trail
(600 points). Speed, heading, altitude, ACC badge, and live alarm toasts for SD
fault, video loss, occlusion, low voltage and power cut.

**Playback** — pick a day, the gateway queries `0x9205`; the 24-hour bar is drawn
from the *real* clip boundaries so recording gaps are visible and alarm clips are
red. Tap a clip to jump to its start/end, scrub to seek (`0x9202`), and pick
1×/2×/4×/8×.

**Device** — IMEI, firmware, plate, SD capacity, APN and server, plus
parameter writes over TCP (`0x8103`), diagnostics, reboot (`0x8105`), SD format
and text dispatch (`0x8300`) — each destructive action behind a confirm dialog.

## Architecture

```
data/
  model/Models.kt              @Serializable mirrors of the gateway JSON
  protocol/Jt808Codec.kt       808 framing/escaping/checksum (parity + offline tools)
  protocol/Jt1078Codec.kt      1078 header parsing for the packet inspector
  network/CompanionWebSocketClient.kt   one socket, backoff, command acks
  network/CompanionApiClient.kt         REST for request/response calls
  network/NsdDiscoveryManager.kt        mDNS + hotspot fallback probe
  network/QrPairingParser.kt            compact/verbose/deep-link QR parser
  repo/CompanionRepository.kt           single façade over both transports
  repo/SettingsStore.kt                 DataStore (last gateway, SMS prefs)
ui/
  screens/pairing/{ConnectScreen,QrScannerScreen,SmsHelperSheet}.kt
  screens/live/{DualCameraScreen,LiveViewModel}.kt
  screens/track/{TelemetryMapScreen,TrackViewModel}.kt
  screens/playback/{SdPlaybackScreen,PlaybackViewModel}.kt
  screens/settings/{DeviceSettingsScreen,DeviceSettingsViewModel}.kt
  media/StreamPlayers.kt        ExoPlayer RTSP (primary) + WebRTC WHEP (fallback)
  theme/Theme.kt                dark-first Material 3 palette
```

### Why two video paths

RTSP via Media3 is the default: MediaMTX serves `cam1`/`cam2` with hardware
H.265 decoding, a 500 ms buffer and RTP-over-TCP (survives NAT). The WebRTC
(WHEP) player exists for ROMs that throttle TCP RTSP or when sub-500 ms latency
matters more than battery.

## Tests

```bash
./gradlew testDebugUnitTest
```

`ProtocolCodecTest` runs 10 tests and covers the 808 frame layout and XOR
checksum, escape/unescape round-trips, frame splitting with a partial tail, 1078
header parsing, all three QR payload forms, the SMS grammar and URL derivation.

These run in CI on every push, so the suite is verified rather than assumed.
