/**
 * Where a car was throughout a lap, for ghosts and for comparing laps while driving. Travels as base64: a header (version,
 * samples, seconds between them, lap time) and per sample the position, the rotation and how much of the lap was done.
 */
export const LAP_HEAD = 12, LAP_SAMPLE = 20, MAX_SAMPLES = 6000;
/** Characters the longest lap takes, with room for the rest of a request. */
export const LAP_TEXT = Math.ceil((LAP_HEAD + LAP_SAMPLE * MAX_SAMPLES) / 3) * 4;
const VERSION = 1;
export interface Sample { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number; /** Share of the lap that was done, 0 to 1. */ part: number }

/** Whether this is a whole lap of that many seconds. Says nothing about where it went. */
export function isLap(b: Uint8Array, seconds: number) {
  if (b.length < LAP_HEAD + 2 * LAP_SAMPLE) return false;
  const v = new DataView(b.buffer, b.byteOffset, b.length), n = v.getUint16(2, true), step = v.getFloat32(4, true), time = v.getFloat32(8, true);
  return v.getUint16(0, true) === VERSION && n <= MAX_SAMPLES && b.length === LAP_HEAD + n * LAP_SAMPLE && step >= 0.05 && Math.abs(time - seconds) < 0.01 && Math.abs((n - 1) * step - time) <= step * 1.01;
}
export function encodeLap(samples: readonly Sample[], step: number, time: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(LAP_HEAD + samples.length * LAP_SAMPLE), v = new DataView(out.buffer);
  v.setUint16(0, VERSION, true); v.setUint16(2, samples.length, true); v.setFloat32(4, step, true); v.setFloat32(8, time, true);
  samples.forEach((s, i) => {
    const o = LAP_HEAD + i * LAP_SAMPLE, k = (s.qw < 0 ? -1 : 1) * 32767;
    v.setFloat32(o, s.x, true); v.setFloat32(o + 4, s.y, true); v.setFloat32(o + 8, s.z, true);
    v.setInt16(o + 12, s.qx * k, true); v.setInt16(o + 14, s.qy * k, true); v.setInt16(o + 16, s.qz * k, true);
    v.setUint16(o + 18, Math.round(Math.min(1, Math.max(0, s.part)) * 65535), true);
  });
  return out;
}
/** Null when it is not a lap, or holds numbers no car could have. */
export function decodeLap(b: Uint8Array): { samples: Sample[]; step: number; time: number } | null {
  if (b.length < LAP_HEAD) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.length), time = v.getFloat32(8, true), samples: Sample[] = [];
  if (!isLap(b, time)) return null;
  for (let o = LAP_HEAD; o < b.length; o += LAP_SAMPLE) {
    const [x, y, z] = [0, 4, 8].map((k) => v.getFloat32(o + k, true)) as [number, number, number], [qx, qy, qz] = [12, 14, 16].map((k) => v.getInt16(o + k, true) / 32767) as [number, number, number];
    if (![x, y, z].every((n) => Math.abs(n) < 1e6)) return null;
    samples.push({ x, y, z, qx, qy, qz, qw: Math.sqrt(Math.max(0, 1 - qx * qx - qy * qy - qz * qz)), part: v.getUint16(o + 18, true) / 65535 });
  }
  return { samples, step: v.getFloat32(4, true), time };
}
