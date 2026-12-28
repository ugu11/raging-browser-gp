/** Writes a small FMOD Studio bank the way car mods have it, so that the tests need nobody's recordings. */
export interface Clip { rpm: number; from: number; to: number; fades: [number, number][][]; db?: number; loaded: boolean }
export const EVENT = '22c92eb1-b462-4307-a41c-39a5630146f9', GUIDS = `{${EVENT}} event:/cars/mod/engine_ext\n`;
const RATE = 24000;

/** Every clip is a pure tone at a tenth of its rpm; clips under load play an octave higher, to tell them apart. */
export function makeBank(clips: Clip[], opts: { seconds?: number; mode?: number; old?: boolean } = {}): Uint8Array<ArrayBuffer> {
  const id = (kind: number, i: number) => Uint8Array.from({ length: 16 }, (_, k) => (k ? kind * 16 + i + k : 7));
  const u16 = (...n: number[]) => new Uint8Array(Uint16Array.from(n).buffer), u32 = (...n: number[]) => new Uint8Array(Uint32Array.from(n).buffer), f32 = (...n: number[]) => new Uint8Array(Float32Array.from(n).buffer);
  const join = (...p: Uint8Array[]) => { const out = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of p) { out.set(x, o); o += x.length; } return out; };
  const enc = (s: string) => new TextEncoder().encode(s), chunk = (name: string, ...p: Uint8Array[]) => { const d = join(...p); return join(enc(name), u32(d.length), d, new Uint8Array(d.length & 1)); };
  const list = (...p: Uint8Array[]) => chunk('LIST', enc('PART'), ...p), pad = (n: number) => new Uint8Array(n);
  const event = join(Uint8Array.from([0xb1, 0x2e, 0xc9, 0x22, 0x62, 0xb4, 0x07, 0x43, 0xa4, 0x1c, 0x39, 0xa5, 0x63, 0x01, 0x46, 0xf9]));
  const rpms = id(1, 0), throttle = id(1, 1), group = [id(2, 0), id(2, 1)], param = (g: Uint8Array, name: string) => chunk('PRMB', g, pad(5), u16(name.length), enc(name), pad(12));
  const curves: Uint8Array[] = [];
  const control = (target: Uint8Array, by: Uint8Array, points: [number, number][]) => {
    const g = id(3, curves.length);
    curves.push(chunk('CURV', g, pad(16), u16(points.length * 2 + 1, 12), ...points.map(([x, y]) => f32(x, y, 0))), chunk('CTRL', id(4, curves.length), target, by, g, u32(4)));
  };
  const parts = clips.map((c, i) => {
    const g = id(5, i);
    for (const f of c.fades) control(g, rpms, f);
    return list(chunk('WAIB', g, ...(opts.old ? [id(6, i), pad(4)].reverse() : [id(6, i)])), chunk('INST', pad(16), f32(c.db ?? 0, 0), u32(0xffffffff, 1), pad(17), rpms, f32(c.rpm), pad(5), group[+c.loaded]!, pad(9)));
  });
  control(group[0]!, throttle, [[0.1, 0], [0.9, -42]]); control(group[1]!, throttle, [[0.1, -42], [0.9, 0]]);
  const n = Math.round((opts.seconds ?? 1) * RATE) & ~7, data = join(...clips.map((c) => new Uint8Array(Int16Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * (c.rpm / 10) * (c.loaded ? 2 : 1) * i) / RATE) * 12000).buffer)));
  const heads = join(...clips.map((_, i) => { const at = (i * n * 2) / 16; return u32(((6 << 1) | (at << 6)) >>> 0, n << 2); }));
  const names = clips.map((_, i) => enc(`clip${i}\0`)), table: number[] = [];
  names.reduce((o, x) => { table.push(o); return o + x.length; }, clips.length * 4);
  const raw = join(u32(...table), ...names), named = join(raw, pad((8 - raw.length % 8) % 8));
  const fsb = join(enc('FSB5'), u32(1, clips.length, heads.length, named.length, data.length, opts.mode ?? 2), pad(32), heads, named, data);
  return join(enc('RIFF'), u32(0), enc('FEV '), list(param(rpms, 'rpms'), param(throttle, 'throttle'), ...parts,
    chunk('PMLB', rpms, rpms, event, u16(clips.length * 2 + 1, 24), ...clips.map((c, i) => join(id(5, i), f32(c.from, c.to - c.from)))),
    ...group.map((g) => chunk('GBSB', g, u16(24), id(7, 0), pad(8))), ...curves,
    ...clips.map((_, i) => chunk('WAV ', id(6, i), pad(6), u32(i), pad(4)))), chunk('SND ', pad(16), fsb)) as Uint8Array<ArrayBuffer>;
}

/** Two clips under load and two without, crossing over between 3000 and 4000 rpm. */
export const CLIPS: Clip[] = [false, true].flatMap((loaded) => [
  { rpm: 2500, from: 0, to: 4000, fades: [[[3000, 1], [4000, 0]]], loaded },
  { rpm: 5000, from: 3000, to: 20000, fades: [[[3000, 0], [4000, 1]]], loaded },
] satisfies Clip[]);
