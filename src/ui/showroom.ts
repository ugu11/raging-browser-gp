import * as THREE from 'three';
import type { CarModel } from '../ac/car.ts';
import type { Stage } from '../game/stage.ts';
import { CarView } from '../game/view.ts';
import { sceneOf, type Place, type Scene } from './scenes.ts';

/** The car behind the menus, in a place that suits the kind of race. */
export class Showroom {
  private group = new THREE.Group();
  private view: CarView | null = null;
  private time = 0;
  private stage: Stage;
  private origin = new THREE.Vector3();
  private rotation = new THREE.Quaternion();
  private place: Place | null = null;
  private scene!: Scene;
  private on = false;
  constructor(stage: Stage, place: Place) { this.stage = stage; this.setPlace(place); }
  setPlace(p: Place) {
    if (p === this.place) return;
    this.scene?.group.removeFromParent();
    this.place = p;
    this.scene = sceneOf(p);
    this.group.add(this.scene.group);
    if (this.on) this.light();
  }
  private light() { this.stage.setConditions(this.scene.conditions, this.scene.lamps); }
  show(on: boolean) { this.on = on; if (on) { this.stage.scene.add(this.group); this.light(); } else this.group.removeFromParent(); }
  setCar(model: CarModel | null) {
    this.view?.dispose();
    this.view = model && new CarView(model);
    if (this.view) this.group.add(this.view.root);
  }
  update(dt: number) {
    if (!this.stage.calm.matches) this.time += dt;
    const cam = this.stage.camera, w = innerWidth, h = innerHeight, beside = w > 900 || (w > h && h <= 500), shape = this.view?.model.shape, { angle, swing } = this.scene;
    const size = shape ? (shape.front - shape.rear) / 4.4 : 1, a = angle + swing * Math.sin(this.time * 0.13), far = (beside ? 6.6 : w > h ? 9 : 11.5) * size;
    if (shape) this.origin.z = -(shape.front + shape.rear) / 2;
    this.view?.update(this.origin, this.rotation, 0.25, 0, null, null, dt);
    cam.position.set(Math.sin(a) * far, 1.55 * size, Math.cos(a) * far);
    cam.up.set(0, 1, 0);
    cam.near = 0.3;
    cam.fov = 42;
    cam.lookAt(0, 0.6, 0);
    // Keep the car clear of the panel by shifting the picture, not the camera.
    if (beside) cam.setViewOffset(w, h, -Math.min(200, w * 0.26), 20, w, h); else cam.setViewOffset(w, h, 0, h * -0.2, w, h);
    this.stage.covered = beside ? Math.min(400, w * 0.52) / w : 0;
    this.stage.render(dt, this.origin);
    this.stage.covered = 0;
    cam.clearViewOffset();
  }
}
