import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { MeshBVH } from 'three-mesh-bvh';
import type { Collider } from '../ac/collider.ts';
import type { Mip } from '../ac/dds.ts';
import { greens, wind } from '../ac/foliage.ts';
import { blades, patches, TURF_TINT } from '../ac/ground.ts';
import { skyShader } from '../ac/shade.ts';
import type { Spline } from '../ac/spline.ts';
import type { Track } from '../ac/track.ts';
import { wet } from '../ac/wet.ts';
import type { Turf } from '../ac/turf.ts';

/** `reach`: metres to where the last blades are; `dense`: tufts per square metre underfoot; `blades` in each; `pace`: places tried per second. */
export interface GrassLimits { reach: number; dense: number; blades: number; pace: number }
export const GRASS: Record<'low' | 'medium' | 'high', GrassLimits | null> = { low: null, medium: { reach: 36, dense: 13, blades: 11, pace: 36000 }, high: { reach: 52, dense: 28, blades: 18, pace: 84000 } };
/** Size of a square of ground whose tufts are drawn together. */
export const CELL = 10;

const corner = new THREE.Vector3(), box = new THREE.Box3();

/**
 * The triangles above and below one square of ground, laid out for asking what is at a point of it. The first question about a
 * square goes to the big trees of triangles, all others to the handful found, which is some twenty times faster than a ray each.
 */
export class Column {
  /** Per triangle: a corner, how two weights grow from there with x and z, the height at the corner and what the weights add to it, and extras. */
  data: number[] = [];
  length = 0;
  private stride: number;
  constructor(extras: number) { this.stride = 9 + extras; }
  /** Returns where its extras go, or -1 for a triangle on edge. */
  add(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
    const ux = b.x - a.x, uz = b.z - a.z, vx = c.x - a.x, vz = c.z - a.z, det = ux * vz - uz * vx, { data } = this, o = this.length;
    if (Math.abs(det) < 1e-9) return -1;
    data[o] = a.x; data[o + 1] = a.z; data[o + 2] = vz / det; data[o + 3] = -vx / det; data[o + 4] = -uz / det; data[o + 5] = ux / det;
    data[o + 6] = a.y; data[o + 7] = b.y - a.y; data[o + 8] = c.y - a.y;
    this.length += this.stride;
    return o + 9;
  }
  /** Weights of the point last found by `next`. */
  p = 0; q = 0; y = 0;
  /** The first triangle from `o` on that has this point above or below it, or -1. */
  next(o: number, x: number, z: number): number {
    const { data: d, length, stride } = this;
    for (; o < length; o += stride) {
      const dx = x - d[o]!, dz = z - d[o + 1]!, p = dx * d[o + 2]! + dz * d[o + 3]!, q = dx * d[o + 4]! + dz * d[o + 5]!;
      if (p >= 0 && q >= 0 && p + q <= 1) { this.p = p; this.q = q; this.y = d[o + 6]! + p * d[o + 7]! + q * d[o + 8]!; return o; }
    }
    return -1;
  }
  after(o: number) { return o + this.stride; }
}
/** What is over a square: its grass, and everything that can be hit. */
export interface Ground { grass: Column; solid: Column }
export const emptyGround = (): Ground => ({ grass: new Column(10), solid: new Column(1) });

const ROUND = [[0.15, 0], [-0.15, 0], [0, 0.15], [0, -0.15]] as const;
function covered(solid: Column, x: number, z: number, y: number) {
  for (let o = solid.next(0, x, z); o >= 0; o = solid.next(solid.after(o), x, z)) if (solid.y < y + 2.2 && solid.y > y + (solid.data[o + 9] ? 0.35 : 0.012)) return true;
  return false;
}

export interface Spot { point: THREE.Vector3; normal: THREE.Vector3; colour: THREE.Color }
/**
 * Everything drawn with a grass material. Blades stand on what can be seen rather than on the collision mesh: the two are often
 * a few centimetres apart, and much grass, behind the barriers for example, has no collision at all.
 */
