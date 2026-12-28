import { Reader } from './reader.ts';

/**
 * Parser for Assetto Corsa's KN5 model format (versions 4-6).
 *
 * A KN5 is textures, then materials, then one recursive node tree. The coordinate system is
 * right-handed, Y up, cars facing +Z. Matrices are stored row-major for row vectors, which is
 * byte-for-byte the layout three.js expects.
 */
export interface Kn5Texture { name: string; data: Uint8Array }
export interface Kn5Material {
  name: string;
  shader: string;
  /** 0 opaque, 1 alpha blend, 2 alpha to coverage */
  blend: number;
  alphaTested: boolean;
  props: Record<string, number>;
  /** sampler name -> texture name */
  samplers: Record<string, string>;
}
export interface Kn5Mesh {
  castShadows: boolean;
  visible: boolean;
  transparent: boolean;
  vertexCount: number;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
  material: number;
  lodIn: number;
  lodOut: number;
  renderable: boolean;
  skinned: boolean;
}
export interface Kn5Node {
  name: string;
  active: boolean;
  /** 16 floats; identity for mesh nodes */
  matrix: Float32Array | null;
  mesh: Kn5Mesh | null;
  children: Kn5Node[];
}
export interface Kn5 { version: number; textures: Map<string, Kn5Texture>; materials: Kn5Material[]; root: Kn5Node }

const MAGIC = 'sc6969';

export function parseKn5(buf: ArrayBuffer): Kn5 {
  const r = new Reader(buf);
  if (buf.byteLength < 10 || String.fromCharCode(...r.bytes(6)) !== MAGIC) {
    throw new Error('Not a KN5 model (or it is encrypted, which the browser cannot read)');
  }
  const version = r.i32();
  if (version < 1 || version > 6) throw new Error(`Unsupported KN5 version ${version}`);
  if (version > 5) r.i32();

  const textures = new Map<string, Kn5Texture>();
  for (let i = r.count(); i > 0; i--) {
    const active = r.i32();
    if (!active) continue;
    const name = r.str();
    textures.set(name.toLowerCase(), { name, data: r.bytes(r.count()) });
  }

  const materials: Kn5Material[] = [];
  for (let i = r.count(); i > 0; i--) {
    const m: Kn5Material = { name: r.str(), shader: r.str(), blend: r.u8(), alphaTested: r.u8() !== 0, props: {}, samplers: {} };
    if (version > 4) r.i32(); // depth mode
    for (let p = r.count(); p > 0; p--) {
      m.props[r.str()] = r.f32();
      r.pos += 36; // float2 + float3 + float4 variants, unused by the shaders we support
    }
    for (let s = r.count(); s > 0; s--) {
      const sampler = r.str();
      r.i32();
      m.samplers[sampler] = r.str();
    }
    materials.push(m);
  }
  return { version, textures, materials, root: readNode(r, 0) };
}

function readNode(r: Reader, depth: number): Kn5Node {
  if (depth > 200) throw new Error('KN5 node tree is too deep');
  const type = r.i32();
  const node: Kn5Node = { name: r.str(), active: false, matrix: null, mesh: null, children: [] };
  const childCount = r.count();
  node.active = r.u8() !== 0;
  if (type === 1) node.matrix = r.floats(16);
  else if (type === 2 || type === 3) node.mesh = readMesh(r, type === 3);
  else throw new Error(`Unknown KN5 node type ${type}`);
  for (let i = 0; i < childCount; i++) node.children.push(readNode(r, depth + 1));
  return node;
}

function readMesh(r: Reader, skinned: boolean): Kn5Mesh {
  const castShadows = r.u8() !== 0, visible = r.u8() !== 0, transparent = r.u8() !== 0;
  if (skinned) for (let b = r.count(); b > 0; b--) { r.str(); r.pos += 64; }
  const stride = skinned ? 76 : 44; // pos3 normal3 uv2 tangent3 [+ weights4 bones4]
  const n = r.count(stride);
  const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3), uvs = new Float32Array(n * 2);
  const { view } = r;
  for (let i = 0, p = r.pos; i < n; i++, p += stride) {
    for (let k = 0; k < 3; k++) {
      positions[i * 3 + k] = view.getFloat32(p + k * 4, true);
      normals[i * 3 + k] = view.getFloat32(p + 12 + k * 4, true);
    }
    uvs[i * 2] = view.getFloat32(p + 24, true);
    uvs[i * 2 + 1] = view.getFloat32(p + 28, true);
  }
  r.pos += n * stride;
  const indices = new Uint16Array(r.count(2));
  for (let i = 0; i < indices.length; i++) {
    const v = view.getUint16(r.pos + i * 2, true);
    if (v >= n) throw new RangeError('KN5 index out of range');
    indices[i] = v;
  }
  r.pos += indices.length * 2;
  const material = r.i32();
  r.i32(); // layer
  const lodIn = r.f32(), lodOut = r.f32();
  let renderable = true;
  if (!skinned) {
    r.pos += 16; // bounding sphere
    renderable = r.u8() !== 0;
  }
  return { castShadows, visible, transparent, vertexCount: n, positions, normals, uvs, indices, material, lodIn, lodOut, renderable, skinned };
}

export function walk(node: Kn5Node, fn: (n: Kn5Node) => void) {
  fn(node);
  for (const c of node.children) walk(c, fn);
}
