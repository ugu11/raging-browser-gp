import * as THREE from 'three';
import type { CarShape } from '../ac/car.ts';
import type { CarPhysics } from './physics.ts';

/** Bodywork starts this far above the road. Anything lower is a kerb and left to the wheels. */
const CLEARANCE = 0.25;
/** Mirrors count towards a model's width, and nobody enjoys losing a race to a mirror. */
const BODY = 0.97;
/** A direction the car was clear in one step ago, give or take this much, is the way it came in. */
const SLOP = 0.08;
const SKIN = 1e-3;
const WALL = { bounce: 0.15, friction: 0.22 }, CAR = { bounce: 0.15, friction: 0.3 };
/** Hits turn a car less than bare physics says, so that a clipped barrier can be caught on a keyboard. */
const STEADY = 1.5;
const MAX_SPIN = 3, MAX_REBOUND = 3;
const STEP = 1 / 120;

const clamp = THREE.MathUtils.clamp;
const bodyHeight = (s: CarShape) => Math.max(0.9, s.height);
/** Yaw inertia per kg; the same figure the tyres turn, or a guess from its size. */
const inertia = (c: { shape: CarShape; inertia?: number }) => (c.inertia ?? (c.shape.wheelbase / 2) ** 2 * 1.2) * STEADY;

const matrix = new THREE.Matrix4(), back = new THREE.Quaternion(), box = new THREE.Box3();
const left = new THREE.Vector3(), upward = new THREE.Vector3(), nose = new THREE.Vector3(), v = new THREE.Vector3(), from = new THREE.Vector3();
const corner = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];

/** Movement of one car in the plane it drives on: x and z, and yaw. */
interface Motion { x: number; z: number; yaw: number; /** 1 / mass and 1 / yaw inertia */ m: number; i: number }
/** Something being hit at (x, z) from a car's centre, pushing it along (nx, nz). */
interface Contact { x: number; z: number; nx: number; nz: number; want: number; push: number; drag: number; /** Same point from the other car's centre. */ ox: number; oz: number }
const contacts: Contact[] = [];
let touching = 0;
function contact(x: number, z: number, nx: number, nz: number, ox = 0, oz = 0) {
  const c = (contacts[touching] ??= {} as Contact);
  touching++;
  c.x = x; c.z = z; c.nx = nx; c.nz = nz; c.ox = ox; c.oz = oz; c.want = c.push = c.drag = 0;
}

/** Speed of a's contact point relative to b's along (dx, dz). */
const closing = (a: Motion, b: Motion, c: Contact, dx: number, dz: number) =>
  (a.x + a.yaw * c.z - b.x - b.yaw * c.oz) * dx + (a.z - a.yaw * c.x - b.z + b.yaw * c.ox) * dz;
/** How hard it is to change that speed. */
function mass(a: Motion, b: Motion, c: Contact, dx: number, dz: number) {
  const ra = c.z * dx - c.x * dz, rb = c.oz * dx - c.ox * dz;
  return 1 / (a.m + b.m + ra * ra * a.i + rb * rb * b.i);
}
function apply(a: Motion, b: Motion, c: Contact, dx: number, dz: number, j: number) {
  a.x += dx * j * a.m; a.z += dz * j * a.m; a.yaw += (c.z * dx - c.x * dz) * j * a.i;
  b.x -= dx * j * b.m; b.z -= dz * j * b.m; b.yaw -= (c.oz * dx - c.ox * dz) * j * b.i;
}

