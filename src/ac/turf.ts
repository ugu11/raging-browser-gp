import * as THREE from 'three';
import type { Mip } from './dds.ts';
import type { Kn5Material } from './kn5.ts';
import { growing } from './surface.ts';

type RGB = [number, number, number];
/** Average colour of a picture, linear. */
export function meanOf({ data, width, height }: Mip): RGB {
  const sum: RGB = [0, 0, 0], n = width * height, c = new THREE.Color();
  for (let i = 0; i < n * 4; i += 4) { c.setRGB(data[i]! / 255, data[i + 1]! / 255, data[i + 2]! / 255, THREE.SRGBColorSpace); sum[0] += c.r; sum[1] += c.g; sum[2] += c.b; }
  return sum.map((v) => v / n) as RGB;
}
/** Average as stored, for detail layers, which AC blends in gamma space. */
function plainMean({ data, width, height }: Mip): RGB {
  const sum: RGB = [0, 0, 0], n = width * height;
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) sum[k]! += data[i * 4 + k]! / 255;
  return sum.map((v) => v / n) as RGB;
}
const wrap = (v: number, n: number) => Math.min(n - 1, Math.floor((v - Math.floor(v)) * n));

/** The colour of a grass material anywhere on it, from small copies of its textures: what blades growing there should look like. */
export class Turf {
  private mask: Mip | null;
  private layers: (RGB | null)[];
  private magic: number;
  private level: number;
  private mean: RGB = [0.1, 0.15, 0.045];
  private picture: Mip | null = null;
  /** Mostly green. Bits of such a picture that are not are paths, roofs and the like. */
  private green = false;
  /** Set while the picture is in a format only the GPU reads. */
  unread: THREE.Texture | null = null;
  constructor(picture: Mip | null, map: THREE.Texture | null, level: number, mask: Mip | null = null, layers: (Mip | null)[] = [], magic = 1) {
    this.level = level; this.mask = mask; this.magic = magic;
    this.layers = layers.map((l) => l && plainMean(l));
    if (picture) this.fill(picture); else this.unread = map;
  }
  fill(picture: Mip) { this.picture = picture; this.mean = meanOf(picture); this.unread = null;
    let n = 0;
    const c = new THREE.Color();
    for (let i = 0; i < 64; i++) if (growing(...this.at((i % 8) / 8, (i >> 3) / 8, c).toArray() as RGB)) n++;
    this.green = n > 40;
  }
  /** Whether something of this colour, from `at`, is grass here. */
  grows(c: THREE.Color) { return !this.green || growing(c.r, c.g, c.b); }
  /** Mostly the average, so that tufts do not turn into a pixelated copy of the picture. */
  at(u: number, v: number, out: THREE.Color): THREE.Color {
    const p = this.picture, [r, g, b] = this.mean;
    if (p) {
      const i = (wrap(v, p.height) * p.width + wrap(u, p.width)) * 4;
      out.setRGB(p.data[i]! / 255, p.data[i + 1]! / 255, p.data[i + 2]! / 255, THREE.SRGBColorSpace);
      // A picture of a whole valley has places of its own; one of a square metre only has blades.
      out.setRGB(out.r * 0.6 + r * 0.4, out.g * 0.6 + g * 0.4, out.b * 0.6 + b * 0.4);
    } else out.setRGB(r, g, b);
    if (this.mask && this.layers.some(Boolean)) {
      const m = this.mask, i = (wrap(v, m.height) * m.width + wrap(u, m.width)) * 4, sum = [0, 0, 0];
      let w = 0;
      this.layers.forEach((l, k) => { if (l) { const a = m.data[i + k]! / 255; w += a; for (let c = 0; c < 3; c++) sum[c]! += l[c]! * a; } });
      const f = (c: number) => ((sum[c]! / Math.max(w, 1)) * this.magic) ** 2.2;
      out.setRGB(out.r * f(0), out.g * f(1), out.b * f(2));
    }
    return out.multiplyScalar(this.level);
  }
}

/** A road picture that is already darker along the middle than beside it, which is how most tracks draw their own rubber. */
export function hasBand({ data, width, height }: Mip): boolean {
  // Looks both ways, because roads are mapped along either side of a picture. White lines are left out.
  const lum = (x: number, y: number) => { const i = (y * width + x) * 4; return data[i]! * 0.3 + data[i + 1]! * 0.59 + data[i + 2]! * 0.11; };
  const profile = (n: number, m: number, at: (i: number, j: number) => number) => {
    const all = Array.from({ length: n * m }, (_, k) => at(k % n, Math.floor(k / n))).sort((a, b) => a - b), cap = all[all.length >> 1]! * 1.3;
    const halves = [new Float64Array(8), new Float64Array(8)] as const;
    let mean = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) { const v = Math.min(cap, at(i, j)); mean += v / n / m; halves[j * 2 < m ? 0 : 1][Math.floor((i / n) * 8)]! += (v * 16) / n / m; }
    // The same in both halves, or it is only a patchy picture.
    return mean > 0 && halves[0].reduce((s, v, i) => s + (v / mean - 1) * (halves[1][i]! / mean - 1), 0) / 8 > 0.0016;
  };
  return width >= 16 && height >= 16 && (profile(width, height, lum) || profile(height, width, (i, j) => lum(j, i)));
}

export const layersOf = (m: Kn5Material) => (['R', 'G', 'B', 'A'] as const).map((n) => m.samplers[`txDetail${n}`]);
