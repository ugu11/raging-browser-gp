import * as THREE from 'three';
import type { Kn5Mesh } from './kn5.ts';

const v = new THREE.Vector3(), n = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();

/**
 * Collects meshes that share a material and bakes them into one geometry. Mods routinely ship
 * thousands of small meshes; draw calls are what makes them slow in a browser.
 */
export class MeshBatch {
  private parts: { mesh: Kn5Mesh; matrix: THREE.Matrix4 }[] = [];
  private vertices = 0;
  private indexCount = 0;
  add(mesh: Kn5Mesh, matrix: THREE.Matrix4) {
    this.parts.push({ mesh, matrix });
    this.vertices += mesh.vertexCount;
    this.indexCount += mesh.indices.length;
  }
  build(): THREE.BufferGeometry {
    const pos = new Float32Array(this.vertices * 3), nor = new Int8Array(this.vertices * 4), uv = new Float32Array(this.vertices * 2);
    const index = this.vertices > 65535 ? new Uint32Array(this.indexCount) : new Uint16Array(this.indexCount);
    let vo = 0, io = 0;
    const nm = new THREE.Matrix3();
    for (const { mesh, matrix } of this.parts) {
      nm.getNormalMatrix(matrix);
      for (let i = 0; i < mesh.vertexCount; i++) {
        v.fromArray(mesh.positions, i * 3).applyMatrix4(matrix).toArray(pos, (vo + i) * 3);
        n.fromArray(mesh.normals, i * 3).applyMatrix3(nm).normalize();
        nor[(vo + i) * 4] = n.x * 127; nor[(vo + i) * 4 + 1] = n.y * 127; nor[(vo + i) * 4 + 2] = n.z * 127;
      }
      uv.set(mesh.uvs, vo * 2);
      const flip = windsBackwards(mesh, pos, nor, vo);
      for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
        index[io++] = mesh.indices[i]! + vo;
        index[io++] = mesh.indices[i + (flip ? 2 : 1)]! + vo;
        index[io++] = mesh.indices[i + (flip ? 1 : 2)]! + vo;
      }
      vo += mesh.vertexCount;
    }
    this.parts = [];
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 4, true));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(index, 1));
    g.computeBoundingSphere();
    return g;
  }
}

/** Mirrored nodes and exporter differences flip triangle order; vertex normals tell us which way is out. */
function windsBackwards(mesh: Kn5Mesh, pos: Float32Array, nor: Int8Array, vo: number) {
  let vote = 0;
  const step = Math.max(1, Math.floor(mesh.indices.length / 3 / 64)) * 3;
  for (let i = 0; i + 2 < mesh.indices.length; i += step) {
    const [i0, i1, i2] = [mesh.indices[i]! + vo, mesh.indices[i + 1]! + vo, mesh.indices[i + 2]! + vo];
    a.fromArray(pos, i0 * 3); b.fromArray(pos, i1 * 3).sub(a); c.fromArray(pos, i2 * 3).sub(a);
    b.cross(c);
    vote += Math.sign(b.x * (nor[i0 * 4]! + nor[i1 * 4]!) + b.y * (nor[i0 * 4 + 1]! + nor[i1 * 4 + 1]!) + b.z * (nor[i0 * 4 + 2]! + nor[i1 * 4 + 2]!));
  }
  return vote < 0;
}
