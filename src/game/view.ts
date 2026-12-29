import * as THREE from 'three';
import type { CarInstance, CarModel } from '../ac/car.ts';
import { characterOf, handlingOf, type Character } from '../ac/class.ts';

/** Degrees of lean at a given acceleration in m/s², levelling off towards the most a car does. Returns radians. */
const lean = ([perG, most]: Character['roll'], a: number) => THREE.MathUtils.DEG2RAD * most * Math.tanh((perG * a) / 9.81 / most);

/** Places a car model and animates wheels, steering and body lean. */
export class CarView {
  /** Soft contact shadow, used when real shadows are off. */
  static blobs = false;
  readonly instance: CarInstance;
  readonly model: CarModel;
  readonly root: THREE.Group;
  private readonly roll: Character['roll'];
  private readonly dive: Character['dive'];
  private spin = 0;
  private tag: THREE.Sprite | null = null;
  constructor(model: CarModel, label?: string) {
    this.model = model;
    const { roll, dive } = characterOf(model.specs), { lean: [side, along] } = handlingOf(model.specs, model.shape.wheelbase);
    this.roll = [roll[0] * side, roll[1] * side]; this.dive = [dive[0] * along, dive[1] * along];
    this.instance = model.instance();
    this.root = this.instance.root;
    if (CarView.blobs) this.root.add(blob(model));
    if (label) {
      this.tag = nameTag(label);
      this.tag.position.y = model.shape.height + 0.7;
      this.root.add(this.tag);
    }
  }
  update(position: THREE.Vector3, rotation: THREE.Quaternion, steer: number, forward: number, accel: { long: number; lat: number } | null, gaps: number[] | null, dt: number) {
    const { root, body, wheels } = this.instance, { shape } = this.model;
    root.position.copy(position);
    root.quaternion.copy(rotation);
    this.spin = (this.spin + forward * dt) % 1000;
    wheels.forEach((w, i) => {
      const r = shape.radius[i < 2 ? 0 : 1];
      w.rotation.y = i < 2 ? steer : 0;
      w.children[0]!.rotation.x = this.spin / r;
      w.position.y = r - (gaps ? THREE.MathUtils.clamp(gaps[i]!, -0.06, 0.08) : 0);
    });
    if (accel) body.rotation.set(-lean(this.dive, accel.long), 0, lean(this.roll, accel.lat));
  }
  fadeTag(distance: number) { if (this.tag) this.tag.visible = distance > 6 && distance < 160; }
  dispose() { this.root.removeFromParent(); this.tag?.material.map?.dispose(); this.tag?.material.dispose(); }
}

function nameTag(label: string) {
  const c = document.createElement('canvas'), g = c.getContext('2d')!, font = '600 44px "Saira Condensed", sans-serif';
  g.font = font;
  c.width = Math.ceil(g.measureText(label).width) + 36;
  c.height = 60;
  g.fillStyle = 'rgba(20,24,27,.72)';
  g.fillRect(0, 0, c.width, c.height);
  g.font = font; g.fillStyle = '#fff'; g.textBaseline = 'middle';
  g.fillText(label, 18, 32);
  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map, sizeAttenuation: false, depthTest: true, fog: false, toneMapped: false }));
  s.renderOrder = 3; // readable through dust
  s.scale.set((c.width / c.height) * 0.032, 0.032, 1);
  return s;
}

const blobMaterial = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  vertexShader: 'varying vec2 p; void main() { p = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: 'varying vec2 p; void main() { vec2 e = smoothstep(vec2(1.0), vec2(0.45), abs(p)); gl_FragColor = vec4(0.0, 0.0, 0.0, e.x * e.y * 0.6); }',
});
const blobGeometry = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
function blob({ shape }: CarModel) {
  const m = new THREE.Mesh(blobGeometry, blobMaterial);
  m.scale.set(shape.halfWidth * 2.7, 1, (shape.front - shape.rear) * 1.2);
  m.position.set(0, 0.03, (shape.front + shape.rear) / 2);
  return m;
}
