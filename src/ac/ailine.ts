import { Reader } from './reader.ts';

/** The racing line AC's AI follows. We use it for lap progress, respawns and the minimap. */
export interface AiLine { x: Float32Array; y: Float32Array; z: Float32Array; left: Float32Array; right: Float32Array; /** left and right come from the file, not from a guess */ edges?: boolean }

export function parseAiLine(buf: ArrayBuffer): AiLine {
  const r = new Reader(buf);
  const version = r.i32();
  if (version !== 7) throw new Error(`Unsupported AI line version ${version}`);
  const n = r.i32();
  r.pos += 8; // lap time, sample count
  if (n < 4 || n * 20 > buf.byteLength) throw new Error('AI line is empty');
  const line: AiLine = { x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n), left: new Float32Array(n).fill(6), right: new Float32Array(n).fill(6) };
  for (let i = 0; i < n; i++) {
    line.x[i] = r.f32(); line.y[i] = r.f32(); line.z[i] = r.f32();
    r.pos += 8; // distance, id
  }
  // Optional per-point details: 18 floats, of which 5 and 6 are the distances to each track edge.
  if (r.pos + 4 <= buf.byteLength) {
    const extra = r.i32();
    if (extra === n && r.pos + n * 72 <= buf.byteLength) {
      let given = 0;
      for (let i = 0; i < n; i++) {
        const l = r.view.getFloat32(r.pos + i * 72 + 20, true), t = r.view.getFloat32(r.pos + i * 72 + 24, true);
        if (l > 0.5 && l < 60) line.left[i] = l;
        if (t > 0.5 && t < 60) line.right[i] = t;
        if (l > 0.5 && t > 0.5) given++;
      }
      line.edges = given > n * 0.95;
    }
  }
  return line;
}

export function writeAiLine(p: { x: number; y: number; z: number }[], half: number): Uint8Array<ArrayBuffer> {
  const n = p.length, v = new DataView(new ArrayBuffer(20 + n * 92));
  v.setInt32(0, 7, true); v.setInt32(4, n, true); v.setInt32(12, n, true);
  let d = 0;
  p.forEach((q, i) => {
    if (i) d += Math.hypot(q.x - p[i - 1]!.x, q.y - p[i - 1]!.y, q.z - p[i - 1]!.z);
    [q.x, q.y, q.z, d].forEach((f, k) => v.setFloat32(16 + i * 20 + k * 4, f, true));
    v.setInt32(32 + i * 20, i, true);
    v.setFloat32(20 + n * 20 + i * 72 + 20, half, true);
    v.setFloat32(20 + n * 20 + i * 72 + 24, half, true);
  });
  v.setInt32(16 + n * 20, n, true);
  return new Uint8Array(v.buffer);
}
