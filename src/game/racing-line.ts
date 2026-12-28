import * as THREE from 'three';
import type { Collider, GroundHit } from '../ac/collider.ts';
import type { Spline } from '../ac/spline.ts';
import { gripOn, holdAt, isLoose } from './physics.ts';

/** What the car the line is drawn for can do. */
export interface Ability { grip: number; downforce: number; topSpeed: number; /** of its grip */ brakes: number }
export interface Path { x: Float32Array; y: Float32Array; z: Float32Array; at: Float32Array; /** m/s to be doing here at most, braking included */ limit: Float32Array; closed: boolean; length: number }

const STEP = 3, MARGIN = 1.4;
/** Of its full grip, how much the line asks of a car in corners, and of its brakes. Leaves some for whoever is on keys. */
const CORNERING = 0.76, BRAKING = 0.66;
/** And how much of that where the ground is loose: cars take longer to turn in there and run wide. */
const LOOSE = 0.75;

/** A line that keeps to the middle of the road is a map of the track, not the way to drive it. */
function centred({ line }: Spline) {
  if (!line.edges) return false;
  let off = 0;
  for (let i = 0; i < line.x.length; i++) off += Math.abs(line.left[i]! - line.right[i]!) / (line.left[i]! + line.right[i]!);
  return off / line.x.length < 0.04;
}

const down = new THREE.Vector3(0, -1, 0), from = new THREE.Vector3();
const groundHit = (): GroundHit => ({ distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: { kind: 'road', grip: 1, drag: 0 } });
/** Finds the ground at a point of the line. */
const under = (collider: Collider, at: THREE.Vector3, hit: GroundHit) => collider.cast(from.set(at.x, at.y + 1.5, at.z), down, 5, hit) && hit.normal.y > 0.35;

/** The way to drive a track: the mod's own racing line, or one worked out between the edges if it only has a centre line. With a collider, speeds suit the ground it runs over. */
export function racingPath(spline: Spline, car: Ability, collider?: Collider): Path {
  const { closed, length } = spline, n = Math.max(5, Math.round(length / STEP / 32)) * 32, gap = length / (closed ? n : n - 1);
  const x = new Float32Array(n), y = new Float32Array(n), z = new Float32Array(n), at = new Float32Array(n), limit = new Float32Array(n);
  const pts = Array.from({ length: n }, (_, i) => spline.sample(i * gap));
  const wrap = (i: number) => (closed ? (i + n) % n : Math.min(n - 1, Math.max(0, i)));
  const side = pts.map((_, i) => { // to the left, from the points around it
    const a = pts[wrap(i - 1)]!, b = pts[wrap(i + 1)]!, l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    return [(b.z - a.z) / l, -(b.x - a.x) / l] as const;
  });
  pts.forEach((p, i) => { x[i] = p.x; y[i] = p.y; z[i] = p.z; at[i] = i * gap; });
  if (centred(spline)) {
    // Straightens the line like a bent strip of metal held between the edges.
    const off = new Float64Array(n), X = Float64Array.from(x), Z = Float64Array.from(z);
    // Few, far apart points first: they settle the long sweeps that neighbours a few metres apart take forever to pass on.
    const place = (i: number, v: number) => {
      const p = pts[i]!;
      off[i] = Math.min(Math.max(0, p.left - MARGIN), Math.max(-Math.max(0, p.right - MARGIN), v));
      X[i] = p.x + side[i]![0] * off[i]!; Z[i] = p.z + side[i]![1] * off[i]!;
    };
    for (const stride of [32, 16, 8, 4, 2, 1]) {
      // New points start halfway between the old ones.
      if (stride < 32) for (let i = stride; i < n; i += stride * 2) place(i, (off[wrap(i - stride)]! + off[closed || i + stride < n ? wrap(i + stride) : i - stride]!) / 2);
      for (let round = 0; round < 800; round++) for (let j = 0; j < n; j += stride) {
        const i = round % 2 ? n - stride - j : j;
        if (!closed && (i < 2 * stride || i >= n - 2 * stride)) continue;
        const a = wrap(i - 2 * stride), b = wrap(i - stride), c = wrap(i + stride), d = wrap(i + 2 * stride), [sx, sz] = side[i]!, p = pts[i]!;
        const wx = (4 * (X[b]! + X[c]!) - X[a]! - X[d]!) / 6 - p.x, wz = (4 * (Z[b]! + Z[c]!) - Z[a]! - Z[d]!) / 6 - p.z;
        place(i, off[i]! + 1.4 * (wx * sx + wz * sz - off[i]!));
      }
    }
    x.set(X); z.set(Z);
  }
  const ground = new Float32Array(n).fill(1), share = new Float32Array(n), hit = groundHit(), o = new THREE.Vector3();
  if (collider) for (let i = 0; i < n; i++) if (under(collider, o.set(x[i]!, y[i]!, z[i]!), hit)) ground[i] = gripOn(hit.surface, car.grip) * (isLoose(hit.surface) ? LOOSE : 1);
  // Where the surface changes, the slippery side counts a little earlier and later: the car is as long as a step.
  for (let i = 0; i < n; i++) share[i] = Math.min(ground[wrap(i - 1)]!, ground[i]!, ground[wrap(i + 1)]!);
  const w = Math.max(1, Math.round(9 / gap)), bends = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = wrap(i - w), b = wrap(i + w), ux = x[i]! - x[a]!, uz = z[i]! - z[a]!, vx = x[b]! - x[i]!, vz = z[b]! - z[i]!;
    const bend = Math.abs(Math.atan2(ux * vz - uz * vx, ux * vx + uz * vz)) / Math.max(1, (Math.hypot(ux, uz) + Math.hypot(vx, vz)) / 2);
    bends[i] = bend;
    // Halves the range until it finds the speed at which the corner takes all the car should give.
    let lo = 0, hi = car.topSpeed * 1.1;
    if (bend * hi * hi <= CORNERING * holdAt(car, hi, share[i]!)) lo = hi;
    else for (let k = 0; k < 14; k++) { const v = (lo + hi) / 2; if (bend * v * v <= CORNERING * holdAt(car, v, share[i]!)) lo = v; else hi = v; }
    limit[i] = lo;
  }
  // Backwards: arrive at each corner already slow enough. Twice round, so that a loop meets itself.
  for (let k = (closed ? 2 : 1) * n - 1; k >= 0; k--) {
    const i = k % n;
    if (!closed && i === n - 1) continue;
    // Tyres that are busy turning have less left to slow down with.
    const v = limit[wrap(i + 1)]!, hold = holdAt(car, v, share[i]!), stop = BRAKING * car.brakes * hold * Math.sqrt(Math.max(0.1, 1 - ((bends[i]! * v * v) / hold) ** 2));
    limit[i] = Math.min(limit[i]!, Math.sqrt(v * v + 2 * stop * gap));
  }
  return { x, y, z, at, limit, closed, length };
}

