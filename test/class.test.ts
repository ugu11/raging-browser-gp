import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { CarModel } from '../src/ac/car.ts';
import { classOf, CLASSES, type CarClass, type Words } from '../src/ac/class.ts';
import type { CarSpecs } from '../src/ac/pack.ts';
import { CarPhysics, STEP } from '../src/game/physics.ts';
import { CarView } from '../src/game/view.ts';
import { flat, launch, shape, slideOf, until } from './bench.ts';

const DEG = 180 / Math.PI, HP = 745.7;
const car = (mass: number, hp: number, more: Partial<CarSpecs> = {}) => ({ mass, power: hp * HP, ...more });

describe('which class a car is', () => {
  it.each<[string, CarClass, ReturnType<typeof car>, Words]>([
    ['hatchback', 'road', car(1100, 130), { name: 'Small Hatch', class: 'street' }],
    ['Toyota GR Yaris', 'sports', { mass: 1280, power: 200e3 }, { name: 'Toyota GR Yaris', class: 'street', tags: '#Hot hatch | awd | rally' }],
    ['supercar', 'sports', car(1500, 640), { name: 'Ferrari 488 GTB', class: 'street' }],
    ['road car tagged gt3', 'sports', car(1430, 500), { name: 'Porsche 911 GT3 RS', class: 'street', tags: '#GT3 | track' }],
    ['the same without a class', 'sports', car(1430, 500), { name: 'Porsche 911 GT3 RS', tags: 'gt3' }],
    ['road hypercar', 'sports', car(1395, 1500), { name: 'One', class: 'street', tags: 'hypercar' }],
    ['McLaren F1', 'sports', car(1140, 618), { name: 'McLaren F1', class: 'street' }],
    ['drift car', 'sports', car(1250, 900), { name: 'S15', tags: 'formula drift' }],
    ['GT3', 'gt', car(1260, 500), { name: 'Porsche 911 GT3 R', class: 'race' }],
    ['GT3 with only a name', 'gt', car(1300, 550), { id: 'some_z4_gt3', name: 'Z4 GT3' }],
    ['touring car', 'gt', car(1265, 340), { tags: '#Touring | tcr' }],
    ['race car without details', 'gt', car(1200, 420), { class: 'race' }],
    ['estate called Touring', 'sports', car(1865, 510), { name: 'BMW M3 Touring', class: 'street' }],
    ['LMP2', 'prototype', car(950, 600), { tags: '#LMP2' }],
    ['GTP', 'prototype', car(1030, 670), { tags: 'gtp | endurance' }],
    ['Le Mans hypercar', 'prototype', car(1040, 680), { class: 'hypercar' }],
    ['unlabelled prototype', 'prototype', car(930, 600), {}],
    ['Formula 1', 'formula', car(740, 900), { name: 'Formula Hybrid', tags: '#F1' }],
    ['open wheeler', 'formula', car(620, 380), { tags: 'open wheeler' }],
    ['F3', 'formula', car(673, 380), { tags: '#F3' }],
    ['IndyCar', 'formula', car(770, 700), { tags: 'indycar' }],
    ['formula car of unknown weight', 'formula', car(1300, 383), { tags: 'f2', unweighed: true }],
    ['F1 car from before wings', 'sports', car(560, 410), { tags: '#F1', year: 1967 }],
    ['rally car', 'sports', car(1230, 380), { tags: 'wrc | race' }],
    ['old racer with little power', 'road', car(700, 80), { tags: 'race' }],
  ])('%s: %s', (_, want, figures, says) => expect(classOf(figures, says)).toBe(want));

  it('gives cars from before there were classes a sensible one', () => {
    expect(classOf(car(1300, 530, { race: true }))).toBe('gt');
    expect(classOf(car(900, 600, { race: true }))).toBe('prototype');
    expect(classOf(car(660, 750, { race: true }))).toBe('formula');
    expect(classOf(car(1430, 500, { race: true }), { name: 'Porsche 911 GT3 RS' })).toBe('sports');
    expect(classOf(car(620, 380), { name: 'Formula 3' })).toBe('formula'); // the old check missed many race cars
    expect(classOf(car(1100, 130))).toBe('road');
    // The admin said it is a road car.
    expect(classOf(car(660, 940, { race: false }), { name: 'Formula X' })).toBe('sports');
  });
  it('keeps a class it was given, unless that is not one', () => {
    expect(classOf(car(1100, 130, { class: 'formula' }), { class: 'street' })).toBe('formula');
    expect(classOf(car(1100, 130, { class: 'constructor' as CarClass }))).toBe('road');
  });
});

