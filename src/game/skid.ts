import * as THREE from 'three';

/** Tyre marks in one fixed-size buffer; the oldest are overwritten. */
export class SkidMarks {
  readonly mesh: THREE.Mesh;
  private static readonly MAX = 1500;
  private pos = new THREE.BufferAttribute(new Float32Array(SkidMarks.MAX * 12), 3);
  private next = 0;
  private last = new Map<number, { l: THREE.Vector3; r: THREE.Vector3; mid: THREE.Vector3 }>();
  constructor() {
    const g = new THREE.BufferGeometry(), idx = new Uint16Array(SkidMarks.MAX * 6);
    for (let i = 0; i < SkidMarks.MAX; i++) idx.set([0, 1, 2, 2, 1, 3].map((k) => i * 4 + k), i * 6);
    this.pos.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    this.mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x0c0c0d, transparent: true, opacity: 0.42, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }));
    this.mesh.frustumCulled = false;
  }
  mark(wheel: number, on: boolean, at: THREE.Vector3, across: THREE.Vector3) {
    if (!on) { this.last.delete(wheel); return; }
    const p = this.last.get(wheel);
    if (p && p.mid.distanceToSquared(at) < 0.16) return;
    const now = { l: at.clone().addScaledVector(across, 0.11), r: at.clone().addScaledVector(across, -0.11), mid: at.clone() };
    if (p && p.mid.distanceToSquared(at) < 16) {
      const o = this.next * 4;
      [p.l, p.r, now.l, now.r].forEach((v, k) => this.pos.setXYZ(o + k, v.x, v.y + 0.02, v.z));
      this.pos.addUpdateRange(o * 3, 12);
      this.pos.needsUpdate = true;
      this.next = (this.next + 1) % SkidMarks.MAX;
    }
    this.last.set(wheel, now);
  }
  dispose() { this.mesh.removeFromParent(); this.mesh.geometry.dispose(); (this.mesh.material as THREE.Material).dispose(); }
}
