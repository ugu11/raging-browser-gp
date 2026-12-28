/**
 * Engine recordings from the sound bank of a car mod (`sfx/<car>.bank`, made with FMOD Studio).
 *
 * A bank is a RIFF file: chunks that describe events, and one FSB5 block with all samples. The engine event
 * lays its clips out along an "rpms" parameter. Each clip knows the rpm it was recorded at, the curves that
 * fade it in and out, and the group it plays through, whose volume follows the throttle.
 */
export type Curve = [x: number, y: number][];
export interface Layer {
  /** rpm the clip was recorded at, and the range it plays in */
  rpm: number; from: number; to: number;
  /** Fades along the rpm, 0..1, all multiplied together. */
  fades: Curve[];
  /** Volume in dB along the throttle, 0..1, added together. */
  load: Curve[];
  db: number;
  /** semitones */
  tune: number;
}
export interface BankSound { layers: (Layer & { clip: number })[]; clips: { name: string; rate: number; data: Float32Array<ArrayBuffer> }[] }

interface Chunk { at: number; size: number; parent: number }
const PCM16 = 2, RATES = [0, 8000, 11000, 11025, 16000, 22050, 24000, 32000, 44100, 48000];
/** Longest clip kept, in seconds, and how much all of them may take up as 16-bit samples. */
const LONGEST = 5, SPACE = 9 * 1024 * 1024;

/** `{22c92eb1-b462-4307-a41c-39a5630146f9}` as the bytes in the file spell it. */
const guidBytes = (g: string) => { const h = g.replace(/-/g, '').toLowerCase(), le = (a: number, n: number) => (h.slice(a, a + n).match(/../g) ?? []).reverse().join(''); return le(0, 8) + le(8, 4) + le(12, 4) + h.slice(16); };