export class Lawn {
  readonly turfs: Turf[] = [];
  private bvh: MeshBVH | null = null;
  private turfOf: Uint8Array;
  private uv: Float32Array;
  private height = { min: 0, max: 0 };
  constructor({ group, spline }: Pick<Track, 'group' | 'spline'>) {
    const meshes = (group.children as THREE.Mesh<THREE.BufferGeometry, THREE.Material>[]).filter((m) => m.material.userData.turf && !m.userData.far && near(m.geometry, spline));
    const count = meshes.reduce((s, m) => s + m.geometry.index!.count, 0), pos = new Float32Array(count * 3), uv = (this.uv = new Float32Array(count * 2));
    this.turfOf = new Uint8Array(count / 3);
    let o = 0;
    for (const { geometry: g, material } of meshes) {
      const turf = material.userData.turf as Turf, p = g.getAttribute('position').array, t = g.getAttribute('uv').array, index = g.index!.array;
      let k = this.turfs.indexOf(turf);
      if (k < 0) k = Math.min(255, this.turfs.push(turf) - 1);
      this.turfOf.fill(k, o / 3, (o + index.length) / 3);
      for (const i of index) { pos.set([p[i * 3]!, p[i * 3 + 1]!, p[i * 3 + 2]!], o * 3); uv.set([t[i * 2]!, t[i * 2 + 1]!], o * 2); o++; }
    }
    if (!count) return;
    const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.bvh = new MeshBVH(g, { indirect: true });
    const all = this.bvh.getBoundingBox(new THREE.Box3());
    this.height = { min: all.min.y - 1, max: all.max.y + 3 };
  }
  get empty() { return !this.bvh; }
  /** Collects what is over the square of ground from x, z on. */
  gather(x: number, z: number, size: number, collider: Collider, out: Ground) {
    const { grass, solid } = out, { uv } = this;
    grass.length = solid.length = 0;
    box.min.set(x, this.height.min, z); box.max.set(x + size, this.height.max, z + size);
    this.bvh?.shapecast({
      intersectsBounds: (b) => box.intersectsBox(b),
      intersectsTriangle: (t, i) => {
        t.getNormal(corner);
        const o = Math.abs(corner.y) < 0.72 ? -1 : grass.add(t.a, t.b, t.c), d = grass.data, k = i * 6; // too steep
        if (o < 0) return false;
        const up = Math.sign(corner.y);
        d[o] = this.turfOf[i]!; d[o + 1] = corner.x * up; d[o + 2] = corner.y * up; d[o + 3] = corner.z * up;
        d[o + 4] = uv[k]!; d[o + 5] = uv[k + 2]! - uv[k]!; d[o + 6] = uv[k + 4]! - uv[k]!; d[o + 7] = uv[k + 1]!; d[o + 8] = uv[k + 3]! - uv[k + 1]!; d[o + 9] = uv[k + 5]! - uv[k + 1]!;
        return false;
      },
    });
    if (grass.length) collider.within(box, (a, b, c, s) => { const o = solid.add(a, b, c); if (o >= 0) solid.data[o] = s.kind === 'grass' ? 1 : 0; });
  }
  /** Finds the grass at a place, if any grows there: the uppermost, and not under or inside anything. */
  sow(x: number, z: number, { grass: g, solid }: Ground, out: Spot): boolean {
    let y = -Infinity, best = -1, p = 0, q = 0;
    for (let o = g.next(0, x, z); o >= 0; o = g.next(g.after(o), x, z)) if (g.y > y) { y = g.y; best = o + 9; p = g.p; q = g.q; }
    if (best < 0) return false;
    // Roads, kerbs, walls and roofs lie over grass that goes on below them. What counts as grass may lie over it too: it is the same ground.
    if (covered(solid, x, z, y)) return false;
    // A tuft is as wide as a hand, and must not come up through the edge of a kerb either.
    for (let k = 0; k < 4; k++) if (covered(solid, x + ROUND[k]![0], z + ROUND[k]![1], y)) return false;
    const d = g.data, turf = this.turfs[d[best]!]!;
    out.point.set(x, y, z);
    out.normal.set(d[best + 1]!, d[best + 2]!, d[best + 3]!);
    return turf.grows(turf.at(d[best + 4]! + p * d[best + 5]! + q * d[best + 6]!, d[best + 7]! + p * d[best + 8]! + q * d[best + 9]!, out.colour));
  }
}
const lawns = new WeakMap<Track, Lawn>();
/** The grass of a track, worked out the first time it is wanted. */
export function lawnOf(track: Track): Lawn {
  let l = lawns.get(track);
  if (!l) lawns.set(track, (l = new Lawn(track)));
  return l;
}
/** Whether a mesh comes close enough to the line for blades on it ever to be seen. */
function near({ boundingSphere }: THREE.BufferGeometry, spline: Spline | null) {
  if (!spline) return true;
  const { center, radius } = boundingSphere!, { x, z } = spline.line;
  for (let i = 0; i < x.length; i++) if (Math.hypot(x[i]! - center.x, z[i]! - center.z) < radius + 110) return true;
  return false;
}