/** Stops everything in `contacts` from closing, with friction, and tells `car` how hard and how fast it was. */
function solve(car: CarPhysics, a: Motion, b: Motion, { bounce, friction }: typeof WALL) {
  let slide = 0;
  for (let i = 0; i < touching; i++) {
    const c = contacts[i]!, vn = closing(a, b, c, c.nx, c.nz);
    car.impact = Math.max(car.impact, -vn);
    // Only real hits bounce, or a car leaning on a wall would buzz.
    if (vn < -1) c.want = Math.min(-vn * bounce, MAX_REBOUND);
    slide = Math.max(slide, Math.abs(closing(a, b, c, c.nz, -c.nx)));
  }
  for (let round = 0; round < 6; round++) for (let i = 0; i < touching; i++) {
    const c = contacts[i]!, { nx, nz } = c;
    const push = Math.max(0, c.push + (c.want - closing(a, b, c, nx, nz)) * mass(a, b, c, nx, nz));
    apply(a, b, c, nx, nz, push - c.push);
    c.push = push;
    const most = push * friction, drag = clamp(c.drag - closing(a, b, c, nz, -nx) * mass(a, b, c, nz, -nx), -most, most);
    apply(a, b, c, nz, -nx, drag - c.drag);
    c.drag = drag;
  }
  if (touching) car.scrape = Math.max(car.scrape, Math.min(1, slide / 25));
}
const spun = (before: number, after: number) => clamp(after, Math.min(before, -MAX_SPIN), Math.max(before, MAX_SPIN));

/** The part of a wall triangle at the height of the bodywork, seen from above in the car's own axes. */
interface Slice { n: number; x: number[]; z: number[]; nx: number; nz: number }
const slices: Slice[] = [];
let sliced = 0;
function slice(low: number, high: number) {
  const s = (slices[sliced] ??= { n: 0, x: [], z: [], nx: 0, nz: 0 });
  const [a, b, c] = corner as [THREE.Vector3, THREE.Vector3, THREE.Vector3];
  s.nx = (b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y);
  s.nz = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const l = Math.hypot(s.nx, s.nz);
  if (l < 1e-9) return;
  s.nx /= l; s.nz /= l; s.n = 0;
  for (let i = 0; i < 3; i++) {
    const p = corner[i]!, q = corner[(i + 1) % 3]!;
    if (p.y >= low && p.y <= high) { s.x[s.n] = p.x; s.z[s.n++] = p.z; }
    // Where this edge crosses the two heights, in the order it meets them.
    for (const y of p.y < q.y ? [low, high] : [high, low]) if ((p.y < y && q.y > y) || (p.y > y && q.y < y)) {
      const t = (y - p.y) / (q.y - p.y);
      s.x[s.n] = p.x + (q.x - p.x) * t; s.z[s.n++] = p.z + (q.z - p.z) * t;
    }
  }
  if (s.n > 1) sliced++;
}
const reach = (s: Slice, ax: number, az: number) => { let m = -Infinity; for (let i = 0; i < s.n; i++) m = Math.max(m, s.x[i]! * ax + s.z[i]! * az); return m; };

/** The car's outline now and one step ago, both in the axes it has now. */
const now = { x: 0, z: 0, cos: 1, sin: 0, w: 0, l: 0 }, then = { ...now };
/** How far an outline has to move along (ax, az) to clear a slice. */
const depth = (o: typeof now, s: Slice, ax: number, az: number) =>
  reach(s, ax, az) - (o.x * ax + o.z * az) + Math.abs(ax * o.cos - az * o.sin) * o.w + Math.abs(ax * o.sin + az * o.cos) * o.l;

const way = { x: 0, z: 0, depth: 0, rank: 0 };
/** Best way out of one slice, or false when it is not touching. */
function exit(s: Slice) {
  // Triangle winding in mods cannot be trusted; a wall faces the side the car was on.
  const side = (then.x - s.x[0]!) * s.nx + (then.z - s.z[0]!) * s.nz < 0 ? -1 : 1, fx = s.nx * side, fz = s.nz * side;
  const face = depth(now, s, fx, fz);
  if (face <= 0) return false;
  let entry = Infinity, any = face, ex = 0, ez = 0, ax = fx, az = fz;
  for (let i = 0; i < 4; i++) {
    const x = i < 2 ? 1 - i * 2 : 0, z = i < 2 ? 0 : 5 - i * 2, d = depth(now, s, x, z);
    if (d <= 0) return false;
    if (d < entry && depth(then, s, x, z) <= SLOP) { entry = d; ex = x; ez = z; }
    if (d < any) { any = d; ax = x; az = z; }
  }
  // Faces go first: once clear of one, the next piece of the same wall is no obstacle, so joints never catch the car.
  if (depth(then, s, fx, fz) <= SLOP) { way.x = fx; way.z = fz; way.depth = face; way.rank = 0; }
  else if (entry < Infinity) { way.x = ex; way.z = ez; way.depth = entry; way.rank = 1; }
  else { way.x = ax; way.z = az; way.depth = Math.min(any, 0.25); way.rank = 2; }
  return true;
}

