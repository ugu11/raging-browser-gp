import { checkLayers, layerGain, readBank } from '../src/ac/bank.ts';
import { CLIPS, GUIDS, makeBank } from './make-bank.ts';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { openArchive } from '../src/ac/archive.ts';
import { engineCode, engineName, engineOf, ENGINES, readEngine, type Engine } from '../src/ac/engine.ts';
import { importMods } from '../src/ac/import.ts';
import { buildBuiltinCar } from '../src/builtin.ts';
import { placeSound, softClip } from '../src/game/audio.ts';
import { blend, CYCLES, designOf, dice, engineMix, engineWave, firing, firingHz, seamless, soundRpm } from '../src/game/sound/engine.ts';
import { gravelLoop, howlLoop, kerbLoop, scrapeLoop, squealLoop, tyreMix, type TyreState } from '../src/game/sound/tyres.ts';
import { CARS, launch, spawn, until } from './bench.ts';

const car = { mass: 1300, power: 300e3, maxRpm: 8000, topSpeed: 80 };
const engine = (code: string, id = 'x'): Engine => engineOf(id, id, { ...car, engine: { ...ENGINES[code]!, aspiration: 'na' } });

describe('engine of a mod', () => {
  const of = (name: string, description = '', tags: string[] = [], more = {}) => { const e = readEngine(name.toLowerCase(), { name, description, tags, ...more }); return `${engineCode(e) ?? '-'} ${e?.aspiration ?? '-'}`; };
  it('reads what authors write', () => {
    expect(of('A', 'A 4.0 litre V8 engine')).toBe('V8 -');
    expect(of('A', 'naturally aspirated flat-six')).toBe('F6 na');
    expect(of('A', '2.0 four-cylinder boxer, turbocharged')).toBe('F4 turbo');
    expect(of('A', '4 cylinder turbo. The boxer sound is unique.')).toBe('F4 turbo');
    expect(of('A', '', ['inline-5', 'twin turbo'])).toBe('I5 turbo');
    expect(of('A', 'the L6 revs to 8000')).toBe('I6 -');
    expect(of('A', '', ['I4'])).toBe('I4 -');
    expect(of('A', 'V-10 power')).toBe('V10 -');
    expect(of('A', '13B-REW rotary, twin-turbo')).toBe('R2 turbo');
    expect(of('A', '', ['electric'])).toBe('EV na');
    expect(of('A', 'supercharged V8')).toBe('V8 supercharged');
    expect(of('A', 'flat-plane V8')).toBe('V8F -');
  });
  it('is not fooled by names, versions and other cars', () => {
    expect(of('Falcon', '', [], { class: 'V8 Supercars' })).toBe('- -');
    expect(of('Touring', 'Shares the bill with V8 Supercars. 2.0 I4 engine, 4 valves per cylinder')).toBe('I4 -');
    expect(of('Audi R8 V10 plus')).toBe('V10 -');
    expect(of('BMW i8', 'hybrid with an electric motor')).toBe('I3 turbo');
    expect(of('Ferrari F40')).toBe('V8F turbo');
    expect(of('Some GT4 mod v8.1 V2', 'V6-speed gearbox, electric power steering')).toBe('- -');
    expect(of('Golf 2.0 TFSI')).toBe('I4 turbo');
    expect(of('A', 'Unlike the V8 of its rival, this flat six revs')).toBe('F6 -');
    expect(of('A', 'The rotary has been replaced by a V8')).toBe('V8 -');
    expect(of('A', 'a hybrid: V6 turbo and electric motors')).toBe('V6 turbo');
  });
  it('lets the physics data decide about boost and idle', () => {
    expect(readEngine('a', { name: 'A', tags: ['V8'] }, { ENGINE_DATA: { MINIMUM: '950' }, TURBO_0: { MAX_BOOST: '1' } })).toMatchObject({ aspiration: 'turbo', idle: 950 });
    expect(readEngine('a', { name: 'A', description: 'supercharged V8' }, { TURBO_0: {} })!.aspiration).toBe('supercharged');
    expect(readEngine('a', { name: 'A' }, { ENGINE_DATA: { LIMITER: '7000' } })).toEqual({ aspiration: 'na' });
  });
  it('makes a steady, plausible choice for silent mods', () => {
    for (const c of Object.values(CARS)) for (const id of ['a', 'b', 'c']) {
      const e = engineOf(id, id, c);
      expect(e).toEqual(engineOf(id, id, c));
      expect(e.cylinders).toBeGreaterThan(2);
      expect(e.idle).toBeLessThan(c.maxRpm / 2);
    }
    const seeds = new Set(Array.from({ length: 50 }, (_, i) => engineOf(`car_${i}`, '', car).seed));
    expect(seeds.size).toBe(50);
    expect(engineOf('a', 'a', { mass: 900, power: 60e3, maxRpm: 6500 }).cylinders).toBeLessThan(5);
  });
  it('names engines for the admin page', () => {
    expect(engineName({ ...ENGINES.V8!, aspiration: 'turbo' })).toBe('V8, cross-plane, turbo');
    expect(engineName({ cylinders: 16, layout: 'W' })).toBe('W16');
  });
  it('imports the engine and plain recordings, within a size limit', async () => {
    const kn5 = new Uint8Array((await buildBuiltinCar().read('starter.kn5'))!), enc = (s: string) => new TextEncoder().encode(s);
    const f = new File([zipSync({ 'c/c.kn5': kn5, 'c/ui/ui_car.json': enc('{"name":"C","tags":["V10"]}'), 'c/data/engine.ini': enc('[ENGINE_DATA]\nMINIMUM=1200\nLIMITER=9000'),
      'c/sfx/engine_2000.wav': new Uint8Array(3e6), 'c/sfx/engine_4000.ogg': new Uint8Array(2e6), 'c/sfx/engine_6000.wav': new Uint8Array(3e6), 'c/sfx/c.bank': new Uint8Array(9), 'c/sfx/horn.wav': new Uint8Array(9) }, { level: 1 }) as Uint8Array<ArrayBuffer>], 'c.zip');
    const { packs: [p] } = await importMods(await openArchive(f), 'c.zip', () => {});
    expect(p!.manifest.specs!.engine).toEqual({ cylinders: 10, layout: 'V', aspiration: 'na', idle: 1200 });
    expect(p!.paths).toEqual(['c.kn5', 'sfx/engine_2000.wav', 'sfx/engine_4000.ogg']);
  });
});

