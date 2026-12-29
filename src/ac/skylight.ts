import * as THREE from 'three';
import { INNER, LAYER, noSky, PX, sky, TABLE, TALL } from './shade.ts';
import type { Track } from './track.ts';

const { smoothstep } = THREE.MathUtils;

/** Squares of ground at most. With their table that is 32 MB. */
const MOST = 510;
/** Metres beside the line that get shade, and how far away something still counts. */
const BAND = 48, FAR = 16;
/** Metres along one side of a square: the first that keeps within the limits. Half a metre per point on most circuits, one and a half on the longest. */
const SIDES = [48, 64, 80, 100, 128, 160, 200, 260, 340, 450];
const WAYS = 8, BINS = 8;
/** How far out the surroundings are looked at, metres, and how coarsely: each level has points twice as wide. Wide enough that no thin wall slips through between two steps. */
const STEPS = [[0.35, 0], [0.9, 1], [1.6, 1], [2.6, 2], [4.2, 2], [6.8, 3], [10.5, 3], [15, 3]] as const;
/** Something this low is part of the ground: kerbs, ripples, the edge of a road. */
const LOW = 0.25;
/** Nothing fits between surfaces closer than this, so the lower one is not where anybody is. */
const ROOM = 2.2;
const KEEP = 6;

interface Part { pos: ArrayLike<number>; index: ArrayLike<number>; first: number; /** share of the light it stops */ solid: number; plant: boolean }
type Source = Pick<Track, 'group' | 'spline' | 'spawns'>;

/** Leaves let a good part of the light through, wire fences most of it. */
function solidity(m: THREE.Material) { return m.alphaTest > 0 ? (m.userData.leaf ? 0.6 : 0.3) : 1; }

/** Where the map goes: squares near the line, the ones a driver reaches first in front. */
export function squares({ spline, spawns, group }: Source): { side: number; cells: [number, number][] } {
  const at: [number, number][] = [];
  if (spline) {
    const { x, z } = spline.line, from = !spline.closed ? 0 : spline.locate(spawns[0]!.position.x, spawns[0]!.position.y, spawns[0]!.position.z).s - 60;
    const count = Math.min(x.length * 2, Math.ceil(spline.length / 8));
    for (let i = 0; i < count; i++) { const p = spline.sample(from + (i / count) * spline.length); at.push([p.x, p.z]); }
  } else {
    for (const s of spawns) at.push([s.position.x, s.position.z]);
    // No line to go by, so along whatever is paved.
    for (const m of group.children as THREE.Mesh<THREE.BufferGeometry, THREE.Material>[]) if (m.material.userData.paved) {
      const p = m.geometry.getAttribute('position'), step = Math.max(1, Math.floor(p.count / 60));
      for (let i = 0; i < p.count; i += step) at.push([p.getX(i), p.getZ(i)]);
    }
    const [x, z] = at[0]!;
    at.sort((a, b) => Math.hypot(a[0] - x, a[1] - z) - Math.hypot(b[0] - x, b[1] - z));
  }
  for (const side of SIDES) {
    const seen = new Set<string>(), cells: [number, number][] = [], r = Math.ceil(BAND / side);
    let i0 = Infinity, i1 = -Infinity, j0 = Infinity, j1 = -Infinity;
    for (const [x, z] of at) {
      const ci = Math.floor(x / side), cj = Math.floor(z / side);
      for (let i = ci - r; i <= ci + r; i++) for (let j = cj - r; j <= cj + r; j++) {
        if (Math.hypot(Math.max(i * side - x, 0, x - (i + 1) * side), Math.max(j * side - z, 0, z - (j + 1) * side)) > BAND || seen.has(`${i},${j}`)) continue;
        seen.add(`${i},${j}`); cells.push([i, j]);
        i0 = Math.min(i0, i); i1 = Math.max(i1, i); j0 = Math.min(j0, j); j1 = Math.max(j1, j);
      }
    }
    const fits = i1 - i0 < LAYER && j1 - j0 < LAYER;
    if ((cells.length <= MOST && fits) || side === SIDES.at(-1)) return { side, cells: cells.filter(([i, j]) => i - i0 < LAYER && j - j0 < LAYER).slice(0, MOST) };
  }
  return { side: 1, cells: [] };
}

/**
 * Works out the light the sky leaves on the ground around a track, a little at a time. Every square of ground is turned into
 * columns seen from above: where the ground is, and from which height to which something stands or hangs over it. Looking around
 * in those costs some hundred times less than a ray each, and copes with triangles of any size.
 */
export class Skylight {
  readonly side: number;
  readonly cells: [number, number][];
  readonly texture: THREE.DataArrayTexture;
  /** Squares finished so far. */
  done = 0;
  finished = false;
  private origin: [number, number];
  private low = Infinity;
  private data: Uint8Array<ArrayBuffer>;
  private steps: Generator<void>;
  /** Squares that are still fading in. */
  private fading: { at: number; from: number }[] = [];
  private quiet = false;
  private clock = 0;

