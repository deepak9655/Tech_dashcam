/** Tiny cursor-based binary reader / growable writer used by both protocol engines. */
export class Reader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}

  get offset(): number {
    return this.pos;
  }
  get remaining(): number {
    return this.buf.length - this.pos;
  }
  get length(): number {
    return this.buf.length;
  }
  seek(p: number): this {
    this.pos = p;
    return this;
  }
  skip(n: number): this {
    this.pos += n;
    return this;
  }
  peek(n: number): Buffer {
    return this.buf.subarray(this.pos, Math.min(this.buf.length, this.pos + n));
  }

  u8(): number {
    if (this.remaining < 1) throw new RangeError('Reader: u8 out of bounds');
    return this.buf[this.pos++]!;
  }
  u16(): number {
    if (this.remaining < 2) throw new RangeError('Reader: u16 out of bounds');
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  u32(): number {
    if (this.remaining < 4) throw new RangeError('Reader: u32 out of bounds');
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  bytes(n: number): Buffer {
    if (this.remaining < n) throw new RangeError(`Reader: need ${n} bytes, have ${this.remaining}`);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  /** Length-prefixed string (GBK payloads degrade gracefully to latin1 labels). */
  string(n: number, encoding: BufferEncoding = 'latin1'): string {
    return this.bytes(n).toString(encoding).replace(/\u0000+$/g, '').trim();
  }
  rest(): Buffer {
    const out = this.buf.subarray(this.pos);
    this.pos = this.buf.length;
    return out;
  }
}

export class Writer {
  private chunks: Buffer[] = [];
  get length(): number {
    return this.chunks.reduce((a, c) => a + c.length, 0);
  }
  u8(v: number): this {
    this.chunks.push(Buffer.from([v & 0xff]));
    return this;
  }
  u16(v: number): this {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(v & 0xffff);
    this.chunks.push(b);
    return this;
  }
  u32(v: number): this {
    // Silently truncating here once turned "64 GB" into 0 bytes on the wire.
    // Fail loudly instead — callers must pass a value that fits 32 bits.
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) {
      throw new RangeError(`u32 out of range: ${v} (max ${0xffffffff})`);
    }
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v >>> 0, 0);
    this.chunks.push(b);
    return this;
  }
  bytes(b: Buffer | Uint8Array): this {
    this.chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(b));
    return this;
  }
  string(s: string, encoding: BufferEncoding = 'latin1'): this {
    return this.bytes(Buffer.from(s, encoding));
  }
  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** JT/T 808 XOR checksum over everything between the 0x7E flags. */
export function xorChecksum(buf: Buffer): number {
  let x = 0;
  for (let i = 0; i < buf.length; i++) x ^= buf[i]!;
  return x & 0xff;
}

export function hex(buf: Buffer, sep = ' '): string {
  return [...buf].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(sep);
}

export function parseHex(text: string): Buffer {
  const clean = text.replace(/[^0-9a-fA-F]/g, '');
  return Buffer.from(clean, 'hex');
}