describe('sound banks of car mods', () => {
  const read = (o = {}) => readBank(makeBank(CLIPS, o), GUIDS, 'mod');
  it('finds the engine recordings and how they play', () => {
    const { layers, clips } = read();
    expect(clips.map((c) => [c.name, c.rate, c.data.length])).toEqual([0, 1, 2, 3].map((i) => [`clip${i}`, 24000, 24000]));
    expect(layers.map((l) => [l.clip, l.rpm, l.from, l.to])).toEqual([[0, 2500, 0, 4000], [1, 5000, 3000, 20000], [2, 2500, 0, 4000], [3, 5000, 3000, 20000]]);
    const loud = (rpm: number, throttle: number) => layers.map((l) => +layerGain(l, rpm, throttle).toFixed(2));
    expect(loud(2000, 0)).toEqual([1, 0, 0, 0]);
    expect(loud(2000, 1)).toEqual([0, 0, 1, 0]);
    expect(loud(3500, 1)).toEqual([0, 0, 0.71, 0.71]);
    expect(loud(7000, 1)).toEqual([0, 0, 0, 1]);
    // Without names the event with the most recordings is it.
    expect(readBank(makeBank(CLIPS), '', 'mod').layers).toEqual(layers);
  });
  it('cuts long recordings to a loop without a jump', () => {
    const { clips: [c] } = read({ seconds: 8 }), d = c!.data;
    expect(d.length / c!.rate).toBeGreaterThan(4.5); expect(d.length / c!.rate).toBeLessThanOrEqual(5);
    const step = Math.max(...Array.from({ length: 2000 }, (_, i) => Math.abs(d[i + 1]! - d[i]!)));
    expect(Math.abs(d[0]! - d.at(-1)!)).toBeLessThan(step * 1.5);
  });
  it('says why a bank cannot be used', () => {
    expect(() => read({ mode: 15 })).toThrow('compressed');
    expect(() => readBank(new Uint8Array(9), '', 'mod')).toThrow('not a sound bank');
    const whole = makeBank(CLIPS);
    for (let n = 0; n < whole.length; n += 997) {
      // Cut short it either fails cleanly or keeps the clips that are still whole.
      let got = 1;
      try { got = readBank(whole.slice(0, n), GUIDS, 'mod').clips.length; } catch (e) { expect((e as Error).message).toBeTruthy(); }
      expect(got).toBeGreaterThan(0);
    }
  });
  it('drops odd layers from packs of other players', () => {
    const { layers } = read(), check = (l: unknown) => checkLayers(new TextEncoder().encode(JSON.stringify(l)).buffer, 4);
    expect(check(layers)).toEqual(layers);
    expect(check([...layers, { ...layers[0], clip: 9 }, { ...layers[0], rpm: 0 }, { ...layers[0], load: [[]] }, null, 3])).toEqual(layers);
    expect(check({})).toEqual([]);
  });
  it('keeps the engine loops in the pack and leaves the bank out', async () => {
    const kn5 = new Uint8Array((await buildBuiltinCar().read('starter.kn5'))!);
    const zip = async (bank: Uint8Array) => importMods(await openArchive(new File([zipSync({ 'mod/mod.kn5': kn5, 'mod/collider.kn5': kn5, 'mod/sfx/mod.bank': bank, 'mod/sfx/GUIDs.txt': new TextEncoder().encode(GUIDS) }) as Uint8Array<ArrayBuffer>], 'm.zip')), 'm.zip', () => {});
    const good = await zip(makeBank(CLIPS));
    expect(good.problems).toEqual([]);
    expect(good.packs[0]!.paths).toEqual(['mod.kn5', 'sfx/bank.json', 'sfx/bank_0.wav', 'sfx/bank_1.wav', 'sfx/bank_2.wav', 'sfx/bank_3.wav']);
    const bad = await zip(makeBank(CLIPS, { mode: 15 }));
    expect(bad.packs[0]!.paths).toEqual(['mod.kn5']);
    expect(bad.problems[0]).toContain('the game makes one');
  });
});