  constructor(track: Source) {
    const { side, cells } = squares(track);
    this.side = side; this.cells = cells;
    this.origin = [Math.min(...cells.map((c) => c[0])), Math.min(...cells.map((c) => c[1]))];
    this.data = new Uint8Array(LAYER * LAYER * 4 * (TABLE + Math.ceil(cells.length / 4)));
    this.texture = new THREE.DataArrayTexture(this.data, LAYER, LAYER, TABLE + Math.ceil(cells.length / 4));
    this.texture.minFilter = this.texture.magFilter = THREE.LinearFilter;
    this.texture.needsUpdate = true;
    this.steps = this.run(track);
  }
  /** Makes everything that is lit use this map. */
  use() {
    sky.map.value = this.texture;
    sky.grid.value.set(this.origin[0] * this.side, this.origin[1] * this.side, this.cells.length ? 1 / this.side : 0, this.low === Infinity ? 0 : this.low);
  }
  /** Goes on for so many milliseconds. Returns whether there is more to do. */
  work(ms: number): boolean {
    if (this.finished) return false;
    const end = performance.now() + ms;
    do if (this.steps.next().done) this.finished = true; while (!this.finished && performance.now() < end);
    return !this.finished;
  }
  /** While driving: goes on in small steps, and lets what is new come in slowly. */
  update(dt: number) {
    this.quiet = true;
    this.clock += dt;
    this.work(1.5);
    if (!this.fading.length) return;
    for (const f of this.fading) this.data[f.at] = Math.min(255, Math.max(1, ((this.clock - f.from) / 2.5) * 255));
    this.fading = this.fading.filter((f) => this.data[f.at]! < 255);
    this.changed(0);
  }
  private changed(layer: number) { this.texture.addLayerUpdate(layer); this.texture.needsUpdate = true; }
  dispose() { if (sky.map.value === this.texture) noSky(); this.texture.dispose(); }

  /** What is left of the light at a place, 0..1, as the ground gets it. For tests, and 1 where nothing is known. */
  at(x: number, z: number, up: 0 | 3 = 0): number { const t = this.find(x, z); return t ? this.data[t.texel + (up ? 1 : 0)]! / 255 : 1; }
  /** Whether rain gets to a place, 0..1: not under a bridge or a roof. The same as `rainedOn` in shade.ts. */
  rained(x: number, y: number, z: number): number {
    const t = this.find(x, z), { data } = this;
    if (!t) return 1;
    const b = LAYER * LAYER * 4 + t.square, ground = this.low + (data[b]! + data[b + 1]! * 256) * 0.125 + (data[t.texel + 3]! / 255) * data[t.square + 3]!, over = y - ground - (data[t.texel + 2]! / 255) * TALL;
    const open = Math.max(smoothstep(data[t.texel + 1]! / 255, 0.35, 0.65), smoothstep(over, -2, -1));
    return 1 + (open - 1) * (data[t.square + 2]! / 255);
  }
  /** Where the table and the picture have a place, as offsets into the data. */
  private find(x: number, z: number) {
    const { side, origin, data } = this, u = x / side - origin[0], v = z / side - origin[1], i = Math.floor(u), j = Math.floor(v), square = (j * LAYER + i) * 4;
    if (i < 0 || j < 0 || i >= LAYER || j >= LAYER || !data[square + 2]) return null;
    const slot = data[square]! + data[square + 1]! * 256, px = (slot % 2) * PX + 1 + Math.floor((u - i) * INNER), py = (Math.floor(slot / 2) % 2) * PX + 1 + Math.floor((v - j) * INNER);
    return { square, texel: ((TABLE + Math.floor(slot / 4)) * LAYER * LAYER + py * LAYER + px) * 4 };
  }

