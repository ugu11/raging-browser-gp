import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

export interface Surface { kind: 'road' | 'kerb' | 'grass' | 'sand'; grip: number; drag: number; /** counts as track; when absent, road and kerb do */ valid?: boolean }
export interface GroundHit { distance: number; point: THREE.Vector3; normal: THREE.Vector3; surface: Surface }

const ray = new THREE.Ray();
const tri = new THREE.Triangle();
const closest = new THREE.Vector3();
const sphere = new THREE.Sphere();
const triNormal = new THREE.Vector3();

/** Static world collision: rays for wheels and camera, spheres for bodywork against walls. */
export class Collider {
  readonly bvh: MeshBVH;
  private surfaceOf: Uint8Array;
  private surfaces: Surface[];
  constructor(positions: Float32Array, surfaceOf: Uint8Array, surfaces: Surface[]) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.bvh = new MeshBVH(g, { indirect: true });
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
  /** Deepest overlap between a sphere and near-vertical triangles. Returns depth, writes the push direction. */
  hitWall(center: THREE.Vector3, radius: number, push: THREE.Vector3): number {
    let depth = 0;
    sphere.set(center, radius);
    this.bvh.shapecast({
      intersectsBounds: (box) => sphere.intersectsBox(box),
      intersectsTriangle: (t) => {
        t.getNormal(triNormal);
        if (Math.abs(triNormal.y) > 0.55) return false;
        tri.copy(t).closestPointToPoint(center, closest);
        const d = closest.distanceTo(center);
        if (radius - d > depth && d > 1e-5) {
          depth = radius - d;
          push.subVectors(center, closest).setY(0);
          if (push.lengthSq() < 1e-8) push.copy(triNormal).setY(0);
          push.normalize();
        }
        return false;
      },
    });
    return depth;
  }
}
