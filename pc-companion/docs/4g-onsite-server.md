# 4G onsite server mode (one Windows PC)

This mode keeps the FleetCam gateway on one dedicated onsite PC. Dashcams use their own cellular SIMs and initiate outbound JT/T connections; the PC does not rely on a dashcam being in Wi-Fi range. No browser window is needed for the gateway to keep running.

## Start the gateway headlessly

From a terminal on the PC:

```powershell
FleetCam.exe --server
```

In source/development mode:

```powershell
$env:FLEETCAM_SERVER_MODE = '1'
npm start
```

Server mode:

- does not open the native dashboard or tray;
- disables mDNS/LAN discovery by default;
- binds the management HTTP API to `127.0.0.1:3000` by default (it is not exposed by the JT/T tunnel);
- continues to listen for camera traffic on `0.0.0.0:7808` (JT/T 808) and `0.0.0.0:7107` (JT/T 1078 over TCP);
- keeps running when no browser is open.

You can explicitly change the management bind address with `HTTP_HOST`, and discovery with `MDNS_ADVERTISE=1`, but the defaults above are intended for the cellular/headless setup.

## Make the PC reachable by a remote camera

The camera's SMS command only sets the destination. The destination must route to the PC. Use one of these:

1. A tunnel agent on this PC, with a provider-assigned stable public TCP endpoint forwarded to local port `7808`; or
2. A genuinely public site IP with an inbound port-forward to `7808` (DDNS can track a changing public IP, but cannot bypass CGNAT).

For a tunnel, install and authenticate the provider's Windows agent for the same Windows account that will run FleetCam. Configure a persistent raw-TCP forward from its public endpoint to `127.0.0.1:7808`. Configure FleetCam with `TUNNEL_MODE` / `TUNNEL_COMMAND` as appropriate for that provider. A provider's temporary endpoint can change after restart; do not put it into customer provisioning unless the provider plan reserves the endpoint and port.

The app can supervise a configured tunnel process and retries after a process exit with capped backoff. That is not a promise of 100% availability: the PC, internet connection, provider, and camera reconnect behavior all matter. For unattended use, configure Windows Task Scheduler to start `FleetCam.exe --server` at startup, and make sure the tunnel agent's credentials/configuration are available to that same account. Test by power-cycling the PC/router and camera.

Packaged Windows installs read persistent settings from `%PROGRAMDATA%\\FleetCam\\gateway.env` (copy the installed `gateway.env.example` there to create it). For example:

```dotenv
FLEETCAM_SERVER_MODE=1
TUNNEL_MODE=ngrok
TUNNEL_COMMAND=ngrok start --all --log stdout
JT808_PUBLIC_HOST=reserved-808.example.net
JT808_PUBLIC_PORT=24567
JT1078_PUBLIC_HOST=reserved-1078.example.net
JT1078_PUBLIC_PORT=24568
```

Those example hostnames/ports are placeholders. Configure the provider's own tunnel definitions so the 808 public endpoint forwards to `127.0.0.1:7808` and the second 1078 endpoint forwards to `127.0.0.1:7107`. When the tunnel provider assigns a non-default external port, set `JT808_PUBLIC_HOST` and `JT808_PUBLIC_PORT` to the reserved 808 endpoint. The 808 SMS template then uses that public mapping. For video, set `JT1078_PUBLIC_HOST` and `JT1078_PUBLIC_PORT` to the second mapping. Keep provider credentials in the provider's own configuration, not in a shareable `gateway.env` file.

## Send the camera command safely

The supplied `docs/vendor/EH15-sms-command-catalog.csv` is a CSV conversion of an XLSX workbook (49 rows, multiline cells, and a trailing empty column). It is kept as source data; parse it with a CSV parser, not by splitting lines or commas. Its example for TCP1 is:

```text
*TCP1#host,port*
```

Replace `host,port` with the tunnel's public hostname and port, for example `*TCP1#relay.example.net,24567*` (illustrative only). Confirm the actual SMS syntax and TCP1/TCP2/TCP3 behavior for the exact terminal firmware. Save the existing GPS-monitor settings before changing them so you can restore service.

## Video is a separate test

The default 1078 media listener is TCP `7107`. The current tunnel supervisor configures one raw-TCP endpoint for JT/T 808 (`7808`); that alone does **not** tunnel video. A 1078 setup needs a second stable TCP mapping and the camera/server's advertised media endpoint must be configured consistently. If that camera uses UDP for 1078, a TCP-only tunnel will not carry it. Validate GPS registration first, then test one short live stream and measure the SIM data use before enabling video broadly.

## Capacity and operational checks

An i5 6th generation PC with 8 GB RAM is a reasonable pilot host for four or five devices sending GPS/alarms. Keep streams on-demand, avoid transcoding, use wired Ethernet for the PC, provide ventilation/UPS, and check SSD health. The camera data plan is a separate constraint: continuous video can consume a 1.5 GB/day allowance quickly.

Before deployment, verify all of the following with the exact camera and selected tunnel plan:

- the public TCP endpoint and port remain stable across gateway and router restarts;
- both sides reconnect automatically after a power/internet interruption;
- the provider permits continuous raw TCP device traffic;
- JT/T 808 works through the tunnel;
- JT/T 1078 works through its own mapping using the terminal's actual TCP/UDP mode;
- the protocol listener is protected by the expected device authentication/token and the admin API is not accidentally exposed.