  private *run({ group, spline, spawns }: Source): Generator<void> {
    const { side, cells, origin } = this, slotOf = new Map(cells.map(([i, j], k) => [i * 65536 + j, k])), e = side / INNER, edge = Math.ceil(FAR / e / 8 + 1) * 8, n = PX + edge * 2;
    if (!cells.length) return;
    // Which triangles belong to which square.
    const parts: Part[] = [], head = new Int32Array(cells.length).fill(-1);
    let next = new Int32Array(1 << 18), what = new Int32Array(1 << 18), links = 0, total = 0;
    const wide = edge * e + e;
    for (const m of group.children as THREE.Mesh<THREE.BufferGeometry, THREE.Material>[]) {
      if (m.userData.far || m.material.transparent) continue;
      const g = m.geometry, pos = g.getAttribute('position').array, index = g.index!.array, s = g.boundingSphere!, r = s.radius + wide;
      let near = false;
      for (let i = Math.floor((s.center.x - r) / side); !near && i <= (s.center.x + r) / side; i++) for (let j = Math.floor((s.center.z - r) / side); !near && j <= (s.center.z + r) / side; j++) near = slotOf.has(i * 65536 + j);
      if (!near) continue;
      parts.push({ pos, index, first: total, solid: solidity(m.material), plant: !!m.material.userData.leaf });
      for (let t = 0; t + 2 < index.length; t += 3, total++) {
        const a = index[t]! * 3, b = index[t + 1]! * 3, c = index[t + 2]! * 3;
        const x0 = Math.floor((Math.min(pos[a]!, pos[b]!, pos[c]!) - wide) / side), x1 = Math.floor((Math.max(pos[a]!, pos[b]!, pos[c]!) + wide) / side);
        const z0 = Math.floor((Math.min(pos[a + 2]!, pos[b + 2]!, pos[c + 2]!) - wide) / side), z1 = Math.floor((Math.max(pos[a + 2]!, pos[b + 2]!, pos[c + 2]!) + wide) / side);
        for (let i = x0; i <= x1; i++) for (let j = z0; j <= z1; j++) {
          const k = slotOf.get(i * 65536 + j);
          if (k === undefined) continue;
          if (links === next.length) { const grow = (o: Int32Array) => { const w = new Int32Array(o.length * 2); w.set(o); return w; }; next = grow(next); what = grow(what); }
          next[links] = head[k]!; what[links] = total; head[k] = links++;
        }
        if (!(total & 4095)) yield;
      }
    }
    // Heights of the line, to tell the ground from roofs above it and whatever lies below.
    const refs: [number, number, number][] = [];
    if (spline) for (let i = 0, c = Math.ceil(spline.length / 6); i < c; i++) { const p = spline.sample((i / c) * spline.length); refs.push([p.x, p.y, p.z]); }
    else for (const s of spawns) refs.push(s.position.toArray());
    this.low = Math.min(...refs.map((r) => r[1])) - 1000;
    this.use();

    const bake = new Bake(n, edge, e), out = new Uint8Array(PX * PX * 4), tri = new Float64Array(9);
    for (const [k, [ci, cj]] of cells.entries()) {
      const x0 = ci * side - e * (1 + edge), z0 = cj * side - e * (1 + edge);
      bake.begin(x0, z0, refs, !spline);
      for (const pass of [0, 1] as const) {
        let part = 0, count = 0;
        for (let l = head[k]!; l >= 0; l = next[l]!) {
          const t = what[l]!;
          while (t < parts[part]!.first) part--;
          while (part + 1 < parts.length && t >= parts[part + 1]!.first) part++;
          const p = parts[part]!, o = (t - p.first) * 3;
          if (!pass && p.solid < 1) continue;
          for (let c = 0; c < 3; c++) { const i = p.index[o + c]! * 3; tri[c * 3] = (p.pos[i]! - x0) / e; tri[c * 3 + 1] = p.pos[i + 1]!; tri[c * 3 + 2] = (p.pos[i + 2]! - z0) / e; }
          if (pass) bake.stand(tri, p.solid, p.plant); else bake.lie(tri);
          if (!(++count & 511)) yield;
        }
        if (pass) bake.gather(); else bake.settle();
        yield;
      }
      for (const all of [false, true]) for (let y = 0; y < PX; y += 4) { bake.look(y, y + 4, all); yield; }
      const lonely = (di: number, dj: number) => !slotOf.has((ci + di) * 65536 + cj + dj);
      const { base, range } = bake.write(out, lonely);
      this.put(k, out, base, range);
      this.done = k + 1;
      yield;
    }
  }
  private put(k: number, px: Uint8Array, base: number, range: number) {
    const { data, cells, origin } = this, layer = TABLE + (k >> 2), o = (layer * LAYER * LAYER + ((k >> 1) & 1) * PX * LAYER + (k & 1) * PX) * 4;
    for (let y = 0; y < PX; y++) data.set(px.subarray(y * PX * 4, (y + 1) * PX * 4), o + y * LAYER * 4);
    const t = ((cells[k]![1] - origin[1]) * LAYER + cells[k]![0] - origin[0]) * 4, b = t + LAYER * LAYER * 4, h = Math.round((base - this.low) * 8);
    data[t] = k & 255; data[t + 1] = k >> 8; data[t + 2] = this.quiet ? 1 : 255; data[t + 3] = range;
    data[b] = h & 255; data[b + 1] = h >> 8;
    if (this.quiet) this.fading.push({ at: t + 2, from: this.clock });
    this.changed(layer); this.changed(0); this.changed(1);
  }
}