/** Records both ends of the stretch of wall that touches the car when pushed along (ax, az). */
function touch(main: Slice, ax: number, az: number, cg: number) {
  const top = reach(main, ax, az), tx = az, tz = -ax;
  let a = Infinity, b = -Infinity;
  for (let k = 0; k < sliced; k++) {
    const s = slices[k]!;
    if (s !== main && (Math.abs(s.nx * ax + s.nz * az) < 0.98 || Math.abs(reach(s, ax, az) - top) > 0.03)) continue;
    for (let i = 0; i < s.n; i++) if (s.x[i]! * ax + s.z[i]! * az > top - 0.03) { const t = s.x[i]! * tx + s.z[i]! * tz; a = Math.min(a, t); b = Math.max(b, t); }
  }
  // Real cars have rounded corners: catching a post or the end of a wall with one turns the car aside instead of stopping it.
  const p = top * ax + a * tx - now.x, q = top * ax + b * tx - now.x, side = Math.sign(p + q);
  let nx = ax, nz = az;
  if (Math.abs(az) > 0.9 && Math.min(p * side, q * side) > now.w - 0.35) { nx = -side * 0.94; nz = Math.sign(az) * 0.34; }
  // Clip the wall line to the outline of the car.
  let lo = -Infinity, hi = Infinity;
  for (const [o, d, c, r] of [[top * ax, tx, now.x, now.w], [top * az, tz, now.z, now.l]] as const) {
    if (Math.abs(d) < 1e-6) continue;
    const m = (c - r - o) / d, n = (c + r - o) / d;
    lo = Math.max(lo, Math.min(m, n)); hi = Math.min(hi, Math.max(m, n));
  }
  a = Math.min(Math.max(a, lo), hi); b = Math.max(Math.min(b, hi), a);
  for (const t of b - a > 0.05 ? [a, b] : [(a + b) / 2]) contact(top * ax + t * tx, top * az + t * tz - cg, nx, nz);
}