/** Typical cars whose mods say nothing about tyres or wings. */
const TYPICAL: Record<CarClass, [CarSpecs, wheelbase: number]> = {
  road: [{ mass: 1100, power: 97e3, topSpeed: 55, drive: 'FWD', gears: 5, maxRpm: 6800 }, 2.5],
  sports: [{ mass: 1280, power: 200e3, topSpeed: 64, drive: 'AWD', gears: 6, maxRpm: 7200 }, 2.56],
  gt: [{ mass: 1300, power: 395e3, topSpeed: 78, drive: 'RWD', gears: 6, maxRpm: 8000 }, 2.7],
  prototype: [{ mass: 930, power: 447e3, topSpeed: 91, drive: 'RWD', gears: 6, maxRpm: 9000 }, 2.95],
  formula: [{ mass: 740, power: 634e3, topSpeed: 94, drive: 'RWD', gears: 8, maxRpm: 12000 }, 3.4],
};
const KINDS = Object.keys(TYPICAL) as CarClass[], ground = flat();
const make = (kind: CarClass, more: Partial<CarSpecs> = {}, wheelbase = TYPICAL[kind][1]) => {
  const c = new CarPhysics(shape(wheelbase), { ...TYPICAL[kind][0], class: kind, ...more }, ground);
  c.place(new THREE.Vector3(), 0);
  return c;
};
/** Full lock on keys at a steady speed: g once settled, seconds to 90% of it, and body lean in degrees. */
const corner = (c: CarPhysics, kmh: number) => {
  const v = kmh / 3.6, g: number[] = [], was = new THREE.Vector3();
  launch(c, v);
  until(c, { steer: 1 }, () => false, 6, () => {
    g.push(was.lengthSq() ? was.angleTo(c.velocity) * v / STEP / 9.81 : 0);
    was.copy(c.velocity.setLength(v));
  });
  const settled = g.slice(-120).reduce((a, b) => a + b) / 120;
  return { g: settled, delay: g.findIndex((x) => x > settled * 0.9) * STEP };
};
const rising = (v: number[], by = 0) => { for (let i = 1; i < v.length; i++) expect(v[i]!, v.map((x) => x.toFixed(2)).join(' ')).toBeGreaterThan(v[i - 1]! * (1 + by)); };