/** One square of ground with its surroundings, as columns. */
class Bake {
  private n: number; private edge: number; private e: number;
  /** Heights of flat surfaces found in each column, and how many. */
  private flats: Float32Array; private count: Uint8Array;
  private ref: Float32Array;
  readonly ground: Float32Array;
  /** What stands in each column on every level: how much of it is filled, and that times where it starts and ends. */
  private full: Float32Array[] = []; private from: Float32Array[] = []; private to: Float32Array[] = [];
  private leaf: Float32Array; private leafFrom: Float32Array; private leafTo: Float32Array;
  private leaves = false;
  private busy: Uint8Array; private inner: Uint8Array;
  /** Where something solid stands, at half the detail. */
  private hard: Uint8Array;
  private open = new Float32Array(PX * PX); private higher = new Float32Array(PX * PX); private tall = new Float32Array(PX * PX);
  /** For each of four turns, each way and each step: columns across, columns down, and both as an index. */
  private ways = new Float64Array(4 * WAYS * STEPS.length * 3);
  private bins = new Float32Array(BINS); private upper = new Float32Array(BINS);
  constructor(n: number, edge: number, e: number) {
    this.n = n; this.edge = edge; this.e = e;
    this.flats = new Float32Array(n * n * KEEP); this.count = new Uint8Array(n * n); this.ref = new Float32Array((n / 8) ** 2); this.ground = new Float32Array(n * n);
    for (let l = 0, m = n; l < 4; l++, m >>= 1) { this.full.push(new Float32Array(m * m)); this.from.push(new Float32Array(m * m)); this.to.push(new Float32Array(m * m)); }
    this.leaf = new Float32Array(n * n); this.leafFrom = new Float32Array(n * n); this.leafTo = new Float32Array(n * n);
    this.busy = new Uint8Array((n / 8) ** 2); this.inner = new Uint8Array(n * n); this.hard = new Uint8Array((n >> 1) ** 2);
    for (let w = 0; w < WAYS * 4; w++) for (let k = 0; k < STEPS.length; k++) {
      const a = (((w % WAYS) + Math.floor(w / WAYS) / 4) / WAYS) * 6.283185, u = (Math.cos(a) * STEPS[k]![0]) / e, v = (Math.sin(a) * STEPS[k]![0]) / e;
      this.ways.set([u, v, Math.round(v) * n + Math.round(u)], (w * STEPS.length + k) * 3);
    }
  }
  begin(x0: number, z0: number, refs: [number, number, number][], anywhere: boolean) {
    const { n, e, ref } = this, m = n / 8, half = (n * e) / 2, reach = half * 1.5 + 60;
    const near = refs.filter((r) => Math.max(Math.abs(r[0] - x0 - half), Math.abs(r[2] - z0 - half)) < reach), some = near.length ? near : refs;
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) {
      const x = x0 + (i + 0.5) * 8 * e, z = z0 + (j + 0.5) * 8 * e;
      let best = Infinity, y = Infinity;
      for (const r of some) best = Math.min(best, (r[0] - x) ** 2 + (r[2] - z) ** 2);
      // Where the track crosses itself, the lower road is the one in the shade of the other.
      const more = (Math.sqrt(best) + (anywhere ? 0 : 12)) ** 2;
      for (const r of some) if ((r[0] - x) ** 2 + (r[2] - z) ** 2 <= more) y = Math.min(y, r[1]);
      ref[j * m + i] = y;
    }
    this.count.fill(0);
    for (const a of [this.full[0]!, this.leaf]) a.fill(0);
    this.leaves = false;
  }
  /** Flat surfaces are where the ground may be. */
  lie(t: Float64Array) {
    if (steep(t, this.e)) return;
    const { n, flats, count } = this;
    scan(t, n, (o, y) => {
      const at = o * KEEP, c = count[o]!;
      let i = c;
      while (i > 0 && flats[at + i - 1]! > y) i--;
      if ((i < c && flats[at + i]! - y < 0.06) || (i > 0 && y - flats[at + i - 1]! < 0.06)) return;
      if (c === KEEP) return;
      for (let k = c; k > i; k--) flats[at + k] = flats[at + k - 1]!;
      flats[at + i] = y; count[o] = c + 1;
    });
  }
  /** Chooses the ground in every column. */
  settle() {
    const { n, flats, count, ground, ref } = this, m = n / 8, gap = Math.max(1, Math.round(1.6 / this.e));
    for (let j = 0, o = 0; j < n; j++) for (let i = 0; i < n; i++, o++) {
      const c = count[o]!, want = ref[(j >> 3) * m + (i >> 3)]!;
      let best = NaN, off = Infinity;
      for (let k = 0; k < c; k++) {
        const y = flats[o * KEEP + k]!, d = Math.abs(y - want);
        if ((k + 1 === c || flats[o * KEEP + k + 1]! - y >= ROOM) && d < off) { off = d; best = y; }
      }
      ground[o] = best;
    }
    // The tops of walls and the like are narrow, and stand on ground that goes on beside them.
    const raw = ground.slice();
    for (const g of [gap, gap * 2]) for (let j = g; j < n - g; j++) for (let i = g; i < n - g; i++) {
      const o = j * n + i, y = raw[o]!;
      if (Number.isNaN(y)) continue;
      const across = Math.max(raw[o - g]!, raw[o + g]!), along = Math.max(raw[o - g * n]!, raw[o + g * n]!), side = Math.min(Number.isNaN(across) ? y : across, Number.isNaN(along) ? y : along);
      if (y - side > 0.45) ground[o] = Math.min(ground[o]!, side);
    }
    // Holes, such as the ground nobody drew under a house, continue what is beside them.
    let holes = 0, last = ref[0]!;
    for (let o = 0; o < n * n; o++) if (Number.isNaN(ground[o]!)) holes++;
    if (!holes) return;
    for (let j = 0; j < n; j++) { for (let i = 0; i < n; i++) { const o = j * n + i; if (Number.isNaN(ground[o]!)) ground[o] = i ? ground[o - 1]! : j ? ground[o - n]! : last; } last = ground[j * n]!; }
  }
  /** Everything clearly above the ground takes away light. */
  stand(t: Float64Array, solid: number, plant: boolean) {
    const { n, ground, e } = this, full = plant ? this.leaf : this.full[0]!, from = plant ? this.leafFrom : this.from[0]!, to = plant ? this.leafTo : this.to[0]!;
    if (plant) this.leaves = true;
    const add = (o: number, y0: number, y1: number) => {
      const g = ground[o]!;
      if (y1 < g + LOW) return;
      const a = Math.max(0, y0 - g);
      if (!full[o]) { full[o] = solid; from[o] = a; to[o] = y1 - g; return; }
      if (solid > full[o]!) full[o] = solid;
      if (a < from[o]!) from[o] = a;
      if (y1 - g > to[o]!) to[o] = y1 - g;
    };
    if (steep(t, e)) walk(t, n, add); else scan(t, n, (o, y) => add(o, y, y));
  }
  /** Leaves fill the space between the cards they are painted on. Then the coarser levels. */
  gather() {
    const { n, full, from, to, busy, hard } = this, m = n / 8, half = n >> 1;
    hard.fill(0);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (full[0]![j * n + i]! > 0.9) hard[(j >> 1) * half + (i >> 1)] = 1;
    if (this.leaves) {
      const r = Math.max(1, Math.round(1.3 / this.e)), [f, a, b] = [this.leaf, this.leafFrom, this.leafTo];
      for (let o = 0; o < n * n; o++) if (f[o]) { a[o]! *= f[o]!; b[o]! *= f[o]!; } else a[o] = b[o] = 0;
      const spread = (s: Float32Array) => blur(blur(s, n, r, 1), n, r, n), sf = spread(f), sa = spread(a), sb = spread(b), [F, A, B] = [full[0]!, from[0]!, to[0]!];
      for (let o = 0; o < n * n; o++) {
        const w = Math.min(0.6, sf[o]! * 2.4);
        if (w < 0.02) continue;
        // The lower part of a card that starts at the ground mostly shows a trunk.
        let lo = sa[o]! / sf[o]!; const hi = sb[o]! / sf[o]!;
        if (lo < 1) lo += (hi - lo) * 0.22;
        if (!F[o]) { F[o] = w; A[o] = lo; B[o] = hi; } else { F[o] = Math.max(F[o]!, w); A[o] = Math.min(A[o]!, lo); B[o] = Math.max(B[o]!, hi); }
      }
    }
    const [F, A, B] = [full[0]!, from[0]!, to[0]!];
    this.fill(F, A);
    for (let o = 0; o < n * n; o++) if (F[o]) { A[o]! *= F[o]!; B[o]! *= F[o]!; } else A[o] = B[o] = 0;
    for (let l = 1, s = n >> 1; l < 4; l++, s >>= 1) {
      const [f, a, b, F2, A2, B2] = [full[l - 1]!, from[l - 1]!, to[l - 1]!, full[l]!, from[l]!, to[l]!], w = s * 2;
      for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) {
        const p = j * 2 * w + i * 2, sum = f[p]! + f[p + 1]! + f[p + w]! + f[p + w + 1]!, o = j * s + i;
        // Half filled is as good as filled to light passing low over the ground: it is a wall that runs across.
        const v = sum > 2 ? 1 : sum / 2, q = p + w;
        let lo = 1e3, hi = 0;
        if (f[p]!) { lo = a[p]! / f[p]!; hi = b[p]! / f[p]!; }
        if (f[p + 1]!) { lo = Math.min(lo, a[p + 1]! / f[p + 1]!); hi = Math.max(hi, b[p + 1]! / f[p + 1]!); }
        if (f[q]!) { lo = Math.min(lo, a[q]! / f[q]!); hi = Math.max(hi, b[q]! / f[q]!); }
        if (f[q + 1]!) { lo = Math.min(lo, a[q + 1]! / f[q + 1]!); hi = Math.max(hi, b[q + 1]! / f[q + 1]!); }
        F2[o] = v; A2[o] = lo * v; B2[o] = hi * v;
      }
    }
    // Most ground has nothing near it.
    const top = full[3]!, reach = Math.ceil(FAR / this.e / 8), { ground } = this;
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) {
      let on = 0;
      const y = ground[(j * n + i) * 8]!;
      for (let b = Math.max(0, j - reach); !on && b <= Math.min(m - 1, j + reach); b++) for (let a = Math.max(0, i - reach); a <= Math.min(m - 1, i + reach); a++) if (top[b * m + a]! > 0 || ground[(b * n + a) * 8]! - y > 3) { on = 1; break; }
      busy[j * m + i] = on;
    }
  }
  /** A house is walls and a roof. What is closed in between walls both ways is solid, unlike the ground under a bridge. */
  private fill(full: Float32Array, from: Float32Array) {
    const { n, inner } = this;
    inner.fill(0);
    for (const across of [false, true]) for (let l = 0; l < n; l++) {
      // The edge of what is looked at counts as a wall: the house may go on behind it.
      let start = 0, wall = true;
      for (let i = 0; i <= n; i++) {
        const o = across ? i * n + l : l * n + i, is = i === n || (full[o]! > 0.9 && from[o]! < 0.5);
        if (!is && full[o]! > 0.9 && from[o]! > ROOM) continue; // under a roof
        if (is && wall) for (let k = start; k < i; k++) inner[across ? k * n + l : l * n + k]!++;
        wall = is; start = i + 1;
      }
    }
    for (let o = 0; o < n * n; o++) if (inner[o] === 2) from[o] = 0;
  }
  /** Looks around from every other point first, then from those in between where something with a sharp outline is near. Under trees all is soft. */
  look(first: number, last: number, all: boolean) {
    const { n, edge, open, higher, tall, hard } = this, half = n >> 1;
    for (let y = first; y < last; y++) for (let x = 0; x < PX; x++) {
      const odd = (x | y) & 1, k = y * PX + x;
      if (!all) { if (!odd) this.around(x, y, (((x >> 1) & 1) * 2 + ((y >> 1) & 1) * 3) & 3); continue; }
      if (!odd) continue;
      const a = k - (x & 1) - (y & 1) * PX, r = x & 1 && x < PX - 1 ? 2 : 0, d = y & 1 && y < PX - 1 ? PX * 2 : 0, o = ((y + edge) >> 1) * half + ((x + edge) >> 1);
      const p = open[a]!, q = open[a + r]!, s = open[a + d]!, t = open[a + r + d]!;
      if (Math.max(p, q, s, t) - Math.min(p, q, s, t) > 0.2 || hard[o]! + hard[o - 1]! + hard[o + 1]! + hard[o - half]! + hard[o + half]! > 0) { this.around(x, y, ((x & 1) * 2 + (y & 1) * 3) & 3); continue; }
      open[k] = (p + q + s + t) / 4;
      higher[k] = (higher[a]! + higher[a + r]! + higher[a + d]! + higher[a + r + d]!) / 4;
      tall[k] = (tall[a]! + tall[a + r]! + tall[a + d]! + tall[a + r + d]!) / 4;
    }
  }
  /** `turn`: neighbours look in between each other's directions, and are evened out afterwards. */
  private around(x: number, y: number, turn: number) {
    const { n, edge, ground, busy, full, from, to, bins, upper, ways } = this, i0 = x + edge, j0 = y + edge, o0 = j0 * n + i0, g0 = ground[o0]!, at = y * PX + x;
    if (!busy[(j0 >> 3) * (n >> 3) + (i0 >> 3)]) { this.open[at] = this.higher[at] = 1; this.tall[at] = 0; return; }
    let low = 0, up = 0, top = 0;
    for (let w = turn * WAYS; w < (turn + 1) * WAYS; w++) {
      let some = false, more = false;
      for (let k = 0; k < STEPS.length; k++) {
        const c = (w * STEPS.length + k) * 3, r = STEPS[k]![0], l = STEPS[k]![1], rise = ground[o0 + ways[c + 2]!]! - g0, bank = rise - 0.36 * r;
        if (bank > 0.05) { if (!some) { some = true; bins.fill(1); } shut(bins, 0, bank, r, 1); }
        const F = full[l]!, s = n >> l;
        let f: number, lo: number, hi: number;
        if (l < 2) {
          const q = o0 + ways[c + 2]!, o = l ? ((q / n) >> 1) * s + ((q % n) >> 1) : q;
          f = F[o]!;
          if (f === 0) continue;
          lo = from[l]![o]!; hi = to[l]![o]!;
        } else {
          const size = 1 << l, p = (i0 + ways[c]! + 0.5) / size - 0.5, q = (j0 + ways[c + 1]! + 0.5) / size - 0.5, i = p | 0, j = q | 0, o = j * s + i, f0 = F[o]!, f1 = F[o + 1]!, f2 = F[o + s]!, f3 = F[o + s + 1]!;
          if (f0 + f1 + f2 + f3 === 0) continue;
          const fx = p - i, fz = q - j, w0 = (1 - fx) * (1 - fz), w1 = fx * (1 - fz), w2 = (1 - fx) * fz, w3 = fx * fz, L = from[l]!, H = to[l]!;
          f = f0 * w0 + f1 * w1 + f2 * w2 + f3 * w3;
          if (f < 0.01) continue;
          lo = L[o]! * w0 + L[o + 1]! * w1 + L[o + s]! * w2 + L[o + s + 1]! * w3; hi = H[o]! * w0 + H[o + 1]! * w1 + H[o + s]! * w2 + H[o + s + 1]! * w3;
        }
        lo = lo / f + rise; hi = hi / f + rise;
        if (hi <= 0) continue;
        if (r < 3) top = Math.max(top, hi * Math.min(1, f * 2));
        if (!some) { some = true; bins.fill(1); }
        // Something that hangs covers all the sky from here to the next step, a wall only what it hides from this distance.
        const hangs = lo > 0.5, far = hangs ? (r + (STEPS[k + 1]?.[0] ?? r)) / 2 : r, near = hangs ? (k ? (r + STEPS[k - 1]![0]) / 2 : 0) : r;
        shut(bins, lo, hi, far, f, near);
        if (hi > 3) { if (!more) { more = true; upper.fill(1); } shut(upper, lo - 3, hi - 3, lo > 3 ? far : r, f, lo > 3 ? near : r); }
      }
      if (some) for (let b = 0; b < BINS; b++) low += bins[b]!; else low += BINS;
      if (more) for (let b = 0; b < BINS; b++) up += upper[b]!; else up += BINS;
    }
    this.open[at] = low / (WAYS * BINS); this.higher[at] = Math.max(low, up) / (WAYS * BINS); this.tall[at] = top;
  }
  /** Evens out, and packs into colours. `lonely` tells whether there is no square beside this one. */
  write(out: Uint8Array, lonely: (di: number, dj: number) => boolean) {
    const { n, edge, e, ground, full, open, higher, tall } = this, solid = full[0]!, start = this.from[0]!, inside = new Uint8Array(PX * PX);
    let base = Infinity, top = -Infinity;
    for (let y = 0; y < PX; y++) for (let x = 0; x < PX; x++) {
      const o = (y + edge) * n + x + edge, g = ground[o]!, f = solid[o]!;
      base = Math.min(base, g); top = Math.max(top, g);
      // Inside a wall, or on top of a cliff or a roof: not a place that is seen from here, but its colour runs into its neighbours.
      const drop = g - Math.min(ground[o - 1]!, ground[o + 1]!, ground[o - n]!, ground[o + n]!);
      inside[y * PX + x] = (f > 0.9 && start[o]! / f < 0.6) || drop > 1 ? 1 : 0;
    }
    const range = Math.min(255, Math.max(8, Math.ceil(top - base)));
    const ends = [lonely(-1, 0), lonely(1, 0), lonely(0, -1), lonely(0, 1), lonely(-1, -1), lonely(1, -1), lonely(-1, 1), lonely(1, 1)], some = ends.includes(true), far = 10 / e;
    for (let y = 0; y < PX; y++) for (let x = 0; x < PX; x++) {
      const k = y * PX + x;
      let a = 0, b = 0, c = 0, sum = 0;
      for (let j = y ? -1 : 0; j < 2 && y + j < PX; j++) for (let i = x ? -1 : 0; i < 2 && x + i < PX; i++) {
        const q = k + j * PX + i;
        if (inside[q]) continue;
        const w = (i ? 1 : 2) * (j ? 1 : 2);
        a += open[q]! * w; b += higher[q]! * w; c += tall[q]! * w; sum += w;
      }
      if (sum) { a /= sum; b /= sum; c /= sum; } else { a = b = 0.4; c = TALL; }
      if (some) {
        // Towards ground without a map it fades out.
        const l = x - 0.5, r = PX - 1.5 - x, u = y - 0.5, d = PX - 1.5 - y;
        let end = far;
        if (ends[0]) end = Math.min(end, l);
        if (ends[1]) end = Math.min(end, r);
        if (ends[2]) end = Math.min(end, u);
        if (ends[3]) end = Math.min(end, d);
        if (ends[4]) end = Math.min(end, Math.hypot(l, u));
        if (ends[5]) end = Math.min(end, Math.hypot(r, u));
        if (ends[6]) end = Math.min(end, Math.hypot(l, d));
        if (ends[7]) end = Math.min(end, Math.hypot(r, d));
        const fade = Math.max(0, end) / far;
        a = 1 - (1 - a) * fade; b = 1 - (1 - b) * fade;
      }
      out[k * 4] = a * 255 + 0.5; out[k * 4 + 1] = b * 255 + 0.5; out[k * 4 + 2] = Math.min(255, (c / TALL) * 255);
      out[k * 4 + 3] = Math.min(255, ((ground[(y + edge) * n + x + edge]! - base) / range) * 255 + 0.5);
    }
    return { base, range };
  }
}

