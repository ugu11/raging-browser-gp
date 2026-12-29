/**
 * Reads data.acd, the single file most cars pack their data folder into. Every byte takes up four, and has a byte of a
 * key added that comes from the name of the car's folder. Files an author has locked in some other way stay closed.
 */
const HEADER = -1111;

/** AC's key for a folder name. The sums overflow like the 32-bit ones they were written for. */
export function acdKey(folder: string): string {
  const s = [...folder.toLowerCase()].map((c) => c.charCodeAt(0)), n = s.length;
  const each = (start: number, from: number, to: number, by: number, f: (v: number, i: number) => number) => { let v = start; for (let i = from; i < to; i += by) v = f(v, i) | 0; return v & 255; };
  return [
    each(0, 0, n, 1, (v, i) => v + s[i]!),
    each(0, 0, n - 1, 2, (v, i) => Math.imul(v, s[i]!) - s[i + 1]!),
    each(0, 1, n - 3, 3, (v, i) => Math.trunc(Math.imul(v, s[i]!) / (s[i + 1]! + 27)) - 27 - s[i - 1]!),
    each(5763, 1, n, 1, (v, i) => v - s[i]!),
    each(66, 1, n - 4, 4, (v, i) => Math.imul(Math.imul(s[i]! + 15, v), s[i - 1]! + 15) + 22),
    each(101, 0, n - 2, 2, (v, i) => v - s[i]!),
    each(171, 0, n - 2, 2, (v, i) => v % s[i]!),
    each(171, 0, n - 1, 1, (v, i) => Math.trunc(v / s[i]!) + s[i + 1]!),
  ].join('-');
}

/** The files whose name `wanted` lets through, or null where none of the folder names opens them. */
export function readAcd(file: Uint8Array, folders: string[], wanted: (name: string) => boolean): Map<string, Uint8Array<ArrayBuffer>> | null {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength), names = new TextDecoder('windows-1252'), packed: [string, number, number][] = [];
  let at = file.length >= 8 && view.getInt32(0, true) === HEADER ? 8 : 0;
  while (at < file.length) {
    const length = at + 4 <= file.length ? view.getInt32(at, true) : -1, start = at + 4 + length;
    if (length < 1 || length > 260 || start + 4 > file.length) return null;
    const size = view.getInt32(start, true), name = names.decode(file.subarray(at + 4, start)).toLowerCase();
    if (size < 0 || start + 4 + size * 4 > file.length) return null;
    if (wanted(name)) packed.push([name, start + 4, size]);
    at = start + 4 + size * 4;
  }
  const open = ([, from, size]: [string, number, number], key: string) => { const out = new Uint8Array(size); for (let i = 0; i < size; i++) out[i] = file[from + i * 4]! - key.charCodeAt(i % key.length); return out; };
  const sample = packed.find(([name, , size]) => name === 'car.ini' && size > 0);
  // A folder that was renamed no longer fits its file, but the model or the sound bank may still have the old name.
  const key = sample && [...new Set(folders.map(acdKey))].find((k) => /^\s*\[HEADER\]|^\s*\[BASIC\]/im.test(names.decode(open(sample, k))));
  return key ? new Map(packed.map((p) => [p[0], open(p, key)])) : null;
}
