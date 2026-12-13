/**
 * BCD + JT/T 808 timestamp helpers shared by the 808 and 1078 engines.
 *
 * Terminal IDs, SIM numbers and phone numbers travel over JT/T 808 as packed
 * BCD.  Timestamps are BCD `YYMMDDhhmmss` in Beijing time (UTC+8) — _not_ the
 * host's local zone, which is why every conversion here is explicit.
 */
const JT_TZ_OFFSET_MIN = 8 * 60;

function hi(nibble: number): number {
  return nibble >>> 4;
}
function lo(nibble: number): number {
  return nibble & 0x0f;
}

/** `0x01 0x23 0x45` -> `"012345"` (zero padded, one BCD byte = two digits). */
export function bcdToString(buf: Buffer): string {
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    out += hi(b).toString(10) + lo(b).toString(10);
  }
  return out;
}

/** Nibble value 0-15 from a hex digit; invalid characters become 0. */
function nibble(ch: string | undefined): number {
  if (!ch) return 0;
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return 0;
}

/** Digits string -> BCD bytes. Pads with a trailing 0xF nibble for odd lengths. */
export function stringToBcd(digits: string): Buffer {
  const clean = digits.replace(/\D/g, '');
  const padded = clean.length % 2 === 0 ? clean : `${clean}F`;
  const out = Buffer.alloc(padded.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = (nibble(padded[i * 2]) << 4) | nibble(padded[i * 2 + 1]);
  }
  return out;
}

/**
 * Normalise to the 12 digits that fit in the 6-byte BCD header field.
 *
 * The T98 label prints a 15-digit IMEI (`866402080570493`) while the 808 wire
 * header only carries 6 BCD bytes = 12 digits, and the firmware registers with
 * the leading 12.  We keep the leading 12 digits and pad shorter ids on the
 * left, which matches how terminals are provisioned.
 */
export function normalizeTerminalId(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 12) return digits.slice(0, 12);
  return digits.padStart(12, '0');
}

/** Human-facing id: the wire id plus the IMEI when they differ. */
export function formatTerminalId(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length > 12) return `${normalizeTerminalId(digits)} (IMEI ${digits})`;
  return normalizeTerminalId(digits);
}

function toJtDate(d: Date): Date {
  return new Date(d.getTime() + (JT_TZ_OFFSET_MIN + d.getTimezoneOffset()) * 60_000);
}

/** Encode a JS Date into the 6-byte BCD timestamp used by 0x0200 / 0x1205. */
export function encodeJtTime(date: Date): Buffer {
  const t = toJtDate(date);
  const yy = t.getFullYear() % 100;
  const parts = [yy, t.getMonth() + 1, t.getDate(), t.getHours(), t.getMinutes(), t.getSeconds()];
  const out = Buffer.alloc(6);
  parts.forEach((p, i) => {
    out[i] = ((Math.floor(p / 10) % 10) << 4) | (p % 10);
  });
  return out;
}

/** Decode a 6-byte BCD `YYMMDDhhmmss` (Beijing time) into an absolute UTC Date. */
export function decodeJtTime(buf: Buffer, offset = 0): Date {
  if (buf.length < offset + 6) return new Date(0);
  const d: number[] = [];
  for (let i = 0; i < 6; i++) {
    const b = buf[offset + i]!;
    d.push(hi(b) * 10 + lo(b));
  }
  const [yy, mo, dd, hh, mi, ss] = d as [number, number, number, number, number, number];
  // JT/T 808 has no century; the standard covers 2000-2099.
  const utcMs = Date.UTC(2000 + yy, mo - 1, dd, hh, mi, ss);
  return new Date(utcMs - JT_TZ_OFFSET_MIN * 60_000);
}

/** Compact display string in the JT timezone, e.g. `2026-12-13 17:04:11`. */
export function formatJtTime(date: Date): string {
  const t = toJtDate(date);
  const p = (n: number, w = 2) => n.toString().padStart(w, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(
    t.getMinutes(),
  )}:${p(t.getSeconds())}`;
}
