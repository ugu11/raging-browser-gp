import type { Kn5Material } from './kn5.ts';

/** Minimal KN5 (v5) writer. The built-in track and car go through it, so they use the same loader as real mods. */
export interface MeshInput {
  name: string;
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
  material: number;
  renderable?: boolean;
  castShadows?: boolean;
}
export interface NodeInput { name: string; matrix?: ArrayLike<number>; children?: (NodeInput | MeshInput)[] }

class Writer {
  buf = new Uint8Array(1 << 16);
  view = new DataView(this.buf.buffer);
  pos = 0;
  private need(n: number) {
    if (this.pos + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
    next.set(this.buf);
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v: number) { this.need(1); this.buf[this.pos++] = v; }
  u16(v: number) { this.need(2); this.view.setUint16(this.pos, v, true); this.pos += 2; }
  i32(v: number) { this.need(4); this.view.setInt32(this.pos, v, true); this.pos += 4; }
  f32(v: number) { this.need(4); this.view.setFloat32(this.pos, v, true); this.pos += 4; }
  bytes(b: Uint8Array) { this.need(b.length); this.buf.set(b, this.pos); this.pos += b.length; }
  str(s: string) { const b = new TextEncoder().encode(s); this.i32(b.length); this.bytes(b); }
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function writeKn5(textures: { name: string; data: Uint8Array }[], materials: Kn5Material[], root: NodeInput): Uint8Array<ArrayBuffer> {
  const w = new Writer();
  w.bytes(new TextEncoder().encode('sc6969'));
  w.i32(5);
  w.i32(textures.length);
  for (const t of textures) { w.i32(1); w.str(t.name); w.i32(t.data.length); w.bytes(t.data); }
  w.i32(materials.length);
  for (const m of materials) {
    w.str(m.name); w.str(m.shader); w.u8(m.blend); w.u8(m.alphaTested ? 1 : 0); w.i32(0);
    const props = Object.entries(m.props), samplers = Object.entries(m.samplers);
    w.i32(props.length);
    for (const [k, v] of props) { w.str(k); w.f32(v); for (let i = 0; i < 9; i++) w.f32(0); }
    w.i32(samplers.length);
    samplers.forEach(([k, v], i) => { w.str(k); w.i32(i); w.str(v); });
  }
  writeNode(w, root);
  return w.buf.slice(0, w.pos);
}

function writeNode(w: Writer, n: NodeInput | MeshInput) {
  if ('positions' in n) return writeMesh(w, n);
  w.i32(1); w.str(n.name); w.i32(n.children?.length ?? 0); w.u8(1);
  for (let i = 0; i < 16; i++) w.f32((n.matrix ?? IDENTITY)[i]!);
  for (const c of n.children ?? []) writeNode(w, c);
}

function writeMesh(w: Writer, m: MeshInput) {
  const n = m.positions.length / 3;
  if (n > 65535) throw new Error(`Mesh ${m.name} has too many vertices`);
  w.i32(2); w.str(m.name); w.i32(0); w.u8(1);
  w.u8(m.castShadows === false ? 0 : 1); w.u8(1); w.u8(0);
  w.i32(n);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) w.f32(m.positions[i * 3 + k]!);
    for (let k = 0; k < 3; k++) w.f32(m.normals[i * 3 + k]!);
    w.f32(m.uvs[i * 2]!); w.f32(m.uvs[i * 2 + 1]!);
    w.f32(1); w.f32(0); w.f32(0);
  }
  w.i32(m.indices.length);
  for (const i of m.indices) w.u16(i);
  w.i32(m.material); w.i32(0); w.f32(0); w.f32(0);
  for (let i = 0; i < 4; i++) w.f32(0);
  w.u8(m.renderable === false ? 0 : 1);
}
