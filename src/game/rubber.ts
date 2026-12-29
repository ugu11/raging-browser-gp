import * as THREE from 'three';
import type { Track } from '../ac/track.ts';
import { racingPath, type Path } from './racing-line.ts';

/** Roughly a GT car. Where a line gets black hardly depends on the car, and everyone should see the same road. */
const TYPICAL = { grip: 1.35, downforce: 0.0012, topSpeed: 75, brakes: 1 };
/** Beyond this many metres a vertex has nothing to do with the line. */
const REACH = 24;

/** How rubbered each point of a line is, 0..1: most where cars brake, much in corners, a little on straights. */
export function wearOf(p: Path): Float32Array {
  const n = p.x.length, gap = p.at[1]! - p.at[0]!, wrap = (i: number) => (p.closed ? (i + n) % n : Math.min(n - 1, Math.max(0, i))), raw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = wrap(i - 3), b = wrap(i + 3), v = p.limit[i]!, w = p.limit[wrap(i + 1)]!;
    const turn = Math.atan2((p.x[i]! - p.x[a]!) * (p.z[b]! - p.z[i]!) - (p.z[i]! - p.z[a]!) * (p.x[b]! - p.x[i]!), (p.x[i]! - p.x[a]!) * (p.x[b]! - p.x[i]!) + (p.z[i]! - p.z[a]!) * (p.z[b]! - p.z[i]!));
    raw[i] = Math.min(1, 0.3 + 0.6 * Math.min(1, Math.max(0, (v * v - w * w) / (2 * gap)) / 8) + 0.3 * Math.min(1, ((Math.abs(turn) / (3 * gap)) * v * v) / 11));
  }
  // It builds up and fades over some thirty metres.
  const half = Math.max(1, Math.round(16 / gap)), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { for (let k = -half; k <= half; k++) out[i]! += raw[wrap(i + k)]! / (2 * half + 1); if (!p.closed) out[i]! *= 0.7; }
  return out;
}

/** Finds where points lie on a path quickly: a track has hundreds of thousands of vertices. */
export class PathFinder {
  private cells = new Map<number, number[]>();
  private path: Path;
  constructor(path: Path) {
    this.path = path;
    for (let i = 0; i < path.x.length; i++) {
      const k = this.key(Math.floor(path.x[i]! / REACH), Math.floor(path.z[i]! / REACH)), c = this.cells.get(k);
      if (c) c.push(i); else this.cells.set(k, [i]);
    }
  }
  private key(i: number, j: number) { return (i + 32768) * 65536 + j + 32768; }
  /** Writes metres to the left of the path and metres along it, and returns the nearest point's index, or -1 when too far. */
  find(x: number, y: number, z: number, out: { side: number; at: number }): number {
    const p = this.path, n = p.x.length, ci = Math.floor(x / REACH), cj = Math.floor(z / REACH);
    let best = REACH * REACH, near = -1;
    for (let i = ci - 1; i <= ci + 1; i++) for (let j = cj - 1; j <= cj + 1; j++) for (const k of this.cells.get(this.key(i, j)) ?? []) {
      const d = (p.x[k]! - x) ** 2 + (p.z[k]! - z) ** 2;
      if (d < best && Math.abs(p.y[k]! - y) < 4) { best = d; near = k; } // not the road on the bridge above
    }
    if (near < 0) return -1;
    const wrap = (i: number) => (p.closed ? (i + n) % n : Math.min(n - 1, Math.max(0, i))), a = wrap(near - 1), b = wrap(near + 1);
    const tx = p.x[b]! - p.x[a]!, tz = p.z[b]! - p.z[a]!, l = Math.hypot(tx, tz) || 1, dx = x - p.x[near]!, dz = z - p.z[near]!;
    out.side = (tz * dx - tx * dz) / l;
    out.at = p.at[near]! + (tx * dx + tz * dz) / l;
    return near;
  }
}

/**
 * Tells every paved vertex where on the racing line it is, for the ground shader to darken the road there: `line` holds metres
 * to the left of it, metres along it, how rubbered it is, and metres to the edge of the road. Nothing without a line.
 */
export function layRubber({ group, spline, collider }: Pick<Track, 'group' | 'spline' | 'collider'>) {
  const roads = (group.children as THREE.Mesh<THREE.BufferGeometry, THREE.Material>[]).filter((m) => m.material.userData.paved);
  if (!spline || !roads.length) return;
  const path = racingPath(spline, TYPICAL, collider), wear = wearOf(path), finder = new PathFinder(path), at = { side: 0, at: 0 }, n = path.x.length;
  const { edges } = spline.line, gap = path.at[1]!;
  // How far the path has moved from the line the widths belong to.
  const room = Array.from({ length: n }, (_, i) => {
    const s = spline.sample(i * gap), off = (path.x[i]! - s.x) * Math.cos(s.heading) - (path.z[i]! - s.z) * Math.sin(s.heading);
    return [s.left - off, s.right + off] as const;
  });
  for (const { geometry: g } of roads) {
    const pos = g.getAttribute('position'), line = new Float32Array(pos.count * 4);
    for (let i = 0; i < pos.count; i++) {
      const k = finder.find(pos.getX(i), pos.getY(i), pos.getZ(i), at);
      if (k < 0) line.set([REACH, 0, 0, 99], i * 4);
      else line.set([at.side, at.at, wear[k]!, edges ? Math.min(room[k]![0] - at.side, room[k]![1] + at.side) : 99], i * 4);
    }
    g.setAttribute('line', new THREE.BufferAttribute(line, 4));
  }
}

/**
 * Tells every paved vertex how far it lies below the road around it, in metres, which is where water gathers: dips, and the lower
 * side of a road that leans. Needs no line. Worked out on squares of four metres, one height for each road that crosses there.
 */
export function layWater({ group }: Pick<Track, 'group'>) {
  const roads = (group.children as THREE.Mesh<THREE.BufferGeometry, THREE.Material>[]).filter((m) => m.material.userData.paved);
  interface Level { y: number; n: number; low: number }
  const SIZE = 4, squares = new Map<number, Level[]>(), key = (i: number, j: number) => (i + 32768) * 65536 + j + 32768;
  const near = (l: Level[] | undefined, y: number) => l?.find((v) => Math.abs(v.y - y) < 3);
  const at = (pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, i: number) => key(Math.floor(pos.getX(i) / SIZE), Math.floor(pos.getZ(i) / SIZE));
  for (const { geometry: g } of roads) {
    const pos = g.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const k = at(pos, i), y = pos.getY(i), l = squares.get(k), v = near(l, y);
      if (v) v.y += (y - v.y) / ++v.n; else if (l) l.push({ y, n: 1, low: 0 }); else squares.set(k, [{ y, n: 1, low: 0 }]);
    }
  }
  for (const [k, levels] of squares) for (const v of levels) {
    let sum = 0, n = 0;
    for (let a = -3; a <= 3; a++) for (let b = -3; b <= 3; b++) { const o = near(squares.get(k + a * 65536 + b), v.y); if (o) { sum += o.y; n++; } }
    v.low = sum / n - v.y;
  }
  // On a steep road the height of a square has moved on since its first points were counted, so here the closest one does, however far.
  const closest = (l: Level[], y: number) => l.reduce((a, b) => (Math.abs(b.y - y) < Math.abs(a.y - y) ? b : a));
  for (const { geometry: g } of roads) {
    const pos = g.getAttribute('position');
    g.setAttribute('low', new THREE.BufferAttribute(Float32Array.from({ length: pos.count }, (_, i) => closest(squares.get(at(pos, i))!, pos.getY(i)).low), 1));
  }
}
