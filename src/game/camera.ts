import * as THREE from 'three';
import type { Collider, GroundHit } from '../ac/collider.ts';
import type { CarShape } from '../ac/car.ts';

export const CAMERAS = ['Chase', 'Far', 'Bonnet', 'Cockpit'] as const;
const hit: GroundHit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: { kind: 'road', grip: 1, drag: 0 } };
const want = new THREE.Vector3(), look = new THREE.Vector3(), dir = new THREE.Vector3(), up = new THREE.Vector3();

export class CameraRig {
  mode = 0;
  private yaw: number | null = null;
  private height = 0;
  private shake = 0;
  bump(v: number) { this.shake = Math.min(0.35, this.shake + v * 0.02); }
  snap() { this.yaw = null; }

  update(cam: THREE.PerspectiveCamera, car: { position: THREE.Vector3; rotation: THREE.Quaternion; velocity: THREE.Vector3 }, shape: CarShape, eye: THREE.Vector3, collider: Collider, lookBack: boolean, dt: number) {
    const speed = car.velocity.length(), back = lookBack ? -1 : 1;
    this.shake *= Math.exp(-6 * dt);
    if (this.mode >= 2) {
      const p = this.mode === 2 ? want.set(0, shape.height * 0.88, shape.wheelbase * 0.22) : want.copy(eye);
      cam.position.copy(p).applyQuaternion(car.rotation).add(car.position);
      look.set(0, -0.06, 10 * back).applyQuaternion(car.rotation).add(cam.position);
      cam.up.copy(up.set(0, 1, 0).applyQuaternion(car.rotation));
      cam.near = 0.12;
      cam.fov = 64 + speed * 0.08;
    } else {
      dir.set(0, 0, 1).applyQuaternion(car.rotation);
      let target = Math.atan2(dir.x, dir.z);
      if (speed > 6 && dir.dot(car.velocity) > 0) { // look partly where the car is going, which reads slides better
        const v = Math.atan2(car.velocity.x, car.velocity.z);
        target += Math.atan2(Math.sin(v - target), Math.cos(v - target)) * 0.4;
      }
      if (this.yaw === null) { this.yaw = target; this.height = car.position.y; }
      this.yaw += Math.atan2(Math.sin(target - this.yaw), Math.cos(target - this.yaw)) * (1 - Math.exp(-7 * dt));
      this.height += (car.position.y - this.height) * (1 - Math.exp(-14 * dt));
      const far = this.mode === 1, dist = -shape.rear + (far ? 6.2 : 3.4) + speed * 0.012, h = shape.height + (far ? 1.6 : 0.65);
      const y = this.yaw + (lookBack ? Math.PI : 0);
      look.set(car.position.x, this.height + shape.height * 0.8, car.position.z);
      want.set(car.position.x - Math.sin(y) * dist, this.height + h, car.position.z - Math.cos(y) * dist);
      dir.subVectors(want, look);
      const len = dir.length();
      dir.divideScalar(len);
      if (collider.cast(look, dir, len + 0.3, hit)) want.copy(look).addScaledVector(dir, Math.max(0.5, hit.distance - 0.3));
      cam.position.copy(want);
      look.x += Math.sin(y) * 4; look.z += Math.cos(y) * 4;
      cam.up.set(0, 1, 0);
      cam.near = 0.3;
      cam.fov = 58 + Math.min(18, speed * 0.2);
    }
    if (this.shake > 0.005) cam.position.add(dir.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(this.shake));
    cam.lookAt(look);
  }
}