describe('classes feel different', () => {
  it('corner harder from road car to formula car, most of all at speed', () => {
    const at180 = KINDS.map((k) => corner(make(k), 180).g);
    rising(at180, 0.05);
    [[1, 1.3], [1.1, 1.5], [1.8, 2.3], [2.5, 3.2], [3.4, 4]].forEach(([lo, hi], i) => { expect(at180[i]).toBeGreaterThan(lo!); expect(at180[i]).toBeLessThan(hi!); });
    const gain = (k: CarClass) => corner(make(k), 180).g / corner(make(k), 80).g;
    expect(gain('road')).toBeLessThan(1.15);
    rising([gain('gt'), gain('prototype'), gain('formula')], 0.1);
  });
  it('build cornering force quickest in a formula car, and later the heavier the car', () => {
    rising((['formula', 'prototype', 'gt'] as const).map((k) => corner(make(k), 100).delay), 0.15);
    for (const k of ['sports', 'gt'] as const) rising([900, 1300, 1900].map((mass) => corner(make(k, { mass }), 100).delay), 0.05);
  });
  it('have downforce in kilos, which presses a heavy car down less', () => {
    const kilos = (k: CarClass, mass = TYPICAL[k][0].mass) => (make(k, { mass }).ability.downforce * (200 / 3.6) ** 2 * mass) / 9.81;
    ([['road', 0, 100], ['sports', 0, 100], ['gt', 500, 800], ['prototype', 1000, 1500], ['formula', 1300, 2000]] as const).forEach(([k, lo, hi]) => { expect(kilos(k)).toBeGreaterThan(lo); expect(kilos(k)).toBeLessThan(hi); });
    expect(kilos('gt', 1400)).toBeCloseTo(kilos('gt', 1300), 0);
    // It still counts well past 200 km/h.
    rising([200, 250, 300].map((v) => { const c = make('formula'); launch(c, v / 3.6); return c.loads.reduce((a, b) => a + b); }), 0.1);
  });
  it('reach peak grip at a smaller slip angle the closer they are to a formula car', () => {
    rising([...KINDS].reverse().map((k) => make(k).peak));
  });
  it('lean less the more of a race car they are, though they corner harder', () => {
    const lean = (k: CarClass, long: number, lat: number) => {
      const root = new THREE.Group(), body = new THREE.Group(), wheels = [0, 1, 2, 3].map(() => new THREE.Group().add(new THREE.Group()));
      const view = new CarView({ shape: shape(), specs: { ...TYPICAL[k][0], class: k }, instance: () => ({ root, body, wheels, eye: new THREE.Vector3() }) } as unknown as CarModel);
      view.update(new THREE.Vector3(), new THREE.Quaternion(), 0, 0, { long, lat }, null, STEP);
      return [body.rotation.z * DEG, body.rotation.x * DEG] as const;
    };
    const g = { road: 1.05, sports: 1.15, gt: 1.95, prototype: 2.8, formula: 3.7 }, roll = KINDS.map((k) => lean(k, 0, g[k] * 9.81)[0]);
    rising([...roll].reverse());
    expect(roll[0]).toBeGreaterThan(3); expect(roll[2]).toBeGreaterThan(1); expect(roll[2]).toBeLessThan(1.5); expect(roll[4]).toBeLessThan(1);
    rising(KINDS.map((k) => lean(k, -g[k] * 9.81, 0)[1]).reverse());
    expect(lean('road', 0, -9.81)[0]).toBeCloseTo(-lean('road', 0, 9.81)[0]);
  });
  /** Metres to stop, and the front axle's part of the braking just before. */
  const halt = (c: CarPhysics, kmh: number, pedal = 1) => { launch(c, kmh / 3.6); const z = c.position.z; until(c, { brake: pedal }, () => c.forwardSpeed < 0.3, 25); return c.position.z - z; };
  it('stop like the real thing, by class, driven wheels and pedal', () => {
    const from100 = KINDS.map((k) => halt(make(k), 100)), from200 = KINDS.map((k) => halt(make(k), 200));
    rising([...from100].reverse(), 0.05); rising([...from200].reverse(), 0.05);
    expect(from100[0]).toBeGreaterThan(34.5); expect(from100[0]).toBeLessThan(39);
    expect(from200[2]).toBeGreaterThan(80); expect(from200[2]).toBeLessThan(100);
    for (const k of KINDS) for (const drive of ['FWD', 'AWD', 'RWD'] as const) {
      // Half the pedal is about half the force, wherever ABS steps in.
      const [half, full] = [0.5, 1].map((p) => { const c = make(k, { drive }); launch(c, 35); until(c, { brake: p }, () => false, 0.8); return 35 - c.forwardSpeed; });
      expect(half! / full!, `${k} ${drive}`).toBeGreaterThan(0.45);
      expect(half! / full!, `${k} ${drive}`).toBeLessThan(0.66);
    }
  });
  it('take brake balance from the mod, within reason', () => {
    // Too much at the rear only brings ABS in there and leaves the front tyres with less to do.
    expect(halt(make('gt', { brakeFront: 0.3 }), 150)).toBeGreaterThan(halt(make('gt'), 150) * 1.01);
    expect(halt(make('gt', { brakeFront: 0.3 }), 150)).toBe(halt(make('gt', { brakeFront: 0.5 }), 150));
  });
  it('are held back by the engine off the throttle, a formula car most, and more in a low gear', () => {
    const slow = (c: CarPhysics, v: number) => { launch(c, v); until(c, {}, () => false, 0.3); const was = c.forwardSpeed; until(c, {}, () => false, 0.5); return (was - c.forwardSpeed) / 0.5 / 9.81; };
    const at = KINDS.map((k) => slow(make(k), 15));
    expect(at[0]).toBeGreaterThan(0.08); expect(at[4]).toBeGreaterThan(at[0]! * 1.6); expect(at[4]).toBeLessThan(0.5);
    // The same speed in a taller gear.
    expect(slow(make('gt', { ratios: [18, 12, 8, 6, 4.5, 3.5] }), 30)).toBeGreaterThan(slow(make('gt', { ratios: [5, 4.7, 4.4, 4.1, 3.8, 3.5] }), 30));
    expect(slow(make('road', { coast: 1 }), 15)).toBeGreaterThan(slow(make('road'), 15) * 1.15);
  });
  it('change gear as quickly as their class, at most in a quarter of a second', () => {
    /** Longest time without drive on the way up. */
    const gap = (c: CarPhysics) => { let longest = 0, now = 0, was = 0; until(c, { throttle: 1 }, () => c.gear > 3, 40, () => { now = c.gear > 1 && c.forwardSpeed <= was ? now + STEP : 0; was = c.forwardSpeed; longest = Math.max(longest, now); }); return longest; };
    const gaps = (['road', 'sports', 'gt', 'formula'] as const).map((k) => gap(make(k)));
    rising([...gaps].reverse(), 0.1);
    expect(gap(make('road', { shift: 5 }))).toBeLessThan(0.26);
    expect(gap(make('gt', { shift: 0.1 }))).toBeGreaterThan(gaps[2]!);
  });
  it('wait longer for a big turbo than for a small one', () => {
    const gain = (turbo?: number, aspiration: 'turbo' | 'na' = 'turbo') => { const c = make('sports', { engine: { aspiration }, turbo }); launch(c, 25); until(c, {}, () => false, 1.5); c.velocity.setLength(25); until(c, { throttle: 1 }, () => false, 0.8); return c.forwardSpeed; };
    rising([gain(2), gain(0.4), gain(undefined, 'na')]);
    expect(gain()).toBeCloseTo(gain(0.4), 1);
  });
  it('take figures from the mod, within what suits the class', () => {
    expect(make('gt', { grip: 1.7 }).ability.grip).toBe(1.7);
    expect(make('gt', { peakSlip: 7.8 }).peak * DEG).toBeCloseTo(7.8);
    expect(make('gt', { peakSlip: 14 }).peak * DEG).toBeLessThan(CLASSES.gt.peak + 1.01);
    expect(make('formula', { yawInertia: 3.9 }).inertia).toBeLessThan(make('gt').inertia);
  });
});

