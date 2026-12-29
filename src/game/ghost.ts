import * as THREE from 'three';
import type { CarModel } from '../ac/car.ts';
import type { LapTrace } from './lap-trace.ts';
import { CarView } from './view.ts';

/** Whose lap drives along: nobody's, this driver's best, the record of the track, or the record with the same car. */
export const GHOSTS = ['off', 'mine', 'world', 'car'] as const;
export type GhostKind = (typeof GHOSTS)[number];
export const GHOST_NAMES: Record<GhostKind, string> = { off: 'Off', mine: 'My best lap', world: 'World record', car: 'World record with my car' };
const TINT: Record<GhostKind, number> = { off: 0, mine: 0xbfe6ff, world: 0xc39bff, car: 0xffd76a };

/** Nearer than this many metres the ghost fades, so that it never covers the road, and is gone by the second figure. */
const FADE = [9, 2.5] as const, OPACITY = 0.5;

/** A see-through car that repeats a recorded lap. Nothing can touch it. */
export class Ghost {
  readonly lap: LapTrace;
  private view: CarView;
  /** Draws only depth first: otherwise seats, engine and far side would shine through the body. */
  private depth = new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true });
  private skin: THREE.MeshLambertMaterial;
  private position = new THREE.Vector3();
  private before = new THREE.Vector3();
  private rotation = new THREE.Quaternion();
  constructor(lap: LapTrace, model: CarModel, kind: GhostKind, label: string) {
    this.lap = lap;
    this.skin = new THREE.MeshLambertMaterial({ color: TINT[kind], emissive: TINT[kind], emissiveIntensity: 0.35, transparent: true, opacity: OPACITY, depthWrite: false });
    this.view = new CarView(model, label);
    const parts: THREE.Mesh[] = [];
    this.view.root.traverse((o) => { if (o instanceof THREE.Mesh) parts.push(o); });
    for (const m of parts) {
      // The soft shadow under the car is not part of the model.
      if (m.material instanceof THREE.ShaderMaterial && m.parent === this.view.root) { m.removeFromParent(); continue; }
      m.castShadow = m.receiveShadow = false;
      m.material = this.depth;
      m.renderOrder = 1;
      const seen = new THREE.Mesh(m.geometry, this.skin);
      seen.renderOrder = 2;
      m.add(seen);
    }
    this.view.root.visible = false;
  }
  get root() { return this.view.root; }
  /** `time` into the lap, null while none is being timed. */
  update(time: number | null, eye: THREE.Vector3, car: THREE.Vector3, dt: number) {
    const { root } = this.view;
    if (time === null || time < 0 || !this.lap.at(time, this.position, this.rotation)) { root.visible = false; return; }
    const moved = root.visible ? this.before.distanceTo(this.position) : 0;
    this.view.update(this.position, this.rotation, 0, moved > 20 || !dt ? 0 : moved / dt, null, null, dt);
    this.before.copy(this.position);
    const near = Math.min(this.position.distanceTo(car), this.position.distanceTo(eye)), shown = THREE.MathUtils.smoothstep(near, FADE[1], FADE[0]);
    this.skin.opacity = OPACITY * shown;
    root.visible = shown > 0;
    this.view.fadeTag(near);
  }
  /** Geometry belongs to the model, which may be in use elsewhere. */
  dispose() { this.view.dispose(); this.depth.dispose(); this.skin.dispose(); }
}