/** Closes the part of the sky between a height at a distance `r` and another at `near`. Bins hold equal shares of what lights a flat surface. */
function shut(bins: Float32Array, lo: number, hi: number, r: number, much: number, near = r) {
  const a = lo > 0 ? ((lo * lo) / (lo * lo + r * r)) * BINS : 0, b = ((hi * hi) / (hi * hi + near * near)) * BINS;
  for (let i = Math.floor(a); i < b; i++) bins[i]! *= 1 - much * (Math.min(b, i + 1) - Math.max(a, i));
}
/** Whether a triangle, in columns across and metres up, stands rather than lies. */
function steep(t: Float64Array, e: number) {
  const ax = (t[3]! - t[0]!) * e, ay = t[4]! - t[1]!, az = (t[5]! - t[2]!) * e, bx = (t[6]! - t[0]!) * e, by = t[7]! - t[1]!, bz = (t[8]! - t[2]!) * e;
  const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx;
  return y * y < 0.3 * (x * x + y * y + z * z);
}
const cut = { a: 0, ya: 0, b: 0, yb: 0 };
/** Where a triangle crosses the plane at `v` of axis `k` (0 or 2): two points, by the other axis. */
function slice(t: Float64Array, k: 0 | 2, v: number): boolean {
  let found = 0;
  for (let i = 0; i < 3; i++) {
    const p = i * 3, q = ((i + 1) % 3) * 3, d0 = t[p + k]! - v, d1 = t[q + k]! - v;
    if (d0 < 0 === d1 < 0) continue;
    const f = d0 / (d0 - d1), s = t[p + 2 - k]! + (t[q + 2 - k]! - t[p + 2 - k]!) * f, y = t[p + 1]! + (t[q + 1]! - t[p + 1]!) * f;
    if (!found++) { cut.a = s; cut.ya = y; } else { cut.b = s; cut.yb = y; }
  }
  if (found < 2) return false;
  if (cut.a > cut.b) { const { a, ya } = cut; cut.a = cut.b; cut.ya = cut.yb; cut.b = a; cut.yb = ya; }
  return true;
}
/** Visits the columns whose middle a lying triangle covers. */
function scan(t: Float64Array, n: number, visit: (o: number, y: number) => void) {
  const z0 = Math.max(0, Math.ceil(Math.min(t[2]!, t[5]!, t[8]!) - 0.5)), z1 = Math.min(n - 1, Math.floor(Math.max(t[2]!, t[5]!, t[8]!) - 0.5));
  for (let j = z0; j <= z1; j++) {
    if (!slice(t, 2, j + 0.5)) continue;
    const { a, b, ya, yb } = cut, per = b > a ? (yb - ya) / (b - a) : 0;
    for (let i = Math.max(0, Math.ceil(a - 0.5)), end = Math.min(n - 1, Math.floor(b - 0.5)); i <= end; i++) visit(j * n + i, ya + (i + 0.5 - a) * per);
  }
}
/** Visits every column a standing triangle passes through, with the heights it spans there. */
function walk(t: Float64Array, n: number, visit: (o: number, lo: number, hi: number) => void) {
  let any = false;
  for (const k of [2, 0] as const) {
    const lo = Math.min(t[k]!, t[k + 3]!, t[k + 6]!), hi = Math.max(t[k]!, t[k + 3]!, t[k + 6]!);
    for (let j = Math.max(0, Math.ceil(lo - 0.5)), end = Math.min(n - 1, Math.floor(hi - 0.5)); j <= end; j++) {
      if (!slice(t, k, j + 0.5)) continue;
      any = true;
      const { a, b, ya, yb } = cut, per = b > a ? (yb - ya) / (b - a) : 0;
      for (let i = Math.max(0, Math.floor(a)), last = Math.min(n - 1, Math.floor(b)); i <= last; i++) {
        const p = b > a ? ya + (Math.max(a, i) - a) * per : ya, q = b > a ? ya + (Math.min(b, i + 1) - a) * per : yb;
        visit(k ? j * n + i : i * n + j, Math.min(p, q), Math.max(p, q));
      }
    }
  }
  if (any) return;
  // Thinner than a column, such as one side of a post.
  const i = Math.floor((t[0]! + t[3]! + t[6]!) / 3), j = Math.floor((t[2]! + t[5]! + t[8]!) / 3);
  if (i >= 0 && j >= 0 && i < n && j < n) visit(j * n + i, Math.min(t[1]!, t[4]!, t[7]!), Math.max(t[1]!, t[4]!, t[7]!));
}
/** Average over 2r + 1 points along rows (`step` 1) or columns. */
function blur(s: Float32Array, n: number, r: number, step: number) {
  const out = new Float32Array(s.length), across = step === 1 ? n : 1, w = 1 / (2 * r + 1);
  for (let l = 0; l < n; l++) {
    const o = l * across;
    let sum = 0;
    for (let i = 0; i < r; i++) sum += s[o + i * step]!;
    for (let i = 0; i < n; i++) { if (i + r < n) sum += s[o + (i + r) * step]!; if (i > r) sum -= s[o + (i - r - 1) * step]!; out[o + i * step] = Math.max(0, sum) * w; }
  }
  return out;
}
