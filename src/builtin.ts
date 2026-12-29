import * as THREE from 'three';
import { writeAiLine } from './ac/ailine.ts';
import type { Kn5Material } from './ac/kn5.ts';
import { writeKn5, type MeshInput, type NodeInput } from './ac/kn5-writer.ts';
import { Pack } from './ac/pack.ts';

/**
 * A plain starter track and car so the game runs before any mod is imported.
 * They are written as real KN5 mods and go through exactly the same loader.
 */
export const BUILTIN_TRACK = 'builtin-track';
export const BUILTIN_CAR = 'builtin-car';
export const isBuiltin = (key: string) => key === BUILTIN_TRACK || key === BUILTIN_CAR;

type V = [number, number, number];

class Geo {
  positions: number[] = []; normals: number[] = []; uvs: number[] = []; indices: number[] = [];
  /** Counter-clockwise quad with a flat normal. */
  quad(a: V, b: V, c: V, d: V, uv: number[] = [0, 0, 1, 0, 1, 1, 0, 1]) {
    const u = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as V, w = [d[0] - b[0], d[1] - b[1], d[2] - b[2]] as V;
    const n: V = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const l = Math.hypot(...n) || 1, i = this.positions.length / 3;
    for (const p of [a, b, c, d]) { this.positions.push(...p); this.normals.push(n[0] / l, n[1] / l, n[2] / l); }
    this.uvs.push(...uv);
    this.indices.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }
  /** Quad seen from above when its corners run left, left-ahead, right-ahead, right. */
  floor(a: V, b: V, c: V, d: V, uv: number[]) { this.quad(d, c, b, a, [6, 7, 4, 5, 2, 3, 0, 1].map((i) => uv[i]!)); }
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, at: (p: V) => V = (p) => p) {
    const p = (x: number, y: number, z: number) => at([x, y, z]);
    this.quad(p(x0, y0, z1), p(x1, y0, z1), p(x1, y1, z1), p(x0, y1, z1));
    this.quad(p(x1, y0, z0), p(x0, y0, z0), p(x0, y1, z0), p(x1, y1, z0));
    this.quad(p(x1, y0, z1), p(x1, y0, z0), p(x1, y1, z0), p(x1, y1, z1));
    this.quad(p(x0, y0, z0), p(x0, y0, z1), p(x0, y1, z1), p(x0, y1, z0));
    this.quad(p(x0, y1, z1), p(x1, y1, z1), p(x1, y1, z0), p(x0, y1, z0));
    this.quad(p(x0, y0, z0), p(x1, y0, z0), p(x1, y0, z1), p(x0, y0, z1));
  }
  mesh(name: string, material: number, extra: Partial<MeshInput> = {}): MeshInput {
    return { name, material, positions: this.positions, normals: this.normals, uvs: this.uvs, indices: this.indices, ...extra };
  }
}

/** Uncompressed 32-bit DDS from a per-pixel function returning 0-255 RGB. */
function texture(size: number, px: (u: number, v: number, noise: number) => V): Uint8Array {
  const out = new Uint8Array(128 + size * size * 4), v = new DataView(out.buffer);
  out.set([0x44, 0x44, 0x53, 0x20]);
  for (const [o, x] of [[4, 124], [8, 0x100f], [12, size], [16, size], [20, size * 4], [28, 1], [76, 32], [80, 0x41], [88, 32], [92, 0xff0000], [96, 0xff00], [100, 0xff], [104, 0xff000000]] as const) v.setUint32(o, x, true);
  let seed = 7;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    seed = (seed * 16807) % 2147483647;
    const [r, g, b] = px(x / size, y / size, seed / 2147483647 - 0.5), o = 128 + (y * size + x) * 4;
    out[o] = b; out[o + 1] = g; out[o + 2] = r; out[o + 3] = 255;
  }
  return out;
}
/** Normal map of a height in texels, drawn as Assetto Corsa expects: red leans right, green leans down the picture. */
const relief = (size: number, height: (u: number, v: number) => number) => texture(size, (u, v) => {
  const e = 0.5 / size, x = height(u - e, v) - height(u + e, v), y = height(u, v - e) - height(u, v + e), l = Math.hypot(x, y, 1);
  return [127.5 + (x / l) * 127.5, 127.5 + (y / l) * 127.5, 127.5 + 127.5 / l];
});
const material = (name: string, tex: string, props: Record<string, number> = {}, shader = 'ksPerPixel', normal?: string): Kn5Material =>
  ({ name, shader, blend: 0, alphaTested: false, props: { ksAmbient: 0.45, ksDiffuse: 0.45, ...props }, samplers: { txDiffuse: tex, ...(normal && { txNormal: normal }) } });