/** Keeps the car on the right side of every wall, as a box that can spin off them and scrape along them. */
export function hitWalls(car: CarPhysics) {
  const { shape, position, rotation, collider } = car, high = bodyHeight(shape), mid = (shape.front + shape.rear) / 2;
  now.w = then.w = shape.halfWidth * BODY; now.l = then.l = (shape.front - shape.rear) / 2;
  matrix.makeRotationFromQuaternion(rotation).extractBasis(left, upward, nose);
  v.set(0, 0, 0);
  for (const [axis, r] of [[left, now.w], [upward, (high - CLEARANCE) / 2], [nose, now.l]] as const) { v.x += Math.abs(axis.x) * r; v.y += Math.abs(axis.y) * r; v.z += Math.abs(axis.z) * r; }
  from.copy(position).addScaledVector(upward, (high + CLEARANCE) / 2).addScaledVector(nose, mid);
  // A little wider than the car, to see whether a wall it touches goes on or ends there.
  box.min.copy(from).sub(v); box.max.copy(from).add(v);
  box.expandByScalar(0.3);
  back.copy(rotation).invert();
  sliced = touching = 0;
  collider.walls(box, (a, b, c) => {
    corner[0]!.subVectors(a, position).applyQuaternion(back);
    corner[1]!.subVectors(b, position).applyQuaternion(back);
    corner[2]!.subVectors(c, position).applyQuaternion(back);
    slice(CLEARANCE, high);
  });
  if (!sliced) return;

  now.x = 0; now.z = mid;
  v.set(0, 0, 1).applyQuaternion(car.previousRotation).applyQuaternion(back);
  const turn = Math.atan2(v.x, v.z);
  then.cos = Math.cos(turn); then.sin = Math.sin(turn);
  v.subVectors(car.previousPosition, position).applyQuaternion(back);
  const oldX = v.x, oldZ = v.z;
  then.x = oldX + then.sin * mid; then.z = oldZ + then.cos * mid;

  let clear = false;
  for (let i = 0; i < 8 && !clear; i++) {
    let main: Slice | null = null, x = 0, z = 0, d = 0, rank = 3;
    for (let k = 0; k < sliced; k++) if (exit(slices[k]!) && (way.rank < rank || (way.rank === rank && way.depth > d))) { main = slices[k]!; ({ x, z, depth: d, rank } = way); }
    if (!main) { clear = true; break; }
    // Two walls can take turns pushing; the first contact with each says it all.
    let known = false;
    for (let k = 0; k < touching; k++) known ||= contacts[k]!.nx * x + contacts[k]!.nz * z > 0.999;
    if (!known) touch(main, x, z, car.cg.z);
    now.x += x * (d + SKIN); now.z += z * (d + SKIN);
  }
  if (!touching) return;
  let dx = now.x, dz = now.z - mid, stuck = false;
  if (!clear) {
    // Wedged where no push helps. Stay put unless moving made it better, which lets a car back out of anything.
    const worst = (o: typeof now) => {
      let w = 0;
      for (let k = 0; k < sliced; k++) {
        const s = slices[k]!;
        w = Math.max(w, Math.min(depth(o, s, s.nx, s.nz), depth(o, s, -s.nx, -s.nz), depth(o, s, o.cos, -o.sin), depth(o, s, -o.cos, o.sin), depth(o, s, o.sin, o.cos), depth(o, s, -o.sin, -o.cos)));
      }
      return w;
    };
    if (worst(then) < worst(now)) { stuck = true; dx = oldX; dz = oldZ; rotation.copy(car.previousRotation); }
  }
  position.addScaledVector(left, dx).addScaledVector(nose, dz);

  own.x = car.velocity.dot(left); own.z = car.velocity.dot(nose); own.yaw = car.yawRate; own.m = 1; own.i = 1 / inertia(car);
  still.x = still.z = still.yaw = still.m = still.i = 0;
  const { x, z } = own;
  solve(car, own, still, WALL);
  car.velocity.addScaledVector(left, own.x - x).addScaledVector(nose, own.z - z);
  car.yawRate = spun(car.yawRate, own.yaw);
  if (stuck) { car.velocity.multiplyScalar(0.7); car.yawRate *= 0.7; }
}
const own: Motion = { x: 0, z: 0, yaw: 0, m: 1, i: 1 }, still: Motion = { x: 0, z: 0, yaw: 0, m: 0, i: 0 };

export interface Body {
  position: THREE.Vector3; rotation: THREE.Quaternion; velocity: THREE.Vector3; shape: CarShape; mass: number; yawRate?: number; /** Yaw inertia per kg. */ inertia?: number;
  /** Speed and spin we gave it that its own driver has not reported back yet. */
  kick?: THREE.Vector3; spin?: number;
  /** Appeared on top of us, so it is let through until it is clear. */
  ghost?: boolean;
  /** False for a car nobody is steering. */
  solid?: boolean;
}

interface Outline { x: number; z: number; fx: number; fz: number; w: number; l: number }
const mine: Outline = { x: 0, z: 0, fx: 0, fz: 1, w: 1, l: 2 }, theirs: Outline = { ...mine }, rival: Motion = { ...still };
function outline(o: Outline, p: THREE.Vector3, q: THREE.Quaternion, s: CarShape) {
  v.set(0, 0, 1).applyQuaternion(q);
  const l = Math.hypot(v.x, v.z) || 1, mid = (s.front + s.rear) / 2;
  o.fx = v.x / l; o.fz = v.z / l; o.x = p.x + o.fx * mid; o.z = p.z + o.fz * mid;
  o.w = s.halfWidth * BODY; o.l = (s.front - s.rear) / 2;
}
const extent = (o: Outline, ax: number, az: number) => Math.abs(ax * o.fz - az * o.fx) * o.w + Math.abs(ax * o.fx + az * o.fz) * o.l;

/**
 * Hits another car. Both drivers' browsers work out the same collision and each keeps its own half, so
 * everything here is the same seen from either side. `lead` is how long after `other.position` this is, in seconds.
 */
