/** Little-endian cursor over an ArrayBuffer. Throws RangeError when a file is truncated. */
export class Reader {
  pos = 0;
  readonly view: DataView;
  readonly buf: ArrayBuffer;
  private static text = new TextDecoder('utf-8');
  constructor(buf: ArrayBuffer) {
    this.buf = buf;
    this.view = new DataView(buf);
  }
  u8() { return this.view.getUint8(this.pos++); }
  i32() { const v = this.view.getInt32(this.pos, true); this.pos += 4; return v; }
  f32() { const v = this.view.getFloat32(this.pos, true); this.pos += 4; return v; }
  /** A non-negative int32 that must not claim more bytes than are left. */
  count(stride = 1) {
    const n = this.i32();
    if (n < 0 || n * stride > this.buf.byteLength - this.pos) throw new RangeError(`Bad length ${n} at byte ${this.pos - 4}`);
    return n;
  }
  bytes(n: number) {
    if (n < 0 || this.pos + n > this.buf.byteLength) throw new RangeError('Unexpected end of file');
    const v = new Uint8Array(this.buf, this.pos, n);
    this.pos += n;
    return v;
  }
  str() { return Reader.text.decode(this.bytes(this.count())); }
  floats(n: number) {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = this.f32();
    return out;
  }
}