/** Throws if the bank is damaged or packed in a way we cannot read. `guids` is the text of GUIDs.txt, which names the events. */
export function readBank(file: Uint8Array, guids: string, car: string): BankSound {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength), chunks = new Map<string, Chunk[]>();
  const text = (o: number, n: number) => String.fromCharCode(...file.subarray(o, o + n));
  const id = (o: number) => { let s = ''; for (let i = o; i < o + 16; i++) s += (file[i] ?? 0).toString(16).padStart(2, '0'); return s; };
  if (text(0, 4) !== 'RIFF' || text(8, 4) !== 'FEV ') throw new Error('not a sound bank');
  const scan = (o: number, end: number, parent: number, depth: number) => {
    while (o + 8 <= end) {
      const name = text(o, 4), size = v.getUint32(o + 4, true), stop = Math.min(end, o + 8 + size);
      if (name === 'LIST' && depth < 12) scan(o + 12, stop, o, depth + 1);
      else { const l = chunks.get(name); if (l) l.push({ at: o + 8, size, parent }); else chunks.set(name, [{ at: o + 8, size, parent }]); }
      o += 8 + size + (size & 1);
    }
  };
  scan(12, file.length, 0, 0);
  const all = (name: string) => chunks.get(name) ?? [];

  // Curves, and what drives what.
  const curves = new Map(all('CURV').map(({ at, size }) => {
    const step = v.getUint16(at + 34, true), n = step >= 8 ? Math.min(v.getUint16(at + 32, true) >> 1, Math.floor((size - 36) / step)) : 0;
    return [id(at), Array.from({ length: n }, (_, i): [number, number] => [v.getFloat32(at + 36 + i * step, true), v.getFloat32(at + 40 + i * step, true)])];
  }));
  const params = new Map(all('PRMB').map(({ at }) => [id(at), text(at + 23, Math.min(40, v.getUint16(at + 21, true))).toLowerCase()]));
  const controls = Map.groupBy(all('CTRL').map(({ at }) => ({ target: id(at + 16), param: params.get(id(at + 32)), curve: curves.get(id(at + 48)) ?? [] })), (c) => c.target);
  const parents = new Map(all('GBSB').map(({ at }) => [id(at), id(at + 18)]));
  const wavs = new Map(all('WAV ').map(({ at, size }) => [id(at), v.getUint32(at + 22, true)]));
  const inst = new Map(all('INST').map((c) => [c.parent, c]));
  const clips = new Map(all('WAIB').map(({ at, size, parent }) => [id(at), { wav: wavs.get(id(at + size - 16)), inst: inst.get(parent) }]));

  /** What lies along the rpm of one event. */
  const layersOf = (param: Chunk) => {
    const out: (Layer & { clip: number })[] = [], n = v.getUint16(param.at + 48, true) >> 1, step = v.getUint16(param.at + 50, true), own = id(param.at);
    for (let i = 0; i < n; i++) {
      const o = param.at + 52 + i * step, key = id(o), clip = clips.get(key), c = clip?.inst;
      if (clip?.wav === undefined || !c || v.getInt32(c.at + 24, true) !== -1) continue; // only clips that loop
      // The rpm a clip was recorded at follows the parameter that bends its pitch.
      let rpm = 0, group = '';
      for (let k = c.at + 28; k + 20 <= c.at + c.size; k++) {
        const g = id(k);
        if (g === own) rpm = v.getFloat32(k + 16, true);
        else if (parents.has(g)) group = g;
      }
      if (!(rpm > 200 && rpm < 30_000)) continue;
      const from = v.getFloat32(o + 16, true), load: Curve[] = [];
      for (let g: string | undefined = group, hops = 0; g && hops < 8; g = parents.get(g), hops++) for (const k of controls.get(g) ?? []) if (k.param === 'throttle' && k.curve.length) load.push(k.curve);
      out.push({ clip: clip.wav, rpm, from, to: from + v.getFloat32(o + 20, true), load, fades: (controls.get(key) ?? []).filter((k) => /^rpms?$/.test(k.param ?? '') && k.curve.length).map((k) => k.curve), db: Math.min(12, Math.max(-60, v.getFloat32(c.at + 16, true) || 0)), tune: Math.min(24, Math.max(-24, v.getFloat32(c.at + 20, true) || 0)) });
    }
    return out;
  };
  const events = new Map<string, (Layer & { clip: number })[]>();
  for (const p of all('PMLB')) if (/^rpms?$/.test(params.get(id(p.at)) ?? '')) { const l = layersOf(p); if (l.length) events.set(id(p.at + 32), l); }
  const names = [...guids.matchAll(/\{([0-9a-f-]{36})\}\s+event:(\S*\/engine_(?:ext|int))\s*$/gim)].map((m) => ({ key: guidBytes(m[1]!), path: m[2]!.toLowerCase() }));
  // From outside, of this car, if the bank says so; otherwise the richest one.
  const rank = (n: { path: string }) => +n.path.endsWith('_ext') * 2 + +n.path.includes(`/${car.toLowerCase()}/`);
  const named = names.filter((n) => events.has(n.key)).sort((a, b) => rank(b) - rank(a))[0];
  const layers = named ? events.get(named.key)! : [...events.values()].sort((a, b) => b.length - a.length)[0];
  if (!layers) throw new Error('no engine recordings in it');

  const snd = all('SND ')[0];
  let f = snd?.at ?? 0;
  while (snd && f < snd.at + 64 && file[f] === 0) f++;
  if (!snd || text(f, 4) !== 'FSB5') throw new Error('its samples are encrypted');
  if (v.getUint32(f + 24, true) !== PCM16) throw new Error('its samples are compressed in a way the game cannot read');
  const count = v.getUint32(f + 8, true), head = v.getUint32(f + 4, true) === 0 ? 64 : 60, table = v.getUint32(f + 12, true), nameSize = v.getUint32(f + 16, true), base = f + head + table + nameSize;
  const samples: { start: number; length: number; rate: number; channels: number }[] = [];
  for (let i = 0, o = f + head; i < count; i++) {
    const lo = v.getUint32(o, true), hi = v.getUint32(o + 4, true);
    let rate = RATES[(lo >>> 1) & 15] ?? 0, channels = ((lo >>> 5) & 1) + 1, more = lo & 1;
    o += 8;
    while (more) {
      const w = v.getUint32(o, true), size = (w >>> 1) & 0xffffff, type = w >>> 25;
      if (type === 1) channels = file[o + 4]!;
      if (type === 2) rate = v.getUint32(o + 4, true);
      more = w & 1;
      o += 4 + size;
    }
    samples.push({ start: base + ((lo >>> 6) | ((hi & 3) << 26)) * 16, length: hi >>> 2, rate, channels });
  }
  const used = [...new Set(layers.map((l) => l.clip))], seconds = Math.min(LONGEST, SPACE / 2 / 48_000 / used.length);
  const kept = used.map((k, i) => {
    const s = samples[k];
    if (!s || !(s.rate >= 8000 && s.rate <= 96_000) || !(s.channels >= 1 && s.channels <= 8)) return null;
    const n = Math.min(s.length, Math.floor((file.length - s.start) / 2 / s.channels), Math.round((seconds + 0.2) * s.rate));
    if (n < s.rate / 20) return null;
    const mono = new Float32Array(n);
    for (let j = 0, o = s.start; j < n; j++) for (let c = 0; c < s.channels; c++, o += 2) mono[j]! += v.getInt16(o, true) / 32768 / s.channels;
    const at = v.getUint32(f + head + table + k * 4, true), name = nameSize ? /^[^\0{]*/.exec(text(f + head + table + at, 60))![0].trim() : String(i);
    // A clip that fits is a loop already, made so by whoever recorded it.
    return { k, name, rate: s.rate, data: n === s.length ? mono : shorten(mono, Math.round(seconds * s.rate), s.rate) };
  }).filter((c) => c !== null);
  const at = new Map(kept.map((c, i) => [c.k, i])), playable = layers.filter((l) => at.has(l.clip)).map((l) => ({ ...l, clip: at.get(l.clip)! }));
  if (!playable.length) throw new Error('no engine recordings in it');
  return { layers: playable, clips: kept.map(({ name, rate, data }) => ({ name, rate, data })) };
}