/** Share of the tufts underfoot that are still there at a distance, and the distance at which a tuft of a given rank is gone. */
export const kept = (d: number, reach: number) => (d >= reach ? 0 : (1 - Math.max(0, d) / reach) ** 3);
export const goneAt = (rank: number, reach: number, share: number) => (rank >= share ? 0 : reach * (1 - Math.cbrt(rank / share)));

/** A tuft: blades with their foot, which way they face and lean, and height. Three vertices each, `side` -1, 1 and 0 at the tip. */
function tuft(count: number) {
  const foot: number[] = [], blade: number[] = [];
  let s = 7;
  const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < count; i++) {
    const a = r() * 6.2832, d = 0.19 * Math.sqrt((i + 0.5) / count), b = r() * 6.2832, h = 0.05 + 0.055 * r(), lean = 0.2 + 0.6 * r();
    for (const side of [-1, 1, 0]) { foot.push(Math.cos(a) * d, side ? 0 : h, Math.sin(a) * d); blade.push(side, b, lean, 0.85 + 0.35 * r()); }
  }
  return { foot: new THREE.Float32BufferAttribute(foot, 3), blade: new THREE.Float32BufferAttribute(blade, 4) };
}

interface Cell { mesh: THREE.Mesh<THREE.InstancedBufferGeometry>; geometry: THREE.InstancedBufferGeometry; at: THREE.InstancedBufferAttribute; look: THREE.InstancedBufferAttribute; lean: THREE.InstancedBufferAttribute; cx: number; cz: number; tried: number; placed: number; away: Float32Array; ground: Ground; distance: number; want: number }

/**
 * Blades of grass around the camera. Squares of ground are kept in a grid that wraps round, so driving on reuses the ones left
 * behind and nothing is allocated. Every tuft has a rank: low ones are seen from afar, high ones only close by, and each grows
 * out of the ground as the camera comes nearer. Places are tried in order of rank, a few each frame.
 */
export class Grass {
  readonly group = new THREE.Group();
  /** Set by the frame-rate governor: 1 all of it, 0 none. */
  share = 1;
  readonly cap: number;
  readonly cells: Cell[] = [];
  private lawn: Lawn;
  private collider: Collider;
  private spline: Spline | null;
  private limits: GrassLimits;
  /** Of the tufts, how many are shown now. Lags behind `share`, and drops when the car goes faster than places can be tried. */
  private shown = 0;
  private side: number;
  private order: number[];
  private material: THREE.MeshLambertMaterial;
  private uniforms = { shown: { value: 0 }, reach: { value: 0 }, wind: { value: new THREE.Vector2() }, car: { value: new THREE.Vector4() }, nose: { value: new THREE.Vector2(0, 1) }, gPatches: { value: patches() }, greens, wet };
  private last = new THREE.Vector3(1e9, 0, 0);
  private ahead = new THREE.Vector3();
  private spot: Spot = { point: new THREE.Vector3(), normal: new THREE.Vector3(), colour: new THREE.Color() };