// x, z, elevation. The start line is at the first point, with the grid on the straight behind it.
const CONTROL: V[] = [
  [0, 150, 0], [0, 270, 1], [32, 420, 4], [150, 500, 9], [275, 445, 13], [305, 325, 12], [395, 250, 9], [515, 285, 7], [605, 200, 4],
  [570, 55, 1], [430, 5, 0], [330, 70, 2], [235, 45, 4], [222, -70, 5], [125, -150, 3], [25, -110, 1], [0, 10, 0],
];
const HALF = 6.5;

export function buildBuiltinTrack(): Pack {
  const curve = new THREE.CatmullRomCurve3(CONTROL.map(([x, z, y]) => new THREE.Vector3(x, y, z)), true, 'centripetal');
  const count = Math.round(curve.getLength() / 4);
  curve.arcLengthDivisions = 2000;
  curve.updateArcLengths();
  const pts = Array.from({ length: count }, (_, i) => curve.getPointAt(i / count));
  const left = pts.map((_, i) => { // unit vector to the driver's left
    const t = pts[(i + 1) % count]!.clone().sub(pts[(i + count - 1) % count]!).setY(0).normalize();
    return new THREE.Vector3(t.z, 0, -t.x);
  });
  const bend = left.map((l, i) => l.dot(pts[(i + 4) % count]!.clone().sub(pts[i]!)) - l.dot(pts[i]!.clone().sub(pts[(i + count - 4) % count]!)));
  const at = (i: number, side: number, up: number): V => { const p = pts[i % count]!, l = left[i % count]!; return [p.x + l.x * side, p.y + up, p.z + l.z * side]; };

  const meshes: MeshInput[] = [];
  const CHUNK = 50;
  for (let from = 0; from < count; from += CHUNK) {
    const road = new Geo(), grass = new Geo(), kerb = new Geo(), wall = new Geo();
    for (let i = from; i < Math.min(from + CHUNK, count); i++) {
      const v0 = (i * 4) / 13, v1 = v0 + 4 / 13;
      road.floor(at(i, HALF, 0), at(i + 1, HALF, 0), at(i + 1, -HALF, 0), at(i, -HALF, 0), [0, v0, 0, v1, 1, v1, 1, v0]);
      for (const s of [1, -1]) {
        const strip = (g: Geo, a: number, ya: number, b: number, yb: number, uv: number[]) => s > 0
          ? g.floor(at(i, b, yb), at(i + 1, b, yb), at(i + 1, a, ya), at(i, a, ya), uv)
          : g.floor(at(i, -a, ya), at(i + 1, -a, ya), at(i + 1, -b, yb), at(i, -b, yb), uv);
        strip(grass, HALF, -0.02, 18, -0.12, [0, i / 2, 0, i / 2 + 0.5, 1.5, i / 2 + 0.5, 1.5, i / 2]);
        if (Math.abs(bend[i]!) > 0.5) strip(kerb, HALF - 0.1, 0.01, HALF + 1.1, 0.06, [0, i, 0, i + 1, 1, i + 1, 1, i]);
        const f = (k: number, d: number, y: number) => at(k, s * d, y);
        const [a, b] = s > 0 ? [i + 1, i] : [i, i + 1];
        const vw = [i / 2, 1, i / 2 + 0.5, 1, i / 2 + 0.5, 0, i / 2, 0];
        wall.quad(f(a, 17.6, -0.3), f(b, 17.6, -0.3), f(b, 17.6, 1), f(a, 17.6, 1), vw);
        wall.quad(f(a, 17.6, 1), f(b, 17.6, 1), f(b, 18, 1), f(a, 18, 1), vw);
        wall.quad(f(b, 18, -0.8), f(a, 18, -0.8), f(a, 18, 1), f(b, 18, 1), vw);
      }
    }
    const k = from / CHUNK;
    meshes.push(road.mesh(`1ROAD_${k}`, 0, { castShadows: false }), grass.mesh(`1GRASS_${k}`, 1, { castShadows: false }), wall.mesh(`1WALL_${k}`, 3));
    if (kerb.indices.length) meshes.push(kerb.mesh(`1KERB_${k}`, 2, { castShadows: false }));
  }

  // Scenery: rolling ground that stays under the verge near the road, and trees beyond the barrier.
  // Whatever looks solid has a name starting with a digit, which is how Assetto Corsa tells what can be hit.
  const nearest = (x: number, z: number) => {
    let d = Infinity, y = 0;
    for (let i = 0; i < count; i += 3) { const p = pts[i]!, e = (p.x - x) ** 2 + (p.z - z) ** 2; if (e < d) { d = e; y = p.y; } }
    return { d: Math.sqrt(d), y };
  };
  const height = (x: number, z: number) => {
    const { d, y } = nearest(x, z), far = Math.min(1, Math.max(0, (d - 34) / 160));
    return y - (d < 34 ? 1.2 : 1.2 * (1 - far)) + far * (10 + 9 * Math.sin(x / 90) * Math.cos(z / 110)) * Math.min(1, d / 200);
  };
  const STEP = 20, cols: number[][] = [];
  for (let gx = 0; gx <= 62; gx++) { cols.push([]); for (let gz = 0; gz <= 62; gz++) cols[gx]!.push(height(gx * STEP - 320, gz * STEP - 440)); }
  const ground = new Geo();
  const corner = (gx: number, gz: number): V => [gx * STEP - 320, cols[gx]![gz]!, gz * STEP - 440];
  for (let gx = 0; gx < 62; gx++) for (let gz = 0; gz < 62; gz++) {
    ground.quad(corner(gx, gz), corner(gx, gz + 1), corner(gx + 1, gz + 1), corner(gx + 1, gz), [gx * 1.5, gz * 1.5, gx * 1.5, gz * 1.5 + 1.5, gx * 1.5 + 1.5, gz * 1.5 + 1.5, gx * 1.5 + 1.5, gz * 1.5]);
  }
  meshes.push(ground.mesh('1GRASS_terrain', 1, { castShadows: false }));
  const trees = new Geo(), trunks = new Geo();
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 700; i++) {
    const x = rnd() * 1100 - 250, z = rnd() * 1000 - 330, { d } = nearest(x, z);
    if (d < 28 || d > 190) continue;
    const y = height(x, z) - 0.5, h = 6 + rnd() * 6;
    for (const [base, r, top] of [[1, 0.27, 0.7], [h * 0.4, 0.19, 1]] as const) for (let k = 0; k < 6; k++) {
      const a0 = (k / 6) * 6.283, a1 = ((k + 1) / 6) * 6.283, tip: V = [x, y + h * top, z];
      trees.quad([x + Math.sin(a0) * h * r, y + base, z + Math.cos(a0) * h * r], [x + Math.sin(a1) * h * r, y + base, z + Math.cos(a1) * h * r], tip, tip);
    }
    const t = 0.02 * h + 0.08, foot: V[] = [[x + t, y - 0.7, z + t], [x + t, y - 0.7, z - t], [x - t, y - 0.7, z - t], [x - t, y - 0.7, z + t]];
    for (let k = 0; k < 4; k++) { const [a, b] = [foot[k]!, foot[(k + 1) % 4]!]; trunks.quad(a, b, [b[0], y + 1.6, b[2]], [a[0], y + 1.6, a[2]]); }
  }
  meshes.push(trees.mesh('trees', 4), trunks.mesh('1TRUNKS', 5));
  const gantry = new Geo(), stand = new Geo();
  const p0 = pts[0]!, l0 = left[0]!, local = (p: V): V => [p0.x + l0.x * p[0] + -l0.z * p[2], p0.y + p[1], p0.z + l0.z * p[0] + l0.x * p[2]];
  gantry.box(8.2, -0.2, -0.3, 8.8, 6, 0.3, local);
  gantry.box(-8.8, -0.2, -0.3, -8.2, 6, 0.3, local);
  gantry.box(-8.8, 5, -0.4, 8.8, 6.4, 0.4, local);
  for (let k = 0; k < 6; k++) stand.box(-22 - k * 1.6, -1.2, -80, -20.4 - k * 1.6, 0.6 + k * 0.9, 20, local);
  stand.box(-31, 9, -80, -21, 9.3, 20, local);
  meshes.push(gantry.mesh('1GANTRY', 6), stand.mesh('1STAND', 3));
  const line = new Geo();
  line.floor(at(0, HALF, 0.015), local([HALF, 0.015, 1.2]), local([-HALF, 0.015, 1.2]), at(0, -HALF, 0.015), [0, 0, 0, 1, 8, 1, 8, 0]);
  meshes.push(line.mesh('startline', 6, { castShadows: false }));

  const marker = (name: string, p: V, heading: number): NodeInput => ({ name, matrix: new THREE.Matrix4().makeRotationY(heading).setPosition(...p).elements });
  const nodes: NodeInput[] = [marker('AC_TIME_0_L', at(0, 10, 0), 0), marker('AC_TIME_0_R', at(0, -10, 0), 0)];
  for (let i = 0; i < 16; i++) {
    const k = count - 3 - i * 2, l = left[k]!;
    nodes.push(marker(`AC_START_${i}`, at(k, i % 2 ? -2.8 : 2.8, 0), Math.atan2(-l.z, l.x)));
  }

  const grey = (v: number, t = 1): V => [v * t, v * t, v * t];
  const kn5 = writeKn5([
    { name: 'road.dds', data: texture(256, (u, _v, n) => (Math.abs(u - 0.5) > 0.47 && Math.abs(u - 0.5) < 0.485 ? grey(215 + n * 30) : grey(82 + n * 26 - 10 * Math.cos((u - 0.5) * 18)))) },
    { name: 'grass.dds', data: texture(128, (_u, _v, n) => [92 + n * 34, 118 + n * 40, 58 + n * 24]) },
    { name: 'kerb.dds', data: texture(32, (_u, v, n) => (v < 0.5 ? [196 + n * 16, 44, 36] : grey(226 + n * 16))) },
    { name: 'wall.dds', data: texture(64, (u, v, n) => (v < 0.22 ? (u < 0.5 ? [236, 190, 24] : [30, 32, 36]) : grey(172 + n * 18))) },
    // Cast sections with an open joint and a groove under the painted band; kerbs with a rib every half metre.
    { name: 'wall_nm.dds', data: relief(128, (u, v) => 2.5 * Math.min(1, Math.abs(((u * 2) % 1) - 0.5) * 40) + 2 * Math.min(1, Math.abs(v - 0.25) * 40) + 0.25 * Math.sin(u * 82) * Math.sin(v * 25 + u * 19)) },
    { name: 'kerb_nm.dds', data: relief(64, (_u, v) => 1.6 * Math.abs(Math.sin(v * 8 * Math.PI))) },
    { name: 'tree.dds', data: texture(32, (_u, v, n) => [48 + v * 34 + n * 14, 78 + v * 34 + n * 18, 44 + v * 12]) },
    { name: 'trunk.dds', data: texture(16, (_u, _v, n) => [86 + n * 26, 66 + n * 20, 48 + n * 16]) },
    { name: 'check.dds', data: texture(32, (u, v) => ((u < 0.5) === (v < 0.5) ? grey(240) : grey(28))) },
  ], [material('road', 'road.dds'), material('grass', 'grass.dds'), material('kerb', 'kerb.dds', {}, 'ksPerPixelNM', 'kerb_nm.dds'), material('wall', 'wall.dds', {}, 'ksPerPixelNM', 'wall_nm.dds'), material('tree', 'tree.dds'), material('trunk', 'trunk.dds'), material('check', 'check.dds')],
  { name: 'raceway', children: [...meshes, ...nodes] });

  return Pack.build({ kind: 'track', id: 'raceway', name: 'Starter Raceway', layouts: [{ id: '', name: 'Starter Raceway', length: `${(curve.getLength() / 1000).toFixed(1)} km` }] },
    [{ path: 'raceway.kn5', data: kn5 }, { path: 'ai/fast_lane.ai', data: writeAiLine(pts, HALF) }]);
}

