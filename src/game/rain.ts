import * as THREE from 'three';
import { LOOK, sky } from '../ac/shade.ts';
import type { Conditions } from './conditions.ts';
import type { Quality } from './stage.ts';

/** Streaks in the air around the camera. */
export const DROPS: Record<Quality, number> = { low: 300, medium: 1100, high: 2600 };
/** The part of them left for people who asked for less motion. */
export const CALM = 0.2;
/** The space they fill, metres: across, up, along. It goes with the camera, but each drop stays where it is in the world. */
const BOX = new THREE.Vector3(30, 13, 30);
const FALL = 9;

const move = new THREE.Vector3(), way = new THREE.Vector3(), nose = new THREE.Vector3();
/**
 * Falling rain, in one draw. Nothing is worked out per drop here: the vertex shader moves each one along, wraps it round the space
 * about the camera and draws it as long as it would be in a photograph, against the way it passes the camera. The baked shade
 * tells it where a roof keeps the rain off.
 */
export class Rain {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  /** Set by the frame-rate governor: 1 all of it. */
  share = 1;
  private fallen = new THREE.Vector3();

  constructor() {
    const g = new THREE.InstancedBufferGeometry(), most = DROPS.high, seeds = new Float32Array(most * 4);
    let s = 7;
    for (let i = 0; i < seeds.length; i++) seeds[i] = (s = (s * 16807) % 2147483647) / 2147483647;
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    g.setAttribute('seed', new THREE.InstancedBufferAttribute(seeds, 4));
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
      uniforms: { skyMap: sky.map, skyGrid: sky.grid, box: { value: BOX }, centre: { value: new THREE.Vector3() }, fallen: { value: this.fallen }, streak: { value: new THREE.Vector3() }, colour: { value: new THREE.Vector4() }, car: { value: new THREE.Matrix4() }, room: { value: new THREE.Vector4() }, pixel: { value: 0.002 } },
      vertexShader: `attribute vec4 seed; varying vec2 v; varying float a;
      uniform vec3 box, centre, fallen, streak; uniform vec4 room; uniform float pixel; uniform mat4 car;
      ${LOOK}
      void main() {
        vec3 from = centre - box * 0.5, at = from + fract(seed.xyz + (fallen - from) / box) * box;
        vec3 inside = (car * vec4(at, 1.0)).xyz, eye = at - cameraPosition;
        // None in the car, above all not between the driver and the windscreen, and none under a roof.
        bool in_ = abs(inside.x) < room.x && inside.y < room.y && inside.z > room.z && inside.z < room.w;
        float away = length(eye), edge = max(abs(at.x - centre.x) / box.x, abs(at.z - centre.z) / box.z) * 2.0;
        a = in_ ? 0.0 : smoothstep(0.5, 1.6, away) * (1.0 - smoothstep(0.7, 1.0, edge)) * (0.5 + 0.5 * seed.w) * rainedOn(at, vec3(0.0, 1.0, 0.0));
        if (a < 0.02) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
        // Never thinner than a pixel, but fainter instead, or it would glitter.
        float wide = 0.0022, shown = max(wide, away * pixel * 0.7);
        a *= min(1.0, wide * 1.6 / shown + 0.12);
        vec3 side = normalize(cross(streak, eye) + vec3(1e-5, 0.0, 0.0));
        v = position.xy;
        gl_Position = projectionMatrix * viewMatrix * vec4(at + streak * (position.y - 0.5) * (0.7 + 0.6 * seed.w) + side * position.x * shown, 1.0);
      }`,
      fragmentShader: `uniform vec4 colour; varying vec2 v; varying float a;
      void main() {
        gl_FragColor = vec4(colour.rgb, colour.a * a * (1.0 - v.x * v.x) * smoothstep(0.0, 0.3, v.y) * smoothstep(1.0, 0.7, v.y));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    }));
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2.5; // over spray, under name tags
    this.mesh.visible = false;
  }
  /** `pace` is how fast the camera moves, `car` the one driven here, which keeps the rain out, and `size` half its width, its height, tail and nose. */
  update(camera: THREE.PerspectiveCamera, pace: THREE.Vector3, { rain, wind, horizon }: Conditions, quality: Quality, calm: boolean, car: THREE.Matrix4, size: THREE.Vector4, dt: number) {
    const { mesh, fallen } = this, u = mesh.material.uniforms, count = Math.round(DROPS[quality] * this.share * rain * (calm ? CALM : 1));
    mesh.visible = count > 0;
    if (!count) return;
    mesh.geometry.instanceCount = count;
    move.set(0.8 * wind, -FALL, 0.6 * wind);
    fallen.addScaledVector(move, dt);
    // Only the place within the space matters, and small numbers keep their decimals.
    for (const k of ['x', 'y', 'z'] as const) fallen[k] %= BOX[k];
    way.copy(move).sub(pace);
    const speed = way.length();
    u.streak!.value.copy(way).multiplyScalar(Math.min(0.038, 1.3 / speed));
    // More of the space lies where the camera looks.
    u.centre!.value.copy(camera.position).addScaledVector(camera.getWorldDirection(nose).setY(0), BOX.z * 0.3);
    u.pixel!.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, innerHeight);
    // Drops show the sky behind and above, so they are a little lighter than the haze. The longer the streak, the thinner it is spread.
    const c = tone.set(horizon);
    u.colour!.value.set(c.r * 1.25, c.g * 1.25, c.b * 1.27, 0.66 - 0.24 * Math.min(1, speed / 80));
    u.car!.value.copy(car).invert();
    u.room!.value.copy(size);
  }
  dispose() { this.mesh.removeFromParent(); this.mesh.geometry.dispose(); this.mesh.material.dispose(); }
}
const tone = new THREE.Color();