  constructor(lawn: Lawn, { collider, spline }: Pick<Track, 'collider' | 'spline'>, limits: GrassLimits) {
    this.lawn = lawn; this.collider = collider; this.spline = spline; this.limits = limits;
    this.uniforms.reach.value = limits.reach;
    this.cap = Math.round(limits.dense * CELL * CELL);
    this.material = bladeMaterial(this.uniforms);
    const n = (this.side = 2 * Math.ceil(limits.reach / CELL) + 1), half = (n - 1) / 2, shape = tuft(limits.blades);
    for (let i = 0; i < n * n; i++) {
      const g = new THREE.InstancedBufferGeometry();
      const at = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4), look = new THREE.InstancedBufferAttribute(new Uint8Array(this.cap * 4), 4, true), lean = new THREE.InstancedBufferAttribute(new Int8Array(this.cap * 4), 4, true);
      for (const a of [at, look, lean]) a.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('position', shape.foot).setAttribute('blade', shape.blade).setAttribute('at', at).setAttribute('look', look).setAttribute('lean', lean);
      // Normals come from the ground, but the renderer wants the attribute to be there.
      g.setAttribute('normal', shape.foot);
      g.instanceCount = 0;
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(CELL / 2, 0, CELL / 2), CELL * 1.2);
      const mesh = new THREE.Mesh(g, this.material);
      mesh.receiveShadow = true; mesh.visible = false; mesh.matrixAutoUpdate = false;
      this.group.add(mesh);
      this.cells.push({ mesh, geometry: g, at, look, lean, cx: NaN, cz: NaN, tried: 0, placed: 0, away: new Float32Array(4), ground: emptyGround(), distance: Infinity, want: 0 });
    }
    // Nearest squares first.
    this.order = Array.from({ length: n * n }, (_, i) => i).sort((a, b) => Math.hypot((a % n) - half, Math.floor(a / n) - half) - Math.hypot((b % n) - half, Math.floor(b / n) - half));
  }
  /** Textures that only the GPU can read have to be read there before anything is sown. */
  static ready(lawn: Lawn, renderer: THREE.WebGLRenderer) { for (const t of lawn.turfs) if (t.unread) t.fill(readBack(renderer, t.unread)); }

  /** Tufts in the scene now, drawn or behind the camera. */
  get count() { return this.cells.reduce((s, c) => s + (c.mesh.visible ? c.geometry.instanceCount : 0), 0); }
  /** Whether the area around the camera has all it should. */
  get settled() { return this.cells.every((c) => c.tried >= c.want); }

  /** Metres from a corner of a square to the road, for how tall the grass is. */
  private awayFrom(x: number, y: number, z: number) {
    if (!this.spline) return 12;
    const { s, distance } = this.spline.locate(x, y, z), p = this.spline.sample(s);
    return distance - (p.left + p.right) / 2;
  }
  /** Goes on trying places in a square until `want` have been tried or `budget` runs out. Returns how many it tried. */
  private sow(c: Cell, want: number, budget: number, eyeY: number): number {
    const end = Math.min(want, c.tried + budget), start = c.tried, first = c.placed, { spot } = this, x0 = c.cx * CELL, z0 = c.cz * CELL;
    if (!c.tried) {
      this.lawn.gather(x0, z0, CELL, this.collider, c.ground);
      if (!c.ground.grass.length) { c.tried = this.cap; return 40; }
      for (let k = 0; k < 4; k++) c.away[k] = this.awayFrom(x0 + (k & 1) * CELL, eyeY, z0 + (k >> 1) * CELL);
    }
    // Every square has its own numbers, the same ones each time it is visited.
    const seed = (Math.imul(c.cx, 73856093) ^ Math.imul(c.cz, 19349663)) >>> 0, chance = (i: number, k: number) => {
      let h = Math.imul(seed ^ Math.imul(i * 4 + k, 0x9e3779b1), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
    };
    for (; c.tried < end; c.tried++) {
      const i = c.tried;
      // Spreads evenly however many there are so far, a little shaken so that it never lines up.
      const u = (((i * 0.7548776662 + seed * 1.7e-7) % 1) + (chance(i, 0) - 0.5) * 0.05 + 1) % 1, v = (((i * 0.569840291 + seed * 3.1e-7) % 1) + (chance(i, 1) - 0.5) * 0.05 + 1) % 1;
      if (!this.lawn.sow(x0 + u * CELL, z0 + v * CELL, c.ground, spot)) continue;
      const k = c.placed++, { point: p, normal: n, colour: q } = spot;
      if (!k) { c.mesh.position.set(x0, p.y, z0); c.mesh.updateMatrix(); c.mesh.updateMatrixWorld(true); }
      const away = (c.away[0]! * (1 - u) + c.away[1]! * u) * (1 - v) + (c.away[2]! * (1 - u) + c.away[3]! * u) * v;
      const tall = 1 + 1.7 * THREE.MathUtils.smoothstep(away, 9, 34), size = tall * (0.72 + 0.5 * chance(i, 2));
      c.at.setXYZW(k, u * CELL, p.y - c.mesh.position.y, v * CELL, i / this.cap);
      // Square roots keep dark colours apart in eight bits.
      c.look.setXYZW(k, Math.sqrt(Math.min(1, q.r)), Math.sqrt(Math.min(1, q.g)), Math.sqrt(Math.min(1, q.b)), Math.min(1, size / 4));
      c.lean.setXYZW(k, n.x, n.z, chance(i, 3) * 2 - 1, 0);
    }
    if (c.placed > first) for (const a of [c.at, c.look, c.lean]) { a.addUpdateRange(first * 4, (c.placed - first) * 4); a.needsUpdate = true; }
    return c.tried - start + (start ? 0 : 120); // looking at a new square costs about as much as that many places
  }

  /** `calm`: the system asks for little motion. */
  update(eye: THREE.Vector3, car: THREE.Vector3, facing: THREE.Quaternion, dt: number, calm: boolean) {
    const { reach, pace } = this.limits, { uniforms: u, cells, cap, side } = this, moved = eye.distanceTo(this.last), jump = moved > 30;
    // A second look from where the camera will soon be, so that grass is there before it is due.
    this.ahead.copy(eye);
    if (!jump && dt > 0) this.ahead.addScaledVector(corner.subVectors(eye, this.last), Math.min(0.6 / dt, 25 / Math.max(moved, 1e-6)));
    this.last.copy(eye);
    const half = (side - 1) / 2, ex = Math.floor(eye.x / CELL) - half, ez = Math.floor(eye.z / CELL) - half;
    let wanted = 0, budget = jump ? cap * 6 : Math.ceil(pace * Math.min(dt, 0.05));
    for (const o of this.order) {
      const cx = ex + (o % side), cz = ez + Math.floor(o / side), c = cells[mod(cz, side) * side + mod(cx, side)]!;
      if (c.cx !== cx || c.cz !== cz) { c.cx = cx; c.cz = cz; c.tried = c.placed = 0; }
      c.distance = gapTo(eye, cx, cz);
      const need = kept(Math.min(c.distance, gapTo(this.ahead, cx, cz)), reach) * this.share;
      c.want = Math.ceil(need * cap);
      wanted += c.want;
    }
    // Two rounds: first some everywhere, then the rest, so that speed thins the grass instead of cutting it off.
    let short = 0;
    if (this.share > 0) for (const part of [0.4, 1]) for (const o of this.order) {
      const c = cells[mod(ez + Math.floor(o / side), side) * side + mod(ex + (o % side), side)]!, goal = Math.ceil(c.want * part);
      if (budget > 0 && c.tried < goal) budget -= this.sow(c, goal, budget, car.y);
      if (part === 1) short += Math.max(0, c.want - c.tried);
    }
    const target = this.share * (wanted ? Math.max(0.15, 1 - (short / wanted) * 1.3) : 1);
    this.shown = jump ? target : this.shown + (target - this.shown) * (1 - Math.exp(-2.5 * dt));
    if (this.share === 0 && this.shown < 0.02) this.shown = 0;
    for (const c of cells) {
      const n = c.placed && this.shown ? this.upTo(c, kept(c.distance, reach) * this.shown) : 0;
      c.geometry.instanceCount = n;
      c.mesh.visible = n > 0;
    }
    u.shown.value = this.shown;
    blades.value.set(0.24 * Math.min(1, this.shown * 1.5), reach);
    if (!calm) u.wind.value.x += dt;
    u.wind.value.y = calm ? 0 : wind.value.y;
    corner.set(0, 0, 1).applyQuaternion(facing);
    const l = Math.hypot(corner.x, corner.z) || 1;
    u.nose.value.set(corner.x / l, corner.z / l);
    u.car.value.set(car.x, car.y, car.z, 0);
  }
  /** How many of a square's tufts have at most this rank. They are in order. */
  private upTo(c: Cell, rank: number) {
    let lo = 0, hi = c.placed;
    while (lo < hi) { const m = (lo + hi) >> 1; if (c.at.getW(m) < rank) lo = m + 1; else hi = m; }
    return lo;
  }
  dispose() {
    blades.value.x = 0;
    this.group.removeFromParent();
    for (const c of this.cells) c.geometry.dispose();
    this.material.dispose();
  }
}
const mod = (i: number, n: number) => ((i % n) + n) % n;
/** Flat distance from a point to a square of ground. */
const gapTo = (p: THREE.Vector3, cx: number, cz: number) => Math.hypot(Math.max(cx * CELL - p.x, 0, p.x - (cx + 1) * CELL), Math.max(cz * CELL - p.z, 0, p.z - (cz + 1) * CELL));