describe('engine sound', () => {
  /** Strength of each order: 1 is once per crank turn. */
  const order = (e: Engine, n: number, load = true) => { const w = engineWave(e, designOf(e, car), load), k = n * 2 * CYCLES; return Math.hypot(w.real[k]!, w.imag[k]!); };
  it('fires at the right rate', () => {
    expect(firingHz(engine('V8'), 6000)).toBe(400);
    expect(firingHz(engine('I4'), 6000)).toBe(200);
    expect(firingHz(engine('F6'), 6000)).toBe(300);
    expect(firingHz(engine('V10'), 6000)).toBe(500);
    expect(firingHz(engine('R2'), 6000)).toBe(200);
    for (const code of ['I3', 'I4', 'I5', 'I6', 'V6', 'F6', 'V8F', 'V10', 'V12']) {
      const e = engine(code), n = firing(e).length / 2;
      for (const other of [n - 1, n - 0.5, n + 0.5, n + 1]) expect(order(e, n), `${code} order ${n} over ${other}`).toBeGreaterThan(order(e, other) * 2);
    }
  });
  it('burbles in a cross-plane V8 and not in a flat-plane one', () => {
    const half = (e: Engine) => [0.5, 1.5, 2.5, 3.5].reduce((s, n) => s + order(e, n), 0) / order(e, 4);
    expect(half(engine('V8'))).toBeGreaterThan(3 * half(engine('V8F')));
    expect(half(engine('F4'))).toBeGreaterThan(0.1);
  });
  it('is equally loud for every engine, duller off the throttle, and differs per car', () => {
    for (const code of Object.keys(ENGINES).filter((c) => c !== 'EV')) {
      const e = engine(code), d = designOf(e, car), sum = (load: boolean, from = 1) => { const w = engineWave(e, d, load); let s = 0; for (let k = from; k < w.real.length; k++) s += (w.real[k]! ** 2 + w.imag[k]! ** 2) / 2; return s; };
      expect(Math.sqrt(sum(true))).toBeCloseTo(0.2, 3);
      expect(sum(true, 300)).toBeGreaterThan(sum(false, 300) * 1.5);
    }
    expect(designOf(engine('V8', 'one'), car).formants).not.toEqual(designOf(engine('V8', 'two'), car).formants);
  });
  it('gets louder and brighter with revs and throttle, and duller far away', () => {
    const e = engine('V8'), d = designOf(e, car), at = (rpm: number, throttle: number, far = 0) => engineMix(e, d, car, { rpm, throttle, speed: 30 }, far);
    expect(at(7000, 1).level).toBeGreaterThan(at(3000, 1).level);
    expect(at(7000, 0).level).toBeLessThan(at(7000, 1).level * 0.6);
    expect(at(7000, 1, 200).cut).toBeLessThan(at(7000, 1).cut / 1.5);
    expect(at(7000, 1).hz * CYCLES * 120).toBeCloseTo(7000);
    expect(soundRpm(e, 8000, 1100)).toBeCloseTo(e.idle);
    for (let r = 1100, last = 0; r < 8000; r += 50) { const v = soundRpm(e, 8000, r); expect(v).toBeGreaterThan(last); last = v; }
  });
  it('ties an electric car to its speed, not to gears', () => {
    const e = engine('EV'), d = designOf(e, car), hz = (rpm: number, speed: number) => engineMix(e, d, car, { rpm, throttle: 1, speed }).hz;
    expect(hz(2000, 40)).toBe(hz(8000, 40));
    expect(hz(2000, 60)).toBeGreaterThan(hz(2000, 40));
  });
  it('blends recordings at constant power and loops them without a click', () => {
    const marks = [2000, 4000, 6000];
    for (const rpm of [500, 2000, 3100, 5900, 9000]) expect(blend(marks, rpm).reduce((s, v) => s + v * v, 0)).toBeCloseTo(1);
    expect(blend(marks, 9000)).toEqual([0, 0, 1]);
    const x = Float32Array.from({ length: 5000 }, (_, i) => Math.sin(i * 0.0317)), y = seamless(x, 500);
    expect(Math.abs(y[0]! - y.at(-1)!)).toBeLessThan(0.05);
  });
  it('never leaves the range a sound card can play', () => {
    for (const x of [-50, -1.2, -0.8, 0.3, 0.76, 2, 50]) expect(Math.abs(softClip(x))).toBeLessThanOrEqual(0.97);
    expect(softClip(0.5)).toBe(0.5);
  });
});