const PAINT: Record<string, V> = { Signal: [226, 58, 32], Marshal: [244, 196, 20], Cobalt: [28, 82, 200], Pine: [22, 104, 74], Chalk: [226, 226, 220], Graphite: [58, 62, 68], Lilac: [156, 130, 214], Teal: [24, 160, 168] };

export function buildBuiltinCar(): Pack {
  const paint = new Geo(), glass = new Geo(), dark = new Geo(), tyre = new Geo(), rim = new Geo(), lamp = new Geo(), tail = new Geo();
  // Lower body stations front to back: z, half width, bottom, shoulder height.
  const hull: [number, number, number, number][] = [[2.15, 0.72, 0.24, 0.44], [1.95, 0.9, 0.17, 0.6], [1.0, 0.95, 0.16, 0.76], [0.55, 0.96, 0.16, 0.84], [-0.9, 0.97, 0.16, 0.9], [-1.7, 0.96, 0.22, 0.94], [-2.1, 0.86, 0.34, 0.88]];
  const ring = ([z, w, b, t]: (typeof hull)[number]): V[] => [[w * 0.9, b, z], [w, b + 0.14, z], [w, t - 0.14, z], [w * 0.84, t, z], [-w * 0.84, t, z], [-w, t - 0.14, z], [-w, b + 0.14, z], [-w * 0.9, b, z]];
  for (let i = 0; i + 1 < hull.length; i++) {
    const f = ring(hull[i]!), r = ring(hull[i + 1]!);
    for (let k = 0; k < 7; k++) (k === 0 || k === 6 ? dark : paint).quad(f[k]!, r[k]!, r[k + 1]!, f[k + 1]!);
    dark.quad(f[7]!, r[7]!, r[0]!, f[0]!);
  }
  const cap = (g: Geo, r: V[], front: boolean) => { for (const [a, b, c, d] of [[0, 1, 6, 7], [1, 2, 5, 6], [2, 3, 4, 5]] as const) front ? g.quad(r[a]!, r[b]!, r[c]!, r[d]!) : g.quad(r[d]!, r[c]!, r[b]!, r[a]!); };
  cap(paint, ring(hull[0]!), true);
  cap(paint, ring(hull.at(-1)!), false);
  // Cabin: glass sides with a painted roof.
  const cabin: [number, number, number][] = [[0.75, 0.78, 0.8], [0.0, 0.62, 1.24], [-0.75, 0.6, 1.25], [-1.6, 0.74, 0.92]];
  const base = [0.82, 0.86, 0.9, 0.92];
  for (let i = 0; i < 3; i++) {
    const [z0, w0, y0] = cabin[i]!, [z1, w1, y1] = cabin[i + 1]!, b0 = base[i]!, b1 = base[i + 1]!;
    (i === 1 ? paint : glass).quad([w0, y0, z0], [w1, y1, z1], [-w1, y1, z1], [-w0, y0, z0]);
    for (const s of [1, -1]) {
      const q: V[] = [[s * 0.8, b0 - 0.02, z0], [s * 0.8, b1 - 0.02, z1], [s * w1, y1, z1], [s * w0, y0, z0]];
      s > 0 ? glass.quad(q[0]!, q[1]!, q[2]!, q[3]!) : glass.quad(q[3]!, q[2]!, q[1]!, q[0]!);
    }
  }
  dark.box(-0.8, 1.14, -2.12, 0.8, 1.18, -1.8);
  for (const s of [0.55, -0.55]) dark.box(s - 0.03, 0.88, -2.0, s + 0.03, 1.15, -1.9);
  dark.box(-0.86, 0.13, 1.9, 0.86, 0.17, 2.25);
  for (const s of [1, -1]) {
    lamp.box(s * 0.66 - 0.17, 0.44, 2.0, s * 0.66 + 0.17, 0.52, 2.09);
    tail.box(s * 0.6 - 0.2, 0.68, -2.12, s * 0.6 + 0.2, 0.76, -2.0);
    paint.box(s * 0.98 - 0.09, 0.9, 0.42, s * 0.98 + 0.09, 1.0, 0.54);
  }
  const R = 0.33, W = 0.13, N = 20;
  for (let k = 0; k < N; k++) {
    const p = (a: number, r: number, x: number): V => [x, Math.cos((a / N) * 6.2832) * r, Math.sin((a / N) * 6.2832) * r];
    tyre.quad(p(k, R, W), p(k + 1, R, W), p(k + 1, R, -W), p(k, R, -W));
    for (const x of [W, -W]) {
      const q: V[] = [p(k, R * 0.68, x), p(k + 1, R * 0.68, x), p(k + 1, R, x), p(k, R, x)];
      const c: V = [x * 0.75, 0, 0], h: V[] = [c, c, p(k + 1, R * 0.68, x), p(k, R * 0.68, x)];
      const spoke = k % 4 < 2 ? rim : tyre;
      x < 0 ? (tyre.quad(q[0]!, q[1]!, q[2]!, q[3]!), spoke.quad(h[0]!, h[1]!, h[2]!, h[3]!)) : (tyre.quad(q[3]!, q[2]!, q[1]!, q[0]!), spoke.quad(h[3]!, h[2]!, h[1]!, h[0]!));
    }
  }
  const wheels = ([['LF', 0.9, 1.33], ['RF', -0.9, 1.33], ['LR', 0.91, -1.27], ['RR', -0.91, -1.27]] as const).map(([n, x, z]): NodeInput => ({
    name: `WHEEL_${n}`, matrix: new THREE.Matrix4().makeTranslation(x, R, z).elements, children: [tyre.mesh(`tyre_${n}`, 6), rim.mesh(`rim_${n}`, 3)],
  }));
  const flat = (c: V) => texture(4, () => c);
  const kn5 = writeKn5([
    { name: 'paint.dds', data: flat(PAINT.Signal!) }, { name: 'glass.dds', data: flat([24, 30, 36]) }, { name: 'dark.dds', data: flat([30, 31, 33]) },
    { name: 'rim.dds', data: flat([176, 180, 184]) }, { name: 'lamp.dds', data: flat([250, 246, 224]) }, { name: 'tail.dds', data: flat([200, 20, 24]) },
    { name: 'tyre_nm.dds', data: relief(32, (_u, v) => 1.2 * Math.min(1, Math.abs(((v * 4) % 1) - 0.5) * 4)) },
  ], [
    material('paint', 'paint.dds', { fresnelMaxLevel: 0.55, ksSpecularEXP: 120 }, 'ksPerPixelMultiMap'), material('glass', 'glass.dds', { fresnelMaxLevel: 0.75, ksSpecularEXP: 220 }),
    material('dark', 'dark.dds'), material('rim', 'rim.dds', { fresnelMaxLevel: 0.6 }), material('lamp', 'lamp.dds', { fresnelMaxLevel: 0.4 }), material('tail', 'tail.dds', { fresnelMaxLevel: 0.4 }), material('tyre', 'dark.dds', {}, 'ksPerPixelNM', 'tyre_nm.dds'),
  ], { name: 'starter', children: [paint.mesh('body', 0), glass.mesh('glass', 1), dark.mesh('trim', 2), lamp.mesh('lamps', 4), tail.mesh('tails', 5), ...wheels] });
  return Pack.build({
    kind: 'car', id: 'starter', name: 'Starter GT', skins: Object.keys(PAINT),
    specs: { mass: 1240, power: 340e3, topSpeed: 78, drive: 'RWD', gears: 6, maxRpm: 7800, class: 'sports' },
  }, [{ path: 'starter.kn5', data: kn5 }, ...Object.entries(PAINT).map(([n, c]) => ({ path: `skins/${n}/paint.dds`, data: flat(c) as Uint8Array<ArrayBuffer> }))]);
}