function bladeMaterial(uniforms: Record<string, THREE.IUniform>) {
  const mat = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>
      attribute vec4 blade, at, look, lean; varying vec3 vTint; uniform float shown, reach; uniform vec2 wind, nose; uniform vec4 car; uniform vec3 wet;
      ${TURF_TINT}`)
      .replace('#include <beginnormal_vertex>', `
      vec3 ground = vec3(lean.x, sqrt(max(0.05, 1.0 - dot(lean.xy, lean.xy))), lean.y), root = (modelMatrix * vec4(at.xyz, 1.0)).xyz;
      float turn = lean.z * 3.14159, far = distance(root, cameraPosition), gone = at.w < shown ? reach * (1.0 - pow(at.w / shown, 1.0 / 3.0)) : 0.0;
      float grown = 1.0 - smoothstep(gone * 0.65, gone, far), way = blade.y + turn;
      vec2 face = vec2(cos(way), sin(way)), foot = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * position.xz;
      // Pressed down under the car, or it would come up through the floor.
      vec2 off = root.xz + foot - car.xz; off = abs(vec2(dot(off, vec2(nose.y, -nose.x)), dot(off, nose)));
      float free = max(smoothstep(0.8, 1.15, off.x), smoothstep(1.9, 2.5, off.y));
      if (abs(root.y - car.y) > 1.5) free = 1.0;
      float tall = position.y * look.w * 4.0 * grown * mix(0.3, 1.0, free);
      float blow = wind.y * (sin(wind.x * 1.7 + root.x * 0.35 + root.z * 0.22) * 0.12 + sin(wind.x * 4.3 + root.x * 1.9 - root.z * 1.3) * 0.05);
      vec3 objectNormal = normalize(ground + vec3(face.x, 0.0, face.y) * 0.22);`)
      .replace('#include <begin_vertex>', `
      // Fewer, wider blades further away cover as much, and stay wide enough not to flicker.
      vec3 transformed = at.xyz + vec3(foot.x, -dot(foot, ground.xz) / ground.y, foot.y);
      transformed.xz += vec2(-face.y, face.x) * blade.x * grown * (0.0055 + far * 0.0005) * sqrt(look.w * 4.0);
      transformed += tall * (ground + vec3(face.x, 0.0, face.y) * blade.z) + step(0.001, position.y) * tall * blow * vec3(0.8, 0.0, 0.6);
      vec3 tone = turfTint(look.rgb * look.rgb, root.xz);
      tone *= 1.0 - 0.24 * wet.x;
      // Dark at the foot, light at the tip, and on the whole as bright as the ground. Evens out where only the whole can be seen.
      vTint = tone * mix(position.y > 0.0 ? blade.w * vec3(1.46, 1.44, 1.15) : vec3(0.6, 0.64, 0.6), vec3(1.0), smoothstep(10.0, 45.0, far) * 0.75);`);
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vTint;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vTint;')
      // Lit like the ground, from either side.
      .replace('#include <normal_fragment_begin>', 'float faceDirection = 1.0; vec3 normal = normalize(vNormal), nonPerturbedNormal = normal;');
    skyShader(shader);
  };
  return mat;
}

/** A small copy of a texture by way of the GPU, which reads formats that nothing here decodes. */
function readBack(renderer: THREE.WebGLRenderer, map: THREE.Texture): Mip {
  const size = 64, target = new THREE.WebGLRenderTarget(size, size, { depthBuffer: false }), data = new Uint8Array(size * size * 4), was = renderer.getRenderTarget();
  const quad = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { map: { value: map } }, depthTest: false, depthWrite: false,
    vertexShader: 'varying vec2 p; void main() { p = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    // The GPU has made it linear; what is kept is as in the file.
    fragmentShader: 'varying vec2 p; uniform sampler2D map; void main() { gl_FragColor = vec4(pow(texture2D(map, p).rgb, vec3(1.0 / 2.2)), 1.0); }',
  }));
  renderer.setRenderTarget(target);
  quad.render(renderer);
  renderer.readRenderTargetPixels(target, 0, 0, size, size, data);
  renderer.setRenderTarget(was);
  quad.material.dispose(); quad.dispose(); target.dispose();
  return { data, width: size, height: size };
}