export function collideCars(car: CarPhysics, other: Body, lead = 0) {
  if (other.solid === false || car.untouchable > 0) { other.ghost = true; return; }
  from.copy(other.position).addScaledVector(other.velocity, lead);
  if (car.position.distanceToSquared(from) > 100 || Math.abs(car.position.y - from.y) > 1.3) { other.ghost = false; return; }
  outline(mine, car.position, car.rotation, car.shape);
  outline(theirs, from, other.rotation, other.shape);
  const dx = mine.x - theirs.x, dz = mine.z - theirs.z, rx = car.velocity.x - other.velocity.x, rz = car.velocity.z - other.velocity.z;
  let best = Infinity, over = 0, nx = 0, nz = 0;
  for (let i = 0; i < 4; i++) {
    const o = i < 2 ? mine : theirs, side = i % 2 === 0;
    let ax = side ? o.fz : o.fx, az = side ? -o.fx : o.fz;
    if (dx * ax + dz * az < 0) { ax = -ax; az = -az; }
    const d = extent(mine, ax, az) + extent(theirs, ax, az) - dx * ax - dz * az;
    if (d <= 0) { other.ghost = false; return; }
    // The way in is the one that was open a moment ago. Clipping a corner by a hand's width counts as rubbing.
    const score = d + (rx * ax + rz * az) * 2 * STEP - (side ? 0.15 : 0);
    if (score < best) { best = score; over = d; nx = ax; nz = az; }
  }
  if (other.ghost) return;
  // Deeper than any crash gets in one step: one of us has just been put here.
  if (over > (mine.w + theirs.w) * 0.6 + Math.hypot(rx, rz) * 3 * STEP) { other.ghost = true; return; }

  // Corners inside the other car, and the two that are furthest apart along the contact.
  let tx = nz, tz = -nx, lo = Infinity, hi = -Infinity;
  if (tx < 0 || (tx === 0 && tz < 0)) { tx = -tx; tz = -tz; }
  for (const [a, b] of [[mine, theirs], [theirs, mine]] as const) for (const i of [1, -1]) for (const k of [1, -1]) {
    const x = a.x + a.fz * a.w * i + a.fx * a.l * k, z = a.z - a.fx * a.w * i + a.fz * a.l * k, ex = x - b.x, ez = z - b.z;
    if (Math.abs(ex * b.fz - ez * b.fx) > b.w + 0.02 || Math.abs(ex * b.fx + ez * b.fz) > b.l + 0.02) continue;
    lo = Math.min(lo, x * tx + z * tz); hi = Math.max(hi, x * tx + z * tz);
  }
  if (lo > hi) lo = hi = ((mine.x + theirs.x) * tx + (mine.z + theirs.z) * tz) / 2;
  const at = mine.x * nx + mine.z * nz - extent(mine, nx, nz) + over / 2;
  touching = 0;
  for (const t of hi - lo > 0.05 ? [lo, hi] : [(lo + hi) / 2]) {
    const x = at * nx + t * tx, z = at * nz + t * tz;
    contact(x - car.position.x, z - car.position.z, nx, nz, x - from.x, z - from.z);
  }

  own.x = car.velocity.x; own.z = car.velocity.z; own.yaw = car.yawRate; own.m = 1 / car.specs.mass; own.i = own.m / inertia(car);
  rival.x = other.velocity.x; rival.z = other.velocity.z; rival.yaw = other.yawRate ?? 0; rival.m = 1 / other.mass; rival.i = rival.m / inertia(other);
  solve(car, own, rival, CAR);
  car.velocity.x = own.x; car.velocity.z = own.z;
  car.yawRate = spun(car.yawRate, own.yaw);
  if (other.kick) {
    // Its browser needs a moment to tell us it was hit. Until then remember it, or we would hit it again every step.
    v.set(rival.x - other.velocity.x, 0, rival.z - other.velocity.z);
    other.kick.add(v);
    other.velocity.add(v);
    const spin = spun(other.yawRate ?? 0, rival.yaw) - (other.yawRate ?? 0);
    other.spin = (other.spin ?? 0) + spin;
    other.yawRate = (other.yawRate ?? 0) + spin;
  }
  // Ease apart; the lighter car gives way more, and never through a wall.
  const share = Math.min(0.06, 0.3 * Math.max(0, over - 0.01)) * (other.mass / (other.mass + car.specs.mass));
  if (share > 0) { car.position.x += nx * share; car.position.z += nz * share; hitWalls(car); }
}