/** A shorter loop from the start of a long one, cut where the engine is at the same point of its cycle as at the start. */
export function shorten(x: Float32Array, length: number, rate: number): Float32Array<ArrayBuffer> {
  const window = Math.min(2048, Math.floor(rate * 0.04)), first = Math.max(window, Math.min(length, x.length - window) - Math.floor(rate * 0.12)), last = Math.min(length, x.length - window);
  let best = -Infinity, cut = last;
  for (let e = first; e <= last; e++) {
    let dot = 0, power = 1e-9;
    for (let i = 0; i < window; i += 4) { dot += x[i]! * x[e + i]!; power += x[e + i]! ** 2; }
    if (dot / Math.sqrt(power) > best) { best = dot / Math.sqrt(power); cut = e; }
  }
  const out = x.slice(0, cut) as Float32Array<ArrayBuffer>;
  for (let i = 0; i < window; i++) { const t = (i + 0.5) / window; out[i] = x[i]! * t + x[cut + i]! * (1 - t); }
  return out;
}

export function wavOf(x: Float32Array, rate: number): Uint8Array<ArrayBuffer> {
  const v = new DataView(new ArrayBuffer(44 + x.length * 2)), put = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  put(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); put(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, 'data'); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, x[i]!)) * 32767), true);
  return new Uint8Array(v.buffer);
}

/** Layers as read back from a pack, which another player may have made: anything odd is left out. */
export function checkLayers(json: ArrayBuffer, clips: number): BankSound['layers'] {
  const n = (v: unknown, lo: number, hi: number) => typeof v === 'number' && v >= lo && v <= hi;
  const curves = (v: unknown, lo: number, hi: number) => Array.isArray(v) && v.length <= 16 && v.every((c) => Array.isArray(c) && c.length > 0 && c.length <= 64 && c.every((p) => Array.isArray(p) && n(p[0], -1e6, 1e6) && n(p[1], lo, hi)));
  try {
    const all: unknown = JSON.parse(new TextDecoder().decode(json));
    return Array.isArray(all) ? all.slice(0, 96).filter((l) => l && Number.isInteger(l.clip) && n(l.clip, 0, clips - 1) && n(l.rpm, 200, 30_000) && n(l.from, -1e6, 1e6) && n(l.to, -1e6, 1e6) && n(l.db, -60, 12) && n(l.tune, -24, 24) && curves(l.fades, -1e3, 1e3) && curves(l.load, -1e3, 1e3)) : [];
  } catch { return []; }
}

const along = (c: Curve, x: number) => {
  if (x <= c[0]![0]) return c[0]![1];
  for (let i = 1; i < c.length; i++) if (x <= c[i]![0]) { const [a, p] = c[i - 1]!, [b, q] = c[i]!; return p + ((q - p) * (x - a)) / (b - a || 1); }
  return c.at(-1)![1];
};
/** How loud a layer plays at some rpm and throttle, as a factor. Layers that cross add up to an even loudness. */
export function layerGain(l: Layer, rpm: number, throttle: number): number {
  if (rpm < l.from || rpm > l.to) return 0;
  let g = 1, db = l.db;
  for (const f of l.fades) g *= Math.sin((Math.min(1, Math.max(0, along(f, rpm))) * Math.PI) / 2);
  for (const c of l.load) db += Math.min(12, along(c, throttle));
  return db < -40 ? 0 : g * 10 ** (db / 20);
}