describe.each(KINDS)('safe on keys, %s', (kind) => {
  const usual = TYPICAL[kind][0];
  const cars: [Partial<CarSpecs>, number][] = [[1, 1], [0.7, 1], [1.5, 1], [1, 2], [0.7, 1.7]].flatMap(([m, p]) => (['RWD', 'AWD', 'FWD'] as const).flatMap((drive) => [2.4, 3.3].map((wb) => [{ mass: usual.mass * m!, power: usual.power * p!, drive }, wb] as [Partial<CarSpecs>, number])));
  // The least helpful figures a mod could bring along.
  cars.push([{ rearGrip: 0.7, frontWeight: 0.38 }, 2.6], [{ rearGrip: 1.4, peakSlip: 4, yawInertia: 0.7, frontWeight: 0.6 }, 2.6], [{ peakSlip: 14, yawInertia: 3.9 }, 2.6]);
  const label = (m: Partial<CarSpecs>, wb: number) => `${JSON.stringify(m)} ${wb}`;

  it('does not spin at full lock, whatever the pedals do', () => {
    for (const [more, wb] of cars) for (const v of [22, 35, 50, 65]) for (const pedals of [{}, { throttle: 1 }, { brake: 1 }]) {
      const c = make(kind, more, wb);
      launch(c, v);
      let worst = 0;
      until(c, { steer: 1, ...pedals }, () => c.velocity.length() < 5, 3, () => { worst = Math.max(worst, Math.abs(slideOf(c))); });
      expect(worst * DEG, `${label(more, wb)} ${v} ${JSON.stringify(pedals)}`).toBeLessThan(26);
    }
  });
  it('survives a slalom and gathers up a slide', () => {
    for (const [more, wb] of cars) {
      const c = make(kind, more, wb);
      launch(c, 45);
      for (let i = 0; i < 8; i++) until(c, { steer: i % 2 ? 1 : -1, throttle: 1 }, () => false, 0.7, () => expect(Math.abs(slideOf(c)) * DEG, label(more, wb)).toBeLessThan(40));
      until(c, { throttle: 0.5 }, () => false, 3);
      expect(Math.abs(slideOf(c)) * DEG, label(more, wb)).toBeLessThan(3);
      const d = make(kind, more, wb);
      launch(d, 30);
      d.velocity.applyAxisAngle(new THREE.Vector3(0, 1, 0), 35 / DEG);
      until(d, {}, () => false, 1.6);
      expect(Math.abs(slideOf(d)) * DEG, label(more, wb)).toBeLessThan(4);
    }
  });
  it('steps the tail out with the handbrake without going round', () => {
    const c = make(kind);
    launch(c, 80 / 3.6);
    until(c, { steer: 1 }, () => false, 0.2);
    until(c, { steer: 1, handbrake: true }, () => false, 0.4);
    let most = 0;
    until(c, {}, () => false, 1.5, () => { most = Math.max(most, Math.abs(slideOf(c)) * DEG); });
    expect(most).toBeGreaterThan(12);
    expect(most).toBeLessThan(45);
    expect(Math.abs(slideOf(c)) * DEG).toBeLessThan(5);
  });
});

