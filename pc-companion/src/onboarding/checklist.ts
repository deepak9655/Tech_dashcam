/**
 * Onboarding checklist — the single source of truth for "what does this box
 * still need before it is useful?".
 *
 * A technician handed a fresh PC has to answer: is the media engine present,
 * which address do I type into the camera, does the camera exist, does one
 * connect, and can I reach it from outside the LAN? Today those answers are
 * scattered across five dashboard panels, the console output and the README.
 *
 * Everything here is computed from live state, so the dashboard, the CLI and
 * (later) a support endpoint all report the same thing.
 */

export interface StepFact {
  id: string;
  title: string;
  /** what the step is for, in one sentence a technician can act on */
  why: string;
  /** done | todo | blocked (something earlier must happen first) | not-needed */
  status: 'done' | 'todo' | 'blocked' | 'optional' | 'not-needed';
  /** the single most useful next action, if any */
  action?: string;
  /** copy-and-paste payload (the SMS string, the URL, the command) */
  payload?: string;
  /** extra context shown as small text */
  detail?: string;
}

export interface ChecklistInput {
  /** binaries present on disk */
  media: { mediamtx: boolean; ffmpeg: boolean };
  /** addresses the camera could dial */
  candidates: Array<{ address: string; kind: 'lan' | 'public' | 'loopback'; iface?: string }>;
  preferredHost: string | null;
  jt808Port: number;
  /** device sessions by state */
  devices: { online: number; registered: number };
  /** a stream has actually published frames at some point this session */
  mediaSeen: boolean;
  tunnel: { enabled: boolean; status: string; tcpEndpoint: string | null };
  /** auth token still the shipped default */
  defaultToken: boolean;
}

export interface ChecklistReport {
  steps: StepFact[];
  done: number;
  total: number;
  /** the one thing to do next */
  nextAction: StepFact | null;
}

const SMS = (host: string, port: number) => `*TCP1#${host},${port}*`;

export function buildChecklist(input: ChecklistInput): ChecklistReport {
  const steps: StepFact[] = [];

  // 1. Binaries -------------------------------------------------------------
  const haveMedia = input.media.mediamtx && input.media.ffmpeg;
  steps.push({
    id: 'media-engine',
    title: 'Install the media engine',
    why: 'MediaMTX and ffmpeg turn the camera feed into something a browser can play.',
    status: haveMedia ? 'done' : 'todo',
    action: haveMedia ? undefined : 'Run the provisioning script',
    payload: haveMedia ? undefined : 'npm run provision',
    detail: haveMedia
      ? 'MediaMTX and ffmpeg are present.'
      : `${input.media.mediamtx ? '' : 'MediaMTX missing. '}${input.media.ffmpeg ? '' : 'ffmpeg missing.'} Live video will not work until this is done.`,
  });

  // 2. Camera address -------------------------------------------------------
  const usable = input.candidates.filter((c) => c.kind !== 'loopback');
  const chosen = input.preferredHost;
  steps.push({
    id: 'camera-address',
    title: 'Give the camera an address to dial',
    why: 'The camera is a 4G device: it only knows where to connect because you tell it.',
    status: chosen ? 'done' : 'blocked',
    action: chosen ? 'Send this to the camera by SMS (or scan the QR)' : 'Connect this PC to a network first',
    payload: chosen ? SMS(chosen, input.jt808Port) : undefined,
    detail: chosen
      ? `Using ${chosen}. ${usable.length > 1 ? `${usable.length} addresses available — pick another in Network if the camera cannot reach this one.` : ''}`
      : 'No usable network address was detected.',
  });

  // 3. Camera pairing -------------------------------------------------------
  const seenCamera = input.devices.online + input.devices.registered > 0;
  steps.push({
    id: 'camera-paired',
    title: 'Pair a camera',
    why: 'Register + auth proves the camera and this gateway can talk.',
    status: input.devices.online > 0 ? 'done' : seenCamera ? 'todo' : 'todo',
    action: input.devices.online > 0 ? undefined : 'Power the camera and wait up to 30 s',
    detail:
      input.devices.online > 0
        ? `${input.devices.online} camera(s) online.`
        : seenCamera
          ? 'A camera registered but has not sent telemetry yet.'
          : 'Nothing has connected yet. If the SMS above was just sent, give the camera a minute.',
  });

  // 4. Live video -----------------------------------------------------------
  steps.push({
    id: 'video',
    title: 'Confirm live video',
    why: 'This is the end-to-end proof: camera → gateway → browser/phone.',
    status: input.mediaSeen ? 'done' : 'todo',
    action: input.mediaSeen ? undefined : 'Press "Start stream" on the Console',
    detail: input.mediaSeen
      ? 'Frames have been received on at least one channel.'
      : 'No frames yet. Requires the two steps above.',
  });

  // 5. Security -------------------------------------------------------------
  steps.push({
    id: 'token',
    title: 'Replace the default auth token',
    why: 'The shipped token is public in the source; anyone who can reach the gateway could drive the camera.',
    status: input.defaultToken ? 'todo' : 'done',
    action: input.defaultToken ? 'Set a unique AUTH_TOKEN' : undefined,
    payload: input.defaultToken ? 'AUTH_TOKEN=<long-random-string>' : undefined,
    detail: input.defaultToken
      ? 'Fine on a bench PC behind NAT. Change it before the gateway is reachable from the internet.'
      : 'A custom auth token is in use.',
  });

  // 6. Remote reach ---------------------------------------------------------
  const remoteNeeded = !!input.tunnel.enabled;
  steps.push({
    id: 'remote',
    title: 'Remote access',
    why: 'Only needed if the camera is on a different network from this PC (e.g. 4G SIM behind CGNAT).',
    status: !remoteNeeded
      ? 'optional'
      : input.tunnel.tcpEndpoint
        ? 'done'
        : 'todo',
    action: remoteNeeded && !input.tunnel.tcpEndpoint ? 'Start the tunnel' : undefined,
    payload:
      remoteNeeded && input.tunnel.tcpEndpoint
        ? SMS(input.tunnel.tcpEndpoint.split(':')[0] ?? '', input.jt808Port)
        : undefined,
    detail: !remoteNeeded
      ? 'Not configured. LAN/hotspot pairing is enough when the camera shares your Wi-Fi.'
      : input.tunnel.tcpEndpoint
        ? `Tunnel endpoint ${input.tunnel.tcpEndpoint}.`
        : `Tunnel is ${input.tunnel.status} but has not published an endpoint yet.`,
  });

  const countable = steps.filter((s) => s.status !== 'optional' && s.status !== 'not-needed');
  const done = countable.filter((s) => s.status === 'done').length;
  const nextAction = steps.find((s) => s.status === 'todo') ?? null;

  return { steps, done, total: countable.length, nextAction };
}
