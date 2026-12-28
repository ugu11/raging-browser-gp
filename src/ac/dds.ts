/** DDS container parsing plus a software BC1-3 decoder for devices or sizes the GPU cannot take directly. */
export type BlockFormat = 'bc1' | 'bc2' | 'bc3' | 'bc4' | 'bc5' | 'bc7';
export interface Mip { data: Uint8Array; width: number; height: number }
export interface Dds { format: BlockFormat | 'rgba'; mips: Mip[]; hasAlpha: boolean }

const DXGI: Record<number, BlockFormat> = { 70: 'bc1', 71: 'bc1', 72: 'bc1', 73: 'bc2', 74: 'bc2', 75: 'bc2', 76: 'bc3', 77: 'bc3', 78: 'bc3', 79: 'bc4', 80: 'bc4', 81: 'bc4', 82: 'bc5', 83: 'bc5', 84: 'bc5', 97: 'bc7', 98: 'bc7', 99: 'bc7' };
const FOURCC: Record<string, BlockFormat> = { DXT1: 'bc1', DXT2: 'bc2', DXT3: 'bc2', DXT4: 'bc3', DXT5: 'bc3', ATI1: 'bc4', BC4U: 'bc4', ATI2: 'bc5', BC5U: 'bc5' };

export const isDds = (d: Uint8Array) => d[0] === 0x44 && d[1] === 0x44 && d[2] === 0x53 && d[3] === 0x20;

export function parseDds(d: Uint8Array): Dds {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const height = v.getUint32(12, true), width = v.getUint32(16, true);
  if (!width || !height || width > 16384 || height > 16384) throw new Error('Bad DDS size');
  const mipCount = Math.max(1, v.getUint32(28, true));
  const pfFlags = v.getUint32(80, true);
  let offset = 128, format: BlockFormat | undefined, bpp = 0, masks = [0, 0, 0, 0];
  if (pfFlags & 4) {
    const cc = String.fromCharCode(d[84]!, d[85]!, d[86]!, d[87]!);
    if (cc === 'DX10') {
      const dxgi = v.getUint32(128, true);
      offset = 148;
      format = DXGI[dxgi];
      if (!format) {
        bpp = 32;
        if (dxgi >= 27 && dxgi <= 32) masks = [0xff, 0xff00, 0xff0000, 0xff000000];
        else if (dxgi === 87 || dxgi === 91) masks = [0xff0000, 0xff00, 0xff, 0xff000000];
        else throw new Error(`Unsupported DXGI format ${dxgi}`);
      }
    } else {
      format = FOURCC[cc];
      if (!format) throw new Error(`Unsupported DDS format ${cc}`);
    }
  } else {
    bpp = v.getUint32(88, true);
    masks = [92, 96, 100, 104].map((o) => v.getUint32(o, true));
    if (pfFlags & 0x20000) masks[1] = masks[2] = masks[0]!; // luminance
    if (!(pfFlags & 3)) masks[3] = 0;
    if (![8, 16, 24, 32].includes(bpp)) throw new Error(`Unsupported DDS bit depth ${bpp}`);
  }
  const mips: Mip[] = [];
  const blockBytes = format === 'bc1' || format === 'bc4' ? 8 : 16;
  for (let i = 0, w = width, h = height; i < mipCount; i++, w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
    const size = format ? Math.ceil(w / 4) * Math.ceil(h / 4) * blockBytes : w * h * (bpp / 8);
    if (offset + size > d.length) break;
    const raw = d.subarray(offset, offset + size);
    mips.push({ data: format ? raw : unpack(raw, w * h, bpp / 8, masks), width: w, height: h });
    offset += size;
    if (w === 1 && h === 1) break;
  }
  if (!mips.length) throw new Error('Truncated DDS');
  return { format: format ?? 'rgba', mips, hasAlpha: format ? format !== 'bc4' && format !== 'bc5' : masks[3] !== 0 };
}

function unpack(raw: Uint8Array, count: number, bytes: number, masks: number[]): Uint8Array {
  const out = new Uint8Array(count * 4);
  const ch = masks.map((m) => {
    if (!m) return null;
    const shift = 31 - Math.clz32(m & -m);
    return { m, shift, max: (m >>> shift) || 1 };
  });
  for (let i = 0; i < count; i++) {
    let px = 0;
    for (let b = 0; b < bytes; b++) px |= raw[i * bytes + b]! << (b * 8);
    for (let c = 0; c < 4; c++) {
      const k = ch[c];
      out[i * 4 + c] = k ? (((px & k.m) >>> k.shift) * 255) / k.max : c === 3 ? 255 : 0;
    }
  }
  return out;
}

export function decodeBlocks(mip: Mip, format: 'bc1' | 'bc2' | 'bc3'): Uint8Array<ArrayBuffer> {
  const { data, width, height } = mip;
  const out = new Uint8Array(width * height * 4);
  const stride = format === 'bc1' ? 8 : 16;
  const pal = new Uint8Array(16), alpha = new Uint8Array(8);
  let p = 0;
  for (let by = 0; by < height; by += 4) for (let bx = 0; bx < width; bx += 4, p += stride) {
    const c = p + stride - 8;
    const c0 = data[c]! | (data[c + 1]! << 8), c1 = data[c + 2]! | (data[c + 3]! << 8);
    for (const [i, v] of [[0, c0], [1, c1]] as const) {
      pal[i * 4] = ((v >> 11) * 255) / 31; pal[i * 4 + 1] = (((v >> 5) & 63) * 255) / 63; pal[i * 4 + 2] = ((v & 31) * 255) / 31; pal[i * 4 + 3] = 255;
    }
    const four = format !== 'bc1' || c0 > c1;
    for (let k = 0; k < 3; k++) {
      const a = pal[k]!, b = pal[4 + k]!;
      pal[8 + k] = four ? (2 * a + b) / 3 : (a + b) / 2;
      pal[12 + k] = four ? (a + 2 * b) / 3 : 0;
    }
    pal[11] = 255; pal[15] = four ? 255 : 0;
    if (format === 'bc3') {
      const a0 = (alpha[0] = data[p]!), a1 = (alpha[1] = data[p + 1]!);
      for (let i = 2; i < 8; i++) alpha[i] = a0 > a1 ? ((8 - i) * a0 + (i - 1) * a1) / 7 : i < 6 ? ((6 - i) * a0 + (i - 1) * a1) / 5 : i === 6 ? 0 : 255;
    }
    for (let y = 0; y < 4 && by + y < height; y++) {
      const row = data[c + 4 + y]!;
      for (let x = 0; x < 4 && bx + x < width; x++) {
        const o = ((by + y) * width + bx + x) * 4, i = ((row >> (x * 2)) & 3) * 4;
        out[o] = pal[i]!; out[o + 1] = pal[i + 1]!; out[o + 2] = pal[i + 2]!; out[o + 3] = pal[i + 3]!;
        const t = y * 4 + x;
        if (format === 'bc2') out[o + 3] = ((data[p + (t >> 1)]! >> ((t & 1) * 4)) & 15) * 17;
        else if (format === 'bc3') {
          const bit = t * 3, byte = p + 2 + (bit >> 3);
          out[o + 3] = alpha[((data[byte]! | ((data[byte + 1] ?? 0) << 8)) >> (bit & 7)) & 7]!;
        }
      }
    }
  }
  return out;
}
