# Installing FleetCam Companion

For a technician setting up a customer's PC. **You will not need a command
prompt, Node.js, or a browser.**

---

## 1. Run the installer

Copy `FleetCam-Setup-<version>.exe` to the PC and double-click it.

1. **Welcome** → Next.
2. **Choose Components** → leave both as they are, or tick *Start FleetCam when
   I sign in* if this PC stays with the dashcam. Next.
3. **Install location** → leave the default (`%LOCALAPPDATA%\Programs\FleetCam`).
   Next.
4. Windows asks *"Do you want to allow this app to make changes to your
   device?"* → **Yes**.
   This is needed to open the firewall ports the dashcam uses. It is the only
   prompt; nothing else will ask for a password.
5. **Finish** → tick *Start FleetCam now* and click Finish.

FleetCam opens in its own window. There is no browser tab and no console.

> **Antivirus / SmartScreen:** the installer is not code-signed, so Windows may
> say *"Windows protected your PC"*. Click **More info → Run anyway**. If the
> customer's IT policy blocks unsigned installers, they need to allow
> `FleetCam-Setup-*.exe` — this is a policy step, not a bug.

---

## 2. Know where things are

| What | Where |
|---|---|
| The app | `%LOCALAPPDATA%\Programs\FleetCam\FleetCam.exe` |
| Start menu | *FleetCam* → FleetCam |
| Tray icon | Bottom-right of the taskbar (click `^` if hidden) |
| Data, recordings, logs | `%PROGRAMDATA%\FleetCam\` |
| Log file | `%PROGRAMDATA%\FleetCam\fleetcam.log` |
| Uninstall | Settings → Apps, or *FleetCam → Uninstall* in the Start menu |

**Closing the window stops FleetCam.** That is deliberate — it behaves like
normal desktop software. If it should keep running after the window is closed,
use the tray icon instead of the window's X, or set up autostart in step 1.

---

## 3. Get to "first video"

FleetCam's dashboard shows a **Setup checklist** at the top of the Console tab.
Work down it; it tells you the next single thing to do, including the exact SMS
to send the camera.

### Step 1 — Install the media engine

Click the tray icon → **Install media engine**.

This downloads MediaMTX (~15 MB) into the app's `bin` folder. It needs internet
on this PC **once**.

If the PC has no internet, or a campus firewall blocks the download:

1. On a connected PC, run `npm run provision:bundle` in a source checkout, or
   simply copy `mediamtx.exe` and `ffmpeg.exe` from any working installation.
2. Put both files in `%LOCALAPPDATA%\Programs\FleetCam\bin\`.
3. Restart FleetCam.

The checklist turns green when the engine is detected.

### Step 2 — Tell the camera where to dial

The checklist shows an SMS command with this PC's LAN address, for example:

```
*TCP1#192.168.1.20,7808*
```

Send it to the dashcam's SIM number (or paste it in the vendor's config tool).
The camera reboots and dials in.

> The address must be one the camera can reach. If the PC has several network
> adapters, confirm the suggested address is on the same subnet as the camera.
> Wi-Fi and Ethernet on the same PC is the most common cause of "the camera
> never appears".

### Step 3 — Pair

When the camera connects it appears in the dashboard. Approve it. The checklist
shows the pairing code and a QR code the Android app can scan.

### Step 4 — Confirm video

Open the camera's Live view. If it stays black, see *Troubleshooting* below.

### Step 5 — Replace the default token

The checklist flags this until you do it. It is a single field on the Settings
panel; set something long and random per customer. Do not reuse tokens between
customers.

### Step 6 — Remote access (optional)

Only needed if someone must watch from outside the customer's LAN. Leave it off
for a purely local install.

---

## 4. Firewall

The installer adds three inbound rules, for **private and domain networks only**:

| Port | Protocol | Purpose |
|---|---|---|
| 7808/TCP | JT/T 808 | dashcam control + telemetry (camera dials in) |
| 7107/TCP | JT/T 1078 | video from the camera |
| 3000/TCP | TCP | dashboard, for other PCs on the LAN |

They are not opened on *public* networks, so a laptop taken to a café does not
expose the gateway. If the customer's network segment is classified as *Public*
in Windows, the camera will not connect until it is set to *Private* — this is
the #1 on-site surprise.

---

## 5. Troubleshooting

**Nothing happens when I double-click the icon.**
Open `%PROGRAMDATA%\FleetCam\fleetcam.log` and look at the last lines. If
FleetCam could not start, it shows a message box with the reason and this path.

**"Port 3000 is already in use."**
You should not need to see this any more — FleetCam now handles both cases by
itself:

- **FleetCam is already running** (you clicked the icon twice, or started it
  from a shortcut while it was open): the second launch detects the running
  copy by its `/health` signature, opens a window onto *that* gateway, and
  exits. You just see the app.
- **Another program holds 3000** (a corporate agent, a local dev server):
  FleetCam takes the next free port — 3001, 3002, … up to 3010 — logs the move,
  and shows the port it chose in the window.

If it still refuses to start, the log names the exact reason. `HTTP_PORT`
(Advanced → System Properties → Environment Variables) still forces a specific
port when you want one.

> If FleetCam has moved to 3001, remember the firewall rule in the installer
> opens 3000. Add a rule for the new port if other PCs on the LAN need to reach
> the dashboard; the camera ports (7808/7107) are unaffected.

**The camera never appears.**
1. Is the camera actually sending? Check the log for incoming JT/T 808 traffic.
2. Same subnet? Ping the camera's IP from the PC.
3. Firewall rule present, and is the network profile *Private*?
4. Did you send the SMS with this PC's LAN IP, not `127.0.0.1`?

**Video is black but the camera is online.**
Almost always the media engine: check the checklist step 1 and
`%LOCALAPPDATA%\Programs\FleetCam\bin\mediamtx.exe`. Then check port 7107.

**Windows Defender quarantined the exe.**
The binary is not signed. Add an exclusion for
`%LOCALAPPDATA%\Programs\FleetCam\`, or have IT allow it by hash.

---

## 6. Upgrading

Run the newer installer over the old one. It stops the running app, replaces the
program files, and **keeps** `%PROGRAMDATA%\FleetCam` — pairing, token,
recordings and logs survive. Firewall rules are refreshed.

Downgrading is the same procedure; the data format is forward-compatible within
1.x.

---

## 7. Uninstalling

Settings → Apps → *FleetCam Companion* → Uninstall.

The uninstaller asks, at the end, whether to delete
`%PROGRAMDATA%\FleetCam`. The default is **keep**. Recordings and pairing are
often the only copy of a customer's evidence, so deleting them has to be an
explicit choice.

---

## For IT / procurement

- **Footprint:** ~100 MB of program files, plus recordings.
- **No runtime prerequisites.** Node and the app are one executable; the window
  uses WebView2, which ships with Windows 10/11.
- **Network:** inbound 7808, 7107, 3000 (all TCP, private/domain profiles).
  Optional outbound HTTPS for the media-engine download and any tunnel.
- **Elevation:** installer only (firewall rules). The app itself runs as the
  logged-in user.
- **Code signing:** not currently signed. Signing is the remaining step for
  large-scale distribution; it changes no functionality.
- **Data location:** `%PROGRAMDATA%\FleetCam` — back this up.
- **No cloud dependency.** Everything except the optional media-engine download
  and the optional remote-access tunnel works fully offline.
