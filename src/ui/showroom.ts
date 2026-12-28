import * as THREE from 'three';
import type { CarModel } from '../ac/car.ts';
import type { Stage } from '../game/stage.ts';
import { CarView } from '../game/view.ts';

/** The turntable behind the menus. */
export class Showroom {
  private group = new THREE.Group();
  private view: CarView | null = null;
  private angle = 0.6;
  private stage: Stage;
  private origin = new THREE.Vector3();
  private rotation = new THREE.Quaternion();
  constructor(stage: Stage) {
    this.stage = stage;
    const floor = new THREE.Mesh(new THREE.CircleGeometry(400, 48).rotateX(-Math.PI / 2), new THREE.MeshLambertMaterial({ color: 0x9aa3a4 }));
    const plate = new THREE.Mesh(new THREE.CircleGeometry(3.4, 64).rotateX(-Math.PI / 2).translate(0, 0.01, 0), new THREE.MeshLambertMaterial({ color: 0x84898a }));
    floor.receiveShadow = plate.receiveShadow = true;
    this.group.add(floor, plate);
  }
  show(on: boolean) { if (on) this.stage.scene.add(this.group); else this.group.removeFromParent(); }
  setCar(model: CarModel | null) {
    this.view?.dispose();
    this.view = model && new CarView(model);
    if (this.view) this.group.add(this.view.root);
  }
  update(dt: number) {
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) this.angle += dt * 0.22;
    this.rotation.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, this.angle);
    this.view?.update(this.origin, this.rotation, 0.25, 0, null, null, dt);
    const cam = this.stage.camera, wide = innerWidth > 900, shape = this.view?.model.shape;
    const size = shape ? (shape.front - shape.rear) / 4.4 : 1;
    cam.position.set(0, 1.7 * size, (wide ? 6.4 : 9) * size);
    cam.up.set(0, 1, 0);
    cam.near = 0.3;
    cam.fov = 42;
    cam.lookAt(0, 0.45, 0);
    // Keep the car clear of the panel by shifting the picture, not the camera.
    const w = innerWidth, h = innerHeight;
    if (wide) cam.setViewOffset(w, h, -200, 40, w, h); else cam.setViewOffset(w, h, 0, h * 0.3, w, h);
    this.stage.render(dt, this.origin);
    cam.clearViewOffset();
  }
}
