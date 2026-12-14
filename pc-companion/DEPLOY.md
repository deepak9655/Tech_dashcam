# Deploying FleetCam

Two deployments matter, and they are genuinely different:

| | **Workstation** (today) | **Campus server** (later) |
|---|---|---|
| Runs on | Your PC, a technician's laptop, a vehicle box | A server, probably Linux, probably virtualised |
| Who uses it | One person at the keyboard | Many people, none of them at the machine |
| UI | Native window + tray | None — the gateway is a service |
| Internet | Optional | Usually behind a campus firewall / NAT |
| Upgrades | `npm install` and restart | You will not want to SSH in every time |

Build for the first, keep the second reachable. That is what the switches below do.

---

## A. Workstation (what you have now)

```bash
cd pc-companion
npm install
npm run provision        # MediaMTX + ffmpeg into ./bin
npm start                # opens the native window
```

That is the whole install. No browser, no URL, no bookmark.

Behaviour to know:

* **Closing the window stops the gateway.** Normal desktop software. Override with
  `FLEETCAM_KEEP_RUNNING=1` if you want it to keep recording.
* **The tray icon** stays for the app's lifetime: Open, Copy dashboard URL, Open
  data folder, Quit, plus a live "gateway: online / not responding" line.
* **Single instance.** A second tray refuses to start (mutex), because two
  gateways would fight over ports 7808/7107/3000.

### Making a shortcut

Right-click `start-fleetcam.cmd` (in the repo root of `pc-companion`) → *Send to
→ Desktop (create shortcut)*. Assign the van icon if you want it to look like an
application rather than a script.

---

## B. Campus server

The gateway is a single Node process with no database. On a server you want it
headless, supervised, and reachable by the cameras.

```bash
FLEETCAM_NO_WINDOW=1 npm start
```

### systemd unit

```ini
# /etc/systemd/system/fleetcam.service
[Unit]
Description=FleetCam gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=fleetcam
WorkingDirectory=/opt/fleetcam/pc-companion
Environment=NODE_ENV=production
Environment=FLEETCAM_NO_WINDOW=1
Environment=FLEETCAM_NO_TRAY=1
Environment=AUTH_TOKEN=CHANGE-ME-LONG-RANDOM
Environment=API_KEY=CHANGE-ME-TOO
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Run `npm run build` first so `dist/index.js` exists. Then:

```bash
sudo systemctl enable --now fleetcam
journalctl -u fleetcam -f
```

### What must be open in the firewall

| Port | Protocol | Why |
| --- | --- | --- |
| 7808 | TCP | JT/T 808 — camera control + telemetry |
| 7107 | TCP | JT/T 1078 — video in |
| 3000 | TCP | Dashboard / REST / WS — **staff only** |
| 8554 / 8889 / 8888 | TCP | RTSP / WebRTC / HLS — only if browsers must reach them directly |

Put 3000 behind the campus reverse proxy with SSO and **do not** expose it to the
internet. Only 7808/7107 need to face the cameras.

### Reverse proxy (nginx)

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;     # /ws needs this
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}
```

The dashboard works unchanged behind a path prefix or on a hostname — it uses
relative URLs and derives the WebSocket endpoint from `location.host`.

### Security checklist for a server

These matter far more than on a laptop:

1. **Set `AUTH_TOKEN`.** The shipped default is in the source code. The onboarding
   checklist flags it as an unfinished step until it is changed.
2. **Set `API_KEY`.** Empty means the REST API is open to anyone who can reach it.
3. **Do not expose the dashboard.** Reverse-proxy it behind SSO; leave only
   7808/7107 reachable from the camera network.
4. **`data/` grows.** Recordings are `.mp4` files; put it on a volume that is
   monitored, or set `MEDIA_PASSTHROUGH=1`/disable recording if you only need live.

---

## C. Offline and restricted networks

Campus networks commonly block GitHub *release assets* while allowing the rest of
the internet, and vehicle depots often have no internet at all.

**Build a bundle once, carry it anywhere:**

```bash
# on a machine with internet, same OS/arch as the target
npm run provision:bundle          # fills vendor/

# at the site
npm run provision -- --offline    # uses vendor/, never touches the network
```

**Or run an internal mirror** (best for more than a handful of machines):

```bash
FLEETCAM_DIST_MIRROR=https://dist.internal.example/fleetcam npm run provision
```

The mirror only needs to serve the exact file names the provisioner asks for —
`npm run provision:check` and the failure output both print them.

---

## D. Upgrading

```bash
git pull
npm ci
npm run build
sudo systemctl restart fleetcam
```

`vendor/` and `bin/` are gitignored, so provisioning survives upgrades — you only
re-run `npm run provision` if the pinned MediaMTX version changes.

---

## E. When something is wrong

The gateway never leaves you guessing. In order of usefulness:

```bash
npm run provision:check     # are the binaries there?
curl -s localhost:3000/api/onboarding | jq .checklist    # what is unfinished?
curl -s localhost:3000/health                            # is it alive?
journalctl -u fleetcam -n 100                            # what happened?
```

The onboarding checklist is the same object the dashboard shows and the banner
prints, so all three agree. If the banner says *"Next step: Pair a camera"*, that
is the actual next step — not a generic hint.

---

## F. Known limits

Being explicit about these is cheaper than discovering them live:

* **One gateway per site.** There is no central aggregation yet; each install is
  independent. Moving to "one campus hub, many depots" is additive — edge
  gateways would report up to a hub — not a rewrite, but it is not built.
* **No user accounts.** There is one API key, not logins. Multi-user access
  belongs at the reverse proxy (SSO) for now.
* **Ports are fixed by default.** `HTTP_PORT`, `JT808_PORT`, `JT1078_PORT` are
  configurable, but the camera's SMS tells it exactly one address, so changing
  them after deployment means re-onboarding the cameras.
* **Windows firewall.** The first `npm start` may prompt to allow Node on private
  networks — allow it, or the camera cannot connect.