describe('where a car is heard', () => {
  const o = { x: 0, y: 0, z: 0 }, north = { x: 0, y: 0, z: 1 };
  it('pans, fades and shifts pitch', () => {
    expect(placeSound(o, north, o, { x: 10, y: 0, z: 0 }, o).pan).toBeLessThan(-0.5); // +X is left
    expect(placeSound(o, north, o, { x: 0, y: 0, z: 200 }, o).level).toBeLessThan(0.006);
    const coming = placeSound(o, north, o, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: -50 }).doppler, going = placeSound(o, north, o, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: 50 }).doppler;
    expect(coming).toBeCloseTo(343 / 293, 3);
    expect(going).toBeCloseTo(343 / 393, 3);
    expect(placeSound(o, north, { x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: 20 }, { x: 0, y: 0, z: 50 }).doppler).toBe(1);
  });
});

describe('tyre sound', () => {
  const road = { kind: 'road', grip: 1, drag: 0 } as const, on = (kind: 'road' | 'grass' | 'sand' | 'kerb') => ({ ...road, kind });
  const state = (angle: number, more: Partial<TyreState> = {}): TyreState => { const slip = Math.min(1, Math.max(0, (angle - 0.11) / 0.16)); return { angles: [angle, angle, angle, angle], loads: [2.45, 2.45, 2.45, 2.45], slips: [slip, slip, slip, slip], under: [road, road, road, road], wheelspin: 0, accel: { long: 0 }, ...more }; };
  const front = (s: TyreState, v = 30) => tyreMix(s, v).axles[0], total = (s: TyreState, v = 30) => tyreMix(s, v).axles.reduce((n, a) => n + a.scrub + a.squeal + a.howl, 0);
  it('rises from scrub to squeal to howl', () => {
    expect(total(state(0.008))).toBe(0);
    expect(front(state(0.026)).scrub).toBeGreaterThan(0.15);
    expect(front(state(0.026)).squeal).toBe(0);
    expect(front(state(0.06)).squeal).toBeGreaterThan(0.03);
    expect(front(state(0.13)).squeal).toBeGreaterThan(0.8);
    expect(front(state(0.13)).howl).toBe(0);
    expect(front(state(0.27)).howl).toBeGreaterThan(front(state(0.27)).squeal);
    expect(front(state(0.27)).pitch).toBeLessThan(front(state(0.13)).pitch);
    for (let a = 0, last = 0; a < 0.4; a += 0.005) { const v = total(state(a)); expect(v).toBeGreaterThanOrEqual(last - 1e-9); last = v; }
  });
  it('needs weight, speed and tarmac', () => {
    expect(total(state(0.3), 1.5)).toBe(0);
    expect(total(state(0.3, { under: [null, null, null, null] }))).toBe(0);
    expect(total(state(0.3, { under: [on('grass'), on('grass'), on('grass'), on('grass')] }))).toBe(0);
    expect(front(state(0.1, { loads: [0.5, 0.5, 2, 2] })).squeal).toBeLessThan(front(state(0.1)).squeal * 0.6);
    expect(front(state(0.1, { angles: [0.05, 0.15, 0, 0] })).pan).toBeGreaterThan(0);
  });
  it('knows its surfaces', () => {
    const m = tyreMix(state(0, { under: [on('kerb'), road, on('grass'), on('sand')] }), 30);
    expect([m.kerb, m.grass, m.gravel].every((v) => v > 0.2)).toBe(true);
    expect(m.kerbPan).toBeLessThan(0);
    expect(tyreMix(state(0), 60).kerbHz).toBeCloseTo(2 * tyreMix(state(0), 30).kerbHz);
  });
  it('crunches louder, and never squeals, in a slide on loose ground', () => {
    const under = [on('sand'), on('sand'), on('sand'), on('sand')], [rolling, sliding] = [0, 0.4].map((a) => tyreMix(state(a, { under }), 20));
    expect(sliding!.gravel).toBeGreaterThan(rolling!.gravel * 1.3);
    expect(sliding!.gravel).toBeLessThanOrEqual(1.6);
    expect(total(state(0.4, { under }))).toBe(0);
  });
  it('chirps on wheelspin, even from a standstill', () => {
    const s = state(0, { slips: [0, 0, 0.8, 0.8], wheelspin: 0.8 }), [f, r] = tyreMix(s, 1).axles;
    expect(r.squeal).toBeGreaterThan(0.2);
    expect(f.squeal).toBe(0);
  });
  it('is quiet on a real straight and heard in a real corner', () => {
    for (const [name, specs] of Object.entries(CARS)) {
      const hear = (steer: number) => { const c = spawn(specs); launch(c, 35); let most = 0; until(c, { steer, throttle: 0.2 }, () => false, 1.2, () => { most = Math.max(most, total(c, c.forwardSpeed)); }); return most; };
      const [straight, gentle, hard] = [hear(0), hear(0.4), hear(1)];
      expect(straight, name).toBeLessThan(0.05);
      expect(gentle, name).toBeGreaterThan(0.3);
      expect(hard, name).toBeGreaterThan(gentle * 1.5);
    }
  });
  it('makes loops without clicks or clipping', () => {
    for (const make of [squealLoop, howlLoop, scrapeLoop, gravelLoop, kerbLoop]) {
      const x = make(24000, dice(0.4));
      let peak = 0, step = 0;
      for (let i = 1; i < x.length; i++) { peak = Math.max(peak, Math.abs(x[i]!)); step = Math.max(step, Math.abs(x[i]! - x[i - 1]!)); }
      expect(peak, make.name).toBeLessThan(3);
      expect(Math.abs(x[0]! - x.at(-1)!), make.name).toBeLessThanOrEqual(step);
    }
  });
});