describe('driven wheels feel different', () => {
  /** Through a corner, then full throttle: how far the tail comes out and the car turns, in degrees. */
  const exit = (kind: CarClass, drive: CarSpecs['drive'], v: number, throttle = 1, device?: 'stick' | 'wheel', power = 330e3) => {
    const c = make(kind, { drive, power }), hold = { steer: 0.8, device } as const;
    launch(c, v);
    until(c, hold, () => false, 1.2);
    const from = c.heading;
    let tail = 0;
    until(c, { ...hold, throttle }, () => false, 1.5, () => { tail = Math.max(tail, -slideOf(c) * DEG); });
    let after = 0;
    until(c, { throttle: 0.3 }, () => false, 1.2);
    until(c, {}, () => false, 0.4, () => { after = Math.max(after, Math.abs(slideOf(c)) * DEG); });
    return { tail, turned: ((c.heading - from) * DEG + 720) % 360, after };
  };
  it('push wide with front-wheel drive, step out with rear-wheel drive and stay neutral with all four', () => {
    for (const kind of ['sports', 'gt'] as const) for (const v of [20, 30]) {
      const [front, all, rear] = (['FWD', 'AWD', 'RWD'] as const).map((d) => exit(kind, d, v));
      rising([front!.tail, all!.tail, rear!.tail]);
      expect(rear!.tail).toBeGreaterThan(all!.tail + 3);
      expect(rear!.tail).toBeLessThan(13);
      expect(front!.tail).toBeLessThan(3);
      expect(front!.turned).toBeLessThan(all!.turned * 0.95);
      for (const x of [front, all, rear]) expect(x!.after).toBeLessThan(4); // it comes back by itself
    }
  });
  it('step out further the more of a pedal or trigger is used, and further than with keys', () => {
    for (const device of ['stick', 'wheel'] as const) {
      const tails = [0.4, 0.8, 1].map((t) => exit('sports', 'RWD', 20, t, device).tail);
      rising(tails, 0.05);
      expect(tails[2]).toBeGreaterThan(exit('sports', 'RWD', 20).tail * 1.15);
      expect(tails[2]).toBeLessThan(20);
    }
  });
  it('do not spin on keys whatever the pedals do in a corner, on tarmac and gravel', () => {
    const gravel = flat({ kind: 'sand', grip: 0.8, drag: 0.03, valid: true });
    for (const surface of [ground, gravel]) for (const kind of KINDS) for (const drive of ['FWD', 'AWD', 'RWD'] as const) for (const power of [1, 2]) for (const v of [15, 25, 40, 60]) for (const beat of [0.3, 0.7, 1.5]) {
      const c = new CarPhysics(shape(TYPICAL[kind][1]), { ...TYPICAL[kind][0], class: kind, drive, power: TYPICAL[kind][0].power * power }, surface);
      c.place(new THREE.Vector3(), 0);
      launch(c, v);
      let worst = 0;
      // On and off the throttle and lifting in mid-corner, where engine braking and the turbo come in.
      for (let i = 0; i < 6 && c.velocity.length() > 6; i++) until(c, { steer: 1, throttle: i % 2 ? 0 : 1 }, () => c.velocity.length() < 5, beat, () => { worst = Math.max(worst, Math.abs(slideOf(c)) * DEG); });
      expect(worst, `${surface === gravel ? 'gravel' : 'road'} ${kind} ${drive} ${power} ${v} ${beat}`).toBeLessThan(surface === gravel ? 42 : 26);
    }
  }, 30_000);
  it('take the split of all-wheel drive from the mod', () => {
    const tail = (driveFront?: number) => { const c = make('sports', { power: 400e3, driveFront }); launch(c, 20); until(c, { steer: 0.8 }, () => false, 1.2); let most = 0; until(c, { steer: 0.8, throttle: 1 }, () => false, 1.5, () => { most = Math.max(most, -slideOf(c) * DEG); }); return most; };
    expect(tail(0.2)).toBeGreaterThan(tail(0.6) + 0.5);
  });
});