/** The racing line painted on the road ahead: green to go, amber near the limit, red where the car is too fast. */
export class RacingLine {
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  readonly path: Path;
  constructor(spline: Spline, collider: Collider, car: Ability) {
    const p = (this.path = racingPath(spline, car, collider)), n = p.x.length, rows = p.closed ? n + 1 : n, wrap = (i: number) => (p.closed ? (i + n) % n : Math.min(n - 1, Math.max(0, i)));
    const pos = new Float32Array(rows * 6), info = new Float32Array(rows * 6), idx: number[] = [];
    const hit = groundHit(), o = new THREE.Vector3(), way = new THREE.Vector3(), left = new THREE.Vector3();
    for (let r = 0; r < rows; r++) {
      const i = wrap(r), a = wrap(i - 1), b = wrap(i + 1);
      way.set(p.x[b]! - p.x[a]!, p.y[b]! - p.y[a]!, p.z[b]! - p.z[a]!);
      const ground = under(collider, o.set(p.x[i]!, p.y[i]!, p.z[i]!), hit);
      if (ground) o.copy(hit.point);
      left.crossVectors(ground ? hit.normal : THREE.Object3D.DEFAULT_UP, way).normalize().multiplyScalar(0.3);
      for (const s of [1, -1]) {
        const k = (r * 2 + (s < 0 ? 1 : 0)) * 3;
        pos.set([o.x + left.x * s, o.y + left.y * s + 0.025, o.z + left.z * s], k);
        info.set([r * (p.at[1]! - p.at[0]!), p.limit[i]!, s], k);
      }
      if (r) idx.push(r * 2 - 2, r * 2, r * 2 - 1, r * 2 - 1, r * 2, r * 2 + 1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('info', new THREE.BufferAttribute(info, 3));
    g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -6,
      uniforms: { at: { value: 0 }, speed: { value: 0 }, lap: { value: p.closed ? p.length : 1e9 } },
      vertexShader: 'attribute vec3 info; varying vec3 v; void main() { v = info; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `varying vec3 v; uniform float at, speed, lap;
      void main() {
        float ahead = mod(v.x - at, lap), mark = fract((v.x + abs(v.z) * 0.7) / 3.0), soft = fwidth(v.x) / 3.0;
        // The arrows run into one band where they would only flicker.
        float shape = mix(smoothstep(0.0, soft + 0.02, mark) * (1.0 - smoothstep(0.6 - soft, 0.62, mark)), 0.6, smoothstep(0.15, 0.5, soft));
        float a = shape * smoothstep(3.0, 9.0, ahead) * (1.0 - smoothstep(90.0, 150.0, ahead)) * (1.0 - smoothstep(0.75, 1.0, abs(v.z)));
        if (a < 0.01) discard;
        float over = speed / max(v.y, 1.0);
        vec3 c = mix(vec3(0.02, 0.55, 0.22), vec3(1.0, 0.55, 0.02), smoothstep(0.92, 1.0, over));
        gl_FragColor = vec4(mix(c, vec3(0.95, 0.04, 0.02), smoothstep(1.02, 1.12, over)), a * 0.72);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    }));
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
  }
  update(at: number, speed: number) { const u = this.mesh.material.uniforms; u.at!.value = at; u.speed!.value = speed; }
  dispose() { this.mesh.removeFromParent(); this.mesh.geometry.dispose(); this.mesh.material.dispose(); }
}
