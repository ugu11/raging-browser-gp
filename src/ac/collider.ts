import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

export interface Surface { kind: 'road' | 'kerb' | 'grass' | 'sand'; grip: number; drag: number; /** counts as track; when absent, road and kerb do */ valid?: boolean }
export interface GroundHit { distance: number; point: THREE.Vector3; normal: THREE.Vector3; surface: Surface }

const ray = new THREE.Ray();

/** Vertex indices of the triangles more than about 57 degrees from flat. */
function steep(p: Float32Array) {
  const out: number[] = [];
  for (let i = 0; i + 8 < p.length; i += 9) {
    const ax = p[i + 3]! - p[i]!, ay = p[i + 4]! - p[i + 1]!, az = p[i + 5]! - p[i + 2]!, bx = p[i + 6]! - p[i]!, by = p[i + 7]! - p[i + 1]!, bz = p[i + 8]! - p[i + 2]!;
    const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx, l = Math.hypot(x, y, z);
    if (l > 1e-8 && Math.abs(y) <= 0.55 * l) for (let k = 0; k < 3; k++) out.push(i / 3 + k);
  }
  return new Uint32Array(out);
}

/** Static world collision: rays for wheels and camera, upright triangles for bodywork. */
export class Collider {
  readonly bvh: MeshBVH;
  /** Only what a car can run into, so that open road costs next to nothing. */
  private upright: MeshBVH | null = null;
  private surfaceOf: Uint8Array;
  private surfaces: Surface[];
  constructor(positions: Float32Array, surfaceOf: Uint8Array, surfaces: Surface[]) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.bvh = new MeshBVH(g, { indirect: true });
    const walls = steep(positions);
    if (walls.length) this.upright = new MeshBVH(new THREE.BufferGeometry().setAttribute('position', g.getAttribute('position')).setIndex(new THREE.BufferAttribute(walls, 1)));
    this.surfaceOf = surfaceOf;
    this.surfaces = surfaces;
  }
  cast(origin: THREE.Vector3, dir: THREE.Vector3, far: number, out: GroundHit): boolean {
    ray.origin.copy(origin);
    ray.direction.copy(dir);
    const hit = this.bvh.raycastFirst(ray, THREE.DoubleSide, 0, far);
    if (!hit || hit.distance > far) return false;
    out.distance = hit.distance;
    out.point.copy(hit.point);
    out.normal.copy(hit.face!.normal);
    if (out.normal.dot(dir) > 0) out.normal.negate();
    out.surface = this.surfaces[this.surfaceOf[hit.faceIndex!]!]!;
    return true;
  }
  /** Calls back with every triangle that may touch a box, and what it is. */
  within(box: THREE.Box3, visit: (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, surface: Surface) => void) {
    this.bvh.shapecast({ intersectsBounds: (b) => box.intersectsBox(b), intersectsTriangle: (t, i) => { visit(t.a, t.b, t.c, this.surfaces[this.surfaceOf[i]!]!); return false; } });
  }
  /** Calls back with every near-vertical triangle that may touch a box. */
  walls(box: THREE.Box3, visit: (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => void) {
    this.upright?.shapecast({ intersectsBounds: (b) => box.intersectsBox(b), intersectsTriangle: (t) => { visit(t.a, t.b, t.c); return false; } });
  }
}
