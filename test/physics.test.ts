import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Collider, type Surface } from '../src/ac/collider.ts';
import type { CarSpecs } from '../src/ac/pack.ts';
import { surfaceTable } from '../src/ac/track.ts';
import { parseIni } from '../src/ac/text.ts';
import { gripOn, STEP } from '../src/game/physics.ts';
import { CARS, flat, launch, slideOf, spawn, until } from './bench.ts';

const DEG = 180 / Math.PI;
const { hatch, gt, formula } = CARS as { hatch: CarSpecs; gt: CarSpecs; formula: CarSpecs };
const sprint = (s: CarSpecs) => { const c = spawn(s); return until(c, { throttle: 1 }, () => c.forwardSpeed > 27.78); };
const stop = (s: CarSpecs, v = 27.78) => { const c = spawn(s); launch(c, v); const z = c.position.z; until(c, { brake: 1 }, () => c.forwardSpeed < 0.3, 12); return c.position.z - z; };

describe('cars feel different', () => {
  it('accelerates, stops and tops out like its class', () => {
    expect(sprint(hatch)).toBeGreaterThan(6);
    expect(sprint(gt)).toBeLessThan(4.5);
    expect(sprint(formula)).toBeLessThan(sprint(gt) - 0.5);
    expect(stop(hatch)).toBeGreaterThan(stop(gt) + 1);
    expect(stop(gt)).toBeGreaterThan(stop(formula) + 4);
    for (const s of [hatch, gt, formula]) {
      const c = spawn(s);
      until(c, { throttle: 1 }, () => false, 60);
      expect(c.forwardSpeed / s.topSpeed).toBeCloseTo(1, 1);
    }
  });
  it('gives race cars downforce', () => {
    const c = spawn(formula);
    launch(c, 20);
    const slow = c.loads.reduce((a, b) => a + b);
    launch(c, 75);
    expect(c.loads.reduce((a, b) => a + b)).toBeGreaterThan(slow * 2);
  });
  it('uses the gearing and power curve from the mod', () => {
    const c = spawn({ ...gt, gears: 4, ratios: [12, 7, 5, 3.4], powerCurve: [[0, 0], [4000, 0.9], [6000, 1], [7800, 0.8]] });
    until(c, { throttle: 1 }, () => c.gear === 2);
    expect(c.forwardSpeed).toBeCloseTo((7800 / 60) * 2 * Math.PI * 0.33 / 12 * 0.97, 0);
    const peaky = sprint({ ...gt, powerCurve: [[0, 0], [5000, 0.2], [7000, 1], [7800, 1]] }), torquey = sprint({ ...gt, powerCurve: [[0, 0], [2000, 0.8], [5000, 1], [7800, 1]] });
    expect(peaky).toBeGreaterThan(torquey);
  });
});

describe('weight and grip', () => {
  it('moves weight forward under braking, back under power and outward in turns', () => {
    const c = spawn(gt), front = () => (c.loads[0]! + c.loads[1]!) / c.loads.reduce((a, b) => a + b);
    launch(c, 40);
    const rest = front();
    until(c, { brake: 1 }, () => false, 0.6);
    expect(front()).toBeGreaterThan(rest + 0.12);
    const d = spawn(gt);
    until(d, { throttle: 1 }, () => false, 0.8);
    expect((d.loads[0]! + d.loads[1]!) / d.loads.reduce((a, b) => a + b)).toBeLessThan(rest - 0.08);
    launch(c, 25);
    until(c, { steer: 1 }, () => false, 0.8);
    expect(c.loads[1]!).toBeGreaterThan(c.loads[0]! * 1.4); // turning left loads the right side
  });
  it('spins the wheels when flooring a powerful car from rest, not a hatchback', () => {
    const spin = (s: CarSpecs) => { const c = spawn(s); let m = 0; until(c, { throttle: 1 }, () => false, 1, () => { m = Math.max(m, c.wheelspin); }); return m; };
    expect(spin(formula)).toBeGreaterThan(0.3);
    expect(spin(formula)).toBeGreaterThan(spin(hatch) * 2);
  });
  it('brakes much worse on grass', () => {
    const on = (g: Parameters<typeof flat>[0]) => { const c = spawn(gt, flat(g)); launch(c, 25); const z = c.position.z; until(c, { brake: 1 }, () => c.forwardSpeed < 0.3, 12); return c.position.z - z; };
    expect(on({ kind: 'grass', grip: 0.6, drag: 0 })).toBeGreaterThan(on({ kind: 'road', grip: 1, drag: 0 }) * 1.5);
  });
});

describe('pedals and wheels', () => {
  it('accelerates and brakes by how far the pedal is pressed', () => {
    const gain = (throttle: number) => { const c = spawn(gt); launch(c, 30); until(c, { throttle }, () => false, 1.5); return c.forwardSpeed; };
    const stop = (brake: number) => { const c = spawn(gt); launch(c, 40); until(c, { brake }, () => false, 1); return 40 - c.forwardSpeed; };
    const levels = [0, 0.1, 0.25, 0.5, 0.75, 1];
    for (const f of [gain, stop]) { const v = levels.map(f); for (let i = 1; i < v.length; i++) expect(v[i]!, `${f.name} ${levels[i]}`).toBeGreaterThan(v[i - 1]! + 0.05); }
    expect(stop(0.5) / stop(1)).toBeGreaterThan(0.4);
    expect(stop(0.5) / stop(1)).toBeLessThan(0.65);
  });
  it('turns the front wheels with a racing wheel at once, and with a stick sooner than with keys', () => {
    const after = (device?: 'stick' | 'wheel') => { const c = spawn(gt); launch(c, 40); until(c, { steer: 0.5, device }, () => false, 0.04); return c.steer; };
    expect(after('wheel')).toBeCloseTo(0.5);
    expect(after('stick')).toBeGreaterThan(after() * 2);
  });
  it.each(['stick', 'wheel'] as const)('does not spin when a %s is thrown from side to side', (device) => {
    for (const s of [hatch, gt, formula]) {
      const c = spawn(s);
      launch(c, 45);
      for (let i = 0; i < 8; i++) until(c, { steer: i % 2 ? 1 : -1, throttle: 1, device }, () => false, 0.7, () => expect(Math.abs(slideOf(c)) * DEG).toBeLessThan(45));
    }
  });
});

describe('forgiving on a keyboard', () => {
  const layouts = [hatch, gt, formula, { ...gt, drive: 'AWD' as const }, { ...gt, frontWeight: 0.4 }, { ...formula, race: false, power: 700e3 }];
  it.each([22, 35, 50, 65])('does not spin with full steering at %d m/s, whatever the pedals do', (v) => {
    for (const s of layouts) for (const pedals of [{}, { throttle: 1 }, { brake: 1 }]) {
      const c = spawn(s);
      launch(c, v);
      let worst = 0;
      until(c, { steer: 1, ...pedals }, () => c.velocity.length() < 5, 3, () => { worst = Math.max(worst, Math.abs(slideOf(c))); });
      expect(worst * DEG, `${s.drive} ${s.power} ${JSON.stringify(pedals)}`).toBeLessThan(26);
    }
  });
  it('pulls away cleanly while the player taps left and right', () => {
    const c = spawn(gt);
    for (let i = 0; i < 12; i++) until(c, { throttle: 1, steer: i % 2 ? 1 : -1 }, () => false, 0.2);
    expect(c.forwardSpeed).toBeGreaterThan(14);
  });
  it('sensitivity changes how fast the wheel turns, not how far', () => {
    const at = (v: number, seconds: number) => { const c = spawn(gt); c.steerSpeed = v; launch(c, 20); until(c, { steer: 1 }, () => false, seconds); return c.steer; };
    expect(at(0.4, 0.15)).toBeLessThan(at(1, 0.15) * 0.5);
    expect(at(1.8, 0.15)).toBeGreaterThan(at(1, 0.15) * 1.5);
    for (const v of [0.4, 1, 1.8]) expect(at(v, 1.2)).toBe(1);
  });
  it.each([0.4, 1, 1.8])('survives slaloming at full lock with sensitivity %d', (sensitivity) => {
    for (const s of layouts) {
      const c = spawn(s);
      c.steerSpeed = sensitivity;
      launch(c, 45);
      for (let i = 0; i < 8; i++) until(c, { steer: i % 2 ? 1 : -1, throttle: 1 }, () => false, 0.7, () => expect(Math.abs(slideOf(c)) * DEG).toBeLessThan(40));
      until(c, { throttle: 0.5 }, () => false, 3); // the 950 hp car without wings needs most of this
      expect(Math.abs(slideOf(c)) * DEG).toBeLessThan(3);
    }
  });
  it('gathers up a 35 degree slide when the driver lets go', () => {
    for (const s of layouts) {
      const c = spawn(s);
      launch(c, 30);
      c.velocity.applyAxisAngle(new THREE.Vector3(0, 1, 0), 35 / DEG);
      until(c, {}, () => false, 1.6);
      expect(Math.abs(slideOf(c)) * DEG).toBeLessThan(4);
      expect(c.velocity.length()).toBeGreaterThan(8);
    }
  });
  it('turns the car around with the handbrake', () => {
    const c = spawn(gt);
    launch(c, 18);
    until(c, { steer: 1, handbrake: true }, () => false, 1.2);
    expect(Math.abs(slideOf(c)) * DEG).toBeGreaterThan(20);
  });
  it('stays finite under random input', () => {
    let seed = 3;
    const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const s of layouts) {
      const c = spawn(s);
      for (let i = 0; i < 150; i++) until(c, { throttle: r() > 0.4 ? 1 : 0, brake: r() > 0.8 ? 1 : 0, steer: Math.round(r() * 2 - 1), handbrake: r() > 0.9 }, () => false, 0.2);
      expect(Number.isFinite(c.position.length() + c.velocity.length() + c.yawRate + c.rpm)).toBe(true);
      expect(Math.abs(c.position.y)).toBeLessThan(0.3);
    }
  });
});

const rally: CarSpecs = { mass: 1280, power: 200e3, topSpeed: 64, drive: 'AWD', gears: 6, maxRpm: 7200, frontWeight: 0.59, cgHeight: 0.5, grip: 1.2, engine: { aspiration: 'turbo' } };
const layouts = [['FWD', hatch], ['AWD', rally], ['RWD', gt]] as const;
const gravel = { kind: 'sand', grip: 0.8, drag: 0 } as const;

describe.each(layouts)('handbrake, %s', (_, specs) => {
  /** Degrees the tail hangs out in a left turn. */
  const tail = (c: ReturnType<typeof spawn>) => -slideOf(c) * DEG;
  const rolling = (kmh: number, ground = flat()) => { const c = spawn(specs, ground); launch(c, kmh / 3.6); return c; };

  it.each([[50, 0.4, 8], [80, 0.3, 10], [80, 0.5, 18]])('steps the tail out with a tap at %d km/h for %d s, then gathers itself up', (kmh, tap, least) => {
    for (const ground of [flat(), flat(gravel)]) {
      const c = rolling(kmh, ground);
      until(c, { steer: 1 }, () => false, 0.2);
      until(c, { steer: 1, handbrake: true }, () => false, tap);
      let most = 0, back = 0;
      until(c, {}, () => false, 1.5, () => { most = Math.max(most, tail(c)); back = Math.min(back, tail(c)); });
      expect(most).toBeGreaterThan(least);
      expect(most).toBeLessThan(45);
      expect(back).toBeGreaterThan(-3); // no snap to the other side
      expect(Math.abs(tail(c))).toBeLessThan(5);
      expect(c.velocity.length() * 3.6).toBeGreaterThan(kmh * 0.4);
    }
  });
  it('works by how far a lever is pulled, and fully up like the key', () => {
    for (const ground of [flat(), flat(gravel)]) {
      const swing = (handbrake: number | boolean) => { const c = rolling(80, ground); until(c, { steer: 1 }, () => false, 0.2); until(c, { steer: 1, handbrake }, () => false, 0.4); let most = 0; until(c, {}, () => false, 1.5, () => { most = Math.max(most, tail(c)); }); return most; };
      const stop = (handbrake: number | boolean) => { const c = rolling(80, ground), z = c.position.z; until(c, { handbrake }, () => c.forwardSpeed < 0.3, 25); return c.position.z - z; };
      const levels = [0, 0.25, 0.5, 0.75, 1], swings = levels.map(swing), stops = levels.map(stop);
      for (let i = 1; i < levels.length; i++) {
        expect(swings[i]! - swings[i - 1]!).toBeGreaterThan(1.5);
        expect(swings[i]! - swings[i - 1]!).toBeLessThan((swings[4]! - swings[0]!) * 0.45); // no sudden step anywhere
        expect(stops[i]!).toBeLessThan(stops[i - 1]! * 0.97);
      }
      expect([swing(true), stop(true), swing(false), stop(false)]).toEqual([swings[4], stops[4], swings[0], stops[0]]);
    }
  });
  it('brings the car right round from 60 km/h', () => {
    for (const ground of [flat(), flat(gravel)]) {
      const c = rolling(60, ground);
      let turned = 0, last = c.heading;
      until(c, { steer: 1, handbrake: true }, () => false, 4, () => { const d = c.heading - last; last = c.heading; turned += Math.atan2(Math.sin(d), Math.cos(d)) * DEG; });
      expect(turned).toBeGreaterThan(150);
      expect(turned).toBeLessThan(210);
    }
  });
  it('stops in a straight line, also after a nudge', () => {
    for (const nudge of [0, 0.15, -0.3]) {
      const c = rolling(80), z = c.position.z;
      c.yawRate = nudge;
      let worst = 0;
      until(c, { handbrake: true }, () => c.forwardSpeed < 0.3, 12, () => { if (c.forwardSpeed > 2) worst = Math.max(worst, Math.abs(tail(c))); });
      expect(worst).toBeLessThan(8);
      if (nudge) continue;
      const g = (80 / 3.6) ** 2 / 2 / 9.81 / (c.position.z - z);
      expect(g).toBeGreaterThan(0.3);
      expect(g).toBeLessThan(0.47);
    }
  });
  it.each([[0, 0.2], [0, -0.2], [0.2, 0], [0.12, 0.12]])('holds a parked car on a slope of %d across and %d along', (across, along) => {
    const S = 500, at = [[-S, -S], [-S, S], [S, S], [-S, -S], [S, S], [S, -S]].flatMap(([x, z]) => [x!, x! * across + z! * along, z!]);
    for (const surface of [{ kind: 'road', grip: 1, drag: 0 } as const, gravel]) {
      const c = spawn(specs, new Collider(new Float32Array(at), new Uint8Array(2), [surface]));
      c.position.y = 0.15;
      until(c, { handbrake: true }, () => false, 2);
      const from = c.position.clone();
      let fastest = 0;
      for (const steer of [0, 1]) until(c, { handbrake: true, steer }, () => false, 5, () => { fastest = Math.max(fastest, c.velocity.length()); });
      expect(c.position.distanceTo(from)).toBeLessThan(0.01);
      expect(fastest).toBeLessThan(0.02);
    }
  });
  it('stops the car in reverse and does nothing in the air', () => {
    const c = spawn(specs);
    until(c, { brake: 1 }, () => c.forwardSpeed < -8, 5);
    expect(c.forwardSpeed).toBeLessThan(-7.9);
    expect(until(c, { handbrake: true }, () => Math.abs(c.forwardSpeed) < 0.01, 5)).toBeLessThan(4);
    launch(c, 20);
    c.position.y = 30;
    until(c, { handbrake: true, steer: 1 }, () => false, 1);
    expect(c.grounded).toBe(0);
    expect(c.velocity.z).toBeGreaterThan(19);
    expect([c.yawRate, c.slips[2], c.slips[3]]).toEqual([expect.closeTo(0, 1), 0, 0]);
  });
  it('takes the drive off the rear wheels only', () => {
    const c = spawn(specs);
    until(c, { throttle: 1, handbrake: true }, () => false, 3);
    if (specs.drive === 'RWD') expect(c.velocity.length()).toBeLessThan(0.01);
    else expect(c.forwardSpeed).toBeGreaterThan(2);
  });
});

describe('standing start', () => {
  it.each([...layouts, ['race', formula] as const])('pulls away by how far the pedal is pressed, %s', (_, specs) => {
    for (const ground of [flat(), flat(gravel)]) {
      const speed = (throttle: number) => { const c = spawn(specs, ground); until(c, { throttle }, () => false, 1); return c.forwardSpeed; };
      const full = speed(1);
      expect(speed(0.25) / full).toBeGreaterThan(0.12);
      expect(speed(0.25) / full).toBeLessThan(0.35);
      expect(speed(0.5) / full).toBeGreaterThan(0.37);
      expect(speed(0.5) / full).toBeLessThan(0.6);
      expect(speed(0.75) / full).toBeGreaterThan(0.6);
      expect(speed(0.75) / full).toBeLessThan(0.88);
    }
  });
});

describe('loose surfaces', () => {
  const ground = (ini: string, mesh: string) => { const t = surfaceTable(parseIni(ini)); return flat(t.surfaces[t.find(mesh)]!); };
  it('lets a gravel stage run at speed', () => {
    for (const damping of ['', 'DAMPING=0\n']) {
      const c = spawn(rally, ground(`[SURFACE_0]\nKEY=GRAVEL\nFRICTION=0.8\n${damping}IS_VALID_TRACK=1`, '01GRAVEL_road'));
      until(c, { throttle: 1 }, () => false, 40);
      expect(c.forwardSpeed * 3.6).toBeGreaterThan(170);
    }
  });
  it.each([
    ['trap', '[SURFACE_0]\nKEY=SAND\nFRICTION=0.55\nDAMPING=0\nIS_VALID_TRACK=0', '1SAND', 60],
    ['trap without surfaces.ini', '', '1GRAVEL', 60],
    ['trap with only a name', '[SURFACE_0]\nKEY=GRAVEL', '1GRAVEL', 60],
    ['grass', '[SURFACE_0]\nKEY=GRASS\nFRICTION=0.6\nDAMPING=0\nIS_VALID_TRACK=0', '1GRASS', 80],
  ])('slows a car that rolls into a %s', (_, ini, mesh, kmh) => {
    const c = spawn(gt, ground(ini, mesh));
    launch(c, 100 / 3.6);
    until(c, {}, () => false, 2);
    expect(c.forwardSpeed * 3.6).toBeLessThan(kmh);
  });
});

const sporty = { mass: 1350, power: 230e3, topSpeed: 70, drive: 'RWD', gears: 6, maxRpm: 7500, class: 'sports' } as const satisfies CarSpecs;
const yaris: CarSpecs = { ...rally, class: 'sports' };
const hotHatch: CarSpecs = { ...sporty, mass: 1250, power: 180e3, drive: 'FWD' };
const stage = (grip: number) => flat({ kind: 'sand', grip, drag: 0.03, valid: true });
/** Degrees the tail hangs out in a left turn. */
const out = (c: ReturnType<typeof spawn>) => -slideOf(c) * DEG;
const kmh = (c: ReturnType<typeof spawn>) => c.velocity.length() * 3.6;

describe('grip on a loose road', () => {
  it.each([['AWD', yaris], ['RWD', sporty], ['FWD', hotHatch]] as const)('is far below tarmac, whatever the mod says, %s', (_, specs) => {
    const brake = (ground = flat()) => { const c = spawn(specs, ground); launch(c, 80 / 3.6); const z = c.position.z; until(c, { brake: 1 }, () => c.forwardSpeed < 0.3, 15); return (80 / 3.6) ** 2 / 2 / 9.81 / (c.position.z - z); };
    const to100 = (ground = flat()) => { const c = spawn(specs, ground); return until(c, { throttle: 1 }, () => c.forwardSpeed > 27.78); };
    const [soft, usual, best] = [0.6, 0.8, 1].map((g) => brake(stage(g)));
    expect(soft).toBeGreaterThan(0.45);
    expect(usual).toBeGreaterThan(soft! + 0.02); // but a mod can still tell mud from hard gravel
    expect(best).toBeGreaterThan(usual! + 0.02);
    expect(best).toBeLessThan(0.78);
    expect(to100(stage(1))).toBeGreaterThan(to100() * 1.12);
    expect(to100(stage(0.8))).toBeGreaterThan(to100() * 1.25);
  });
  it('is no better on slicks', () => {
    const turn = (specs: CarSpecs) => { const c = spawn(specs, stage(0.8)); launch(c, 60 / 3.6); let g = 0; until(c, { steer: 1 }, () => false, 1.5, () => { g = (Math.abs(c.yawRate) * c.velocity.length()) / 9.81; }); return g; };
    expect(turn({ ...gt, class: 'gt' })).toBeLessThan(turn(yaris) * 1.25);
  });
  it('leaves run-off beside a track as slippery as the mod says', () => {
    expect(gripOn({ kind: 'grass', grip: 0.5, drag: 0.25 }, 1.55)).toBe(0.5);
    expect(gripOn({ kind: 'sand', grip: 0.55, drag: 0.9, valid: false }, 1.2)).toBe(0.55);
    expect(gripOn({ kind: 'grass', grip: 1, drag: 0.25, valid: false }, 1.2)).toBeLessThan(0.65);
    expect(gripOn({ kind: 'road', grip: 0.9, drag: 0 }, 1.2)).toBe(0.9);
  });
});

describe.each([['AWD', yaris], ['RWD', sporty]] as const)('slides on gravel, %s', (_, specs) => {
  const on = (v: number) => { const c = spawn(specs, stage(0.8)); launch(c, v / 3.6); return c; };
  const flick = (c: ReturnType<typeof spawn>) => { until(c, { steer: 1 }, () => false, 0.2); until(c, { steer: 1, handbrake: true, throttle: 1 }, () => false, 0.4); };

  it.each([60, 90, 120])('are held with throttle and steering after the handbrake, from %d km/h', (v) => {
    const c = on(v);
    flick(c);
    let least = 90, most = 0;
    until(c, { steer: 1, throttle: 1 }, () => false, 0.3); // the tail is still on its way out
    until(c, { steer: 1, throttle: 1 }, () => false, 3.5, () => { least = Math.min(least, out(c)); most = Math.max(most, out(c)); });
    expect(least).toBeGreaterThan(15);
    expect(most).toBeLessThan(38);
    expect(kmh(c)).toBeGreaterThan(v * 0.4);
  });
  it('are held by tapping the keys', () => {
    const c = on(70);
    flick(c);
    let inside = 0, steer = 1;
    for (let i = 0; i < 480; i++) { // looks at the slide ten times a second, as a person would at best
      if (i % 12 === 0) steer = out(c) < 24 ? 1 : 0;
      until(c, { steer, throttle: 1 }, () => false, STEP / 2);
      if (out(c) > 12 && out(c) < 38) inside += STEP;
    }
    expect(inside).toBeGreaterThan(2.1);
  });
  it('grow slowly out of plain full throttle and steering', () => {
    for (const v of [50, 80, 110]) {
      const c = on(v);
      until(c, { steer: 1, throttle: 1 }, () => false, 0.5);
      expect(out(c)).toBeLessThan(10); // a short press is only a corner
      until(c, { steer: 1, throttle: 1 }, () => false, 2);
      expect(out(c)).toBeGreaterThan(14);
      expect(out(c)).toBeLessThan(35);
    }
  });
  it.each([['everything', {}], ['the steering', { throttle: 1 }]] as const)('end soon after letting go of %s', (what, keys) => {
    for (const v of [60, 90, 120]) {
      const c = on(v);
      flick(c);
      until(c, { steer: 1, throttle: 1 }, () => false, 1.5);
      expect(out(c)).toBeGreaterThan(20);
      let back = 0;
      until(c, keys, () => false, what === 'everything' ? 1.5 : 2.4, () => { back = Math.min(back, out(c)); });
      expect(Math.abs(out(c)), `${v}`).toBeLessThan(6);
      expect(back).toBeGreaterThan(-6); // no snap to the other side
    }
  });
  it('end when lifting with the steering held, and at once with opposite lock', () => {
    for (const v of [60, 90]) {
      const c = on(v), d = on(v);
      for (const x of [c, d]) { flick(x); until(x, { steer: 1, throttle: 1 }, () => false, 1.5); }
      until(c, { steer: 1 }, () => false, 1.5);
      expect(Math.abs(out(c))).toBeLessThan(10);
      expect(until(d, { steer: -1, throttle: 1 }, () => out(d) < 8, 3)).toBeLessThan(1.3);
      let back = 0;
      until(d, { throttle: 1 }, () => false, 2, () => { back = Math.min(back, out(d)); });
      expect(back).toBeGreaterThan(-16);
      expect(Math.abs(out(d))).toBeLessThan(5);
    }
  });
});

describe('slides with a racing wheel', () => {
  const kick = (specs: CarSpecs, kmh: number, ground: Collider) => {
    const c = spawn(specs, ground);
    launch(c, kmh / 3.6);
    until(c, { steer: 0.7, device: 'wheel' }, () => false, 0.25);
    until(c, { steer: 0.7, handbrake: true, throttle: 1, device: 'wheel' }, () => false, 0.4);
    return c;
  };
  it('leave the countersteering to the hands', () => {
    const angle = (device?: 'wheel', steer = 0) => { const c = spawn(sporty); launch(c, 25); c.velocity.applyAxisAngle(new THREE.Vector3(0, 1, 0), -15 / DEG); until(c, { device, steer }, () => false, STEP / 2); return -c.steerAngle * DEG; };
    expect(angle()).toBeGreaterThan(8.5);
    expect(angle('wheel')).toBeLessThan(3);
    expect(angle('wheel')).toBeGreaterThan(0.5);
    // But there is enough lock to point the wheels where the car is going.
    const c = kick(sporty, 90, stage(0.8));
    until(c, { steer: -1, throttle: 1, device: 'wheel' }, () => false, 0.3);
    expect(-c.steerAngle * DEG).toBeGreaterThan(out(c));
  });
  it('are held on gravel with throttle and countersteering', () => {
    for (const v of [90, 120]) {
      const c = kick(sporty, v, stage(0.8)), seen: number[] = [];
      let hand = 0.7, inside = 0, most = 0;
      for (let i = 0; i < 480; i++) { // hands that answer what the car did 0.15 s ago, and take a quarter of a second from lock to straight
        seen.push(out(c));
        const want = -(seen[Math.max(0, i - 18)]! - 20) * 0.03 - 0.25;
        hand += Math.min(4 * STEP, Math.max(-4 * STEP, want - hand));
        until(c, { steer: Math.max(-1, hand), throttle: 1, device: 'wheel' }, () => false, STEP / 2);
        most = Math.max(most, Math.abs(out(c)));
        if (out(c) > 12 && out(c) < 36) inside += STEP;
      }
      expect(inside).toBeGreaterThan(3);
      expect(most).toBeLessThan(40);
    }
  });
  it('end when the driver lifts, with the wheel straight, and never become a spin', () => {
    for (const specs of [sporty, yaris, hotHatch, { ...gt, class: 'gt' }, { ...formula, class: 'formula' }] as CarSpecs[]) for (const ground of [stage(0.8), flat()]) for (const v of [60, 100, 140]) for (const throttle of [0, 1]) {
      const c = kick(specs, v, ground);
      until(c, { throttle, device: 'wheel' }, () => c.velocity.length() < 5, 3, () => { if (c.velocity.length() > 6) expect(Math.abs(out(c)), `${specs.class} ${specs.drive} ${v} ${throttle}`).toBeLessThan(48); });
      if (!throttle && c.velocity.length() > 5) expect(Math.abs(out(c)), `${specs.class} ${specs.drive} ${v}`).toBeLessThan(6);
    }
  });
});

it('front-wheel drive slides on gravel with the handbrake, then pulls itself straight', () => {
  const c = spawn(hotHatch, stage(0.8));
  launch(c, 70 / 3.6);
  until(c, { steer: 1 }, () => false, 0.2);
  until(c, { steer: 1, handbrake: true, throttle: 1 }, () => false, 0.4);
  let most = 0;
  until(c, { steer: 1, throttle: 1 }, () => false, 3.5, () => { most = Math.max(most, out(c)); });
  expect(most).toBeGreaterThan(18);
  expect(out(c)).toBeLessThan(12);
});

describe('forgiving on a keyboard, on loose roads too', () => {
  const cars = [yaris, sporty, hotHatch, hatch, gt, { ...gt, class: 'gt' }, { ...formula, class: 'formula' }, { ...sporty, power: 480e3 }, { ...sporty, frontWeight: 0.4, mass: 1000 }, { ...yaris, mass: 1900, power: 400e3 }] as CarSpecs[];
  it.each([0.6, 0.8, 1])('does not spin with friction %d, whatever the keys do', (grip) => {
    const ground = stage(grip), every = (s: number, t: number) => (Math.floor(t / s) % 2 ? -1 : 1);
    const ways: Record<string, (t: number) => Parameters<typeof until>[1]> = {
      'full steering': () => ({ steer: 1, throttle: 1 }), coasting: () => ({ steer: 1 }), braking: () => ({ steer: 1, brake: 1 }),
      tapping: (t) => ({ steer: every(0.25, t), throttle: 1 }), slalom: (t) => ({ steer: every(0.7, t), throttle: 1 }), 'long slalom': (t) => ({ steer: every(1.4, t), throttle: 1 }),
      'on and off': (t) => ({ steer: 1, throttle: every(0.5, t) > 0 ? 1 : 0 }),
    };
    for (const s of cars) for (const v of [15, 25, 35, 50]) for (const [way, keys] of Object.entries(ways)) {
      const c = spawn(s, ground), label = `${s.drive} ${s.mass} ${s.power} ${v} ${way}`;
      launch(c, v);
      let worst = 0;
      for (let t = 0; t < 4 && c.velocity.length() > 5; t += 0.05) until(c, keys(t), () => c.velocity.length() < 5, 0.05, () => { worst = Math.max(worst, Math.abs(out(c))); });
      expect(worst, label).toBeLessThan(way === 'tapping' ? 12 : 42);
      until(c, {}, () => c.velocity.length() < 5, 2);
      if (c.velocity.length() > 5) expect(Math.abs(out(c)), label).toBeLessThan(6);
    }
  });
  it.each(['stick', 'wheel'] as const)('does not spin when a %s is thrown from side to side', (device) => {
    for (const s of cars) {
      const c = spawn(s, stage(0.8));
      launch(c, 35);
      for (let i = 0; i < 8; i++) until(c, { steer: i % 2 ? 1 : -1, throttle: 1, device }, () => false, 0.7, () => expect(Math.abs(out(c))).toBeLessThan(45));
    }
  });
  it('stays out of spins under random keys', () => {
    let seed = 5;
    const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const s of cars) {
      const c = spawn(s, stage(0.8));
      for (let i = 0; i < 200; i++) until(c, { throttle: r() > 0.25 ? 1 : 0, brake: r() > 0.85 ? 1 : 0, steer: Math.round(r() * 2 - 1) }, () => false, 0.15 + r() * 0.5, () => { if (c.forwardSpeed > 5) expect(Math.abs(out(c))).toBeLessThan(45); });
    }
  });
});

describe('where surfaces meet', () => {
  const road = { kind: 'road', grip: 1, drag: 0 } as const, loose = { kind: 'sand', grip: 0.8, drag: 0.03, valid: true } as const, S = 5000;
  /** Ground made of rectangles: from x, to x, from z, to z. */
  const patches = (...p: [number, number, number, number, Surface][]) => new Collider(new Float32Array(p.flatMap(([a, b, c, d]) => [a, 0, c, a, 0, d, b, 0, d, a, 0, c, b, 0, d, b, 0, c])), new Uint8Array(p.flatMap((_, i) => [i, i])), p.map((q) => q[4]));

  it('keeps going straight with one side on gravel', () => {
    const half = patches([0, S, -S, S, loose], [-S, 0, -S, S, road]);
    for (const s of [yaris, sporty, hotHatch, gt, formula]) for (const [v, keys] of [[14, { throttle: 1 }], [33, { brake: 1 }], [33, {}]] as const) {
      const c = spawn(s, half);
      launch(c, v);
      until(c, keys, () => c.velocity.length() < 3, 2.5, () => expect(Math.abs(out(c))).toBeLessThan(2));
      expect(Math.abs(c.heading) * DEG).toBeLessThan(5);
      expect(Math.abs(c.position.x)).toBeLessThan(2.5);
    }
  });
  it('changes over smoothly in the middle of a corner', () => {
    for (const s of [yaris, sporty, hotHatch, gt]) for (const [a, b] of [[road, loose], [loose, road]] as const) {
      const c = spawn(s, patches([-S, S, -S, 25, a], [-S, S, 25, S, b]));
      launch(c, 25);
      let was = c.yawRate, jolt = 0, worst = 0, last = [...c.grips], leap = 0;
      until(c, { steer: 1, throttle: 0.5 }, () => false, 2.5, () => {
        jolt = Math.max(jolt, Math.abs(c.yawRate - was) / STEP); was = c.yawRate;
        leap = Math.max(leap, ...c.grips.map((g, i) => Math.abs(g - last[i]!))); last = [...c.grips];
        worst = Math.max(worst, Math.abs(out(c)));
      });
      expect(Math.abs(c.grips[0]! - gripOn(b, c.ability.grip))).toBeLessThan(0.02);
      expect(leap).toBeLessThan(0.08);
      expect(jolt).toBeLessThan(4.5);
      expect(worst).toBeLessThan(20);
    }
  });
  it('catches a slide that runs from gravel onto tarmac', () => {
    for (const s of [yaris, sporty]) {
      const c = spawn(s, patches([-S, S, -S, 45, loose], [-S, S, 45, S, road]));
      launch(c, 25);
      until(c, { steer: 1 }, () => false, 0.2);
      until(c, { steer: 1, handbrake: true, throttle: 1 }, () => false, 0.4);
      let back = 0;
      until(c, { steer: 1, throttle: 1 }, () => false, 3, () => { back = Math.min(back, out(c)); });
      expect(c.under[0]!.kind).toBe('road');
      expect(back).toBeGreaterThan(-5);
      expect(Math.abs(out(c))).toBeLessThan(10);
    }
  });
});

describe('kerbs, crests and landings', () => {
  const road = { kind: 'road', grip: 1, drag: 0 } as const, S = 3000;
  /** Ground made of strips across the road, each from one z and height to the next. */
  const strips = (...pts: [z: number, y: number][]) => new Collider(new Float32Array(pts.slice(1).flatMap(([b, yb], i) => { const [a, ya] = pts[i]!; return b - a < 0.1 ? [] : [-S, ya, a, -S, yb, b, S, yb, b, -S, ya, a, S, yb, b, S, ya, a]; })), new Uint8Array(pts.length * 2), [road]);
  const jump = (specs: CarSpecs, v: number, each: (c: ReturnType<typeof spawn>) => void, keys = {}) => {
    const c = spawn(specs, strips([-S, 0], [0, 0], [12, 2], [12.01, 0], [S, 0]));
    c.position.z = -30;
    launch(c, v);
    until(c, { throttle: 0.5, ...keys }, () => false, 4, () => each(c));
    return c;
  };
  it('points the nose where the car is falling, not at the horizon', () => {
    for (const s of [hatch, gt, formula]) {
      let lowest = 0;
      const c = jump(s, 40, (c) => { if (!c.grounded && c.position.z > 12) lowest = Math.min(lowest, new THREE.Vector3(0, 0, 1).applyQuaternion(c.rotation).y * DEG); });
      expect(lowest).toBeLessThan(s === formula ? 0 : -1);
      expect(lowest).toBeGreaterThan(-12);
      expect(c.grounded).toBe(4);
      expect(Math.abs(c.heading) * DEG).toBeLessThan(1);
    }
  });
  it('gives no burst of grip on landing, and lands safely with the keys held', () => {
    for (const s of [hatch, rally, gt, formula]) for (const steer of [0, 1]) {
      let flew = false, most = 0, worst = 0;
      const c = jump(s, 30, (c) => {
        if (!c.grounded && c.position.z > 12) flew = true;
        else if (flew) { most = Math.max(most, c.loads.reduce((a, b) => a + b) / (9.81 + Math.min(35, c.ability.downforce * c.velocity.lengthSq()))); worst = Math.max(worst, Math.abs(slideOf(c)) * DEG); }
      }, { steer, throttle: 1 });
      expect(flew).toBe(true);
      expect(most).toBeLessThan(1.61);
      expect(worst).toBeLessThan(36); // it goes on turning in the air, over a second here
      expect(Math.abs(slideOf(c)) * DEG).toBeLessThan(12);
      expect(c.position.y).toBeLessThan(0.3);
    }
  });
  it('presses harder on a wheel that runs over a kerb, a little and without a jolt', () => {
    // A kerb 4 cm high under the left front wheel only.
    const kerb = new Collider(new Float32Array([-S, 0, -S, -S, 0, S, S, 0, S, -S, 0, -S, S, 0, S, S, 0, -S, 0.6, 0.04, 1, 0.6, 0.04, 40, 1, 0.04, 40, 0.6, 0.04, 1, 1, 0.04, 40, 1, 0.04, 1]), new Uint8Array(4), [road]);
    const c = spawn(gt, kerb);
    until(c, {}, () => false, 0.02);
    const start = c.loads[0]! / (c.loads[0]! + c.loads[1]!);
    let was = start, leap = 0;
    until(c, {}, () => false, 1, () => { const now = c.loads[0]! / (c.loads[0]! + c.loads[1]!); leap = Math.max(leap, Math.abs(now - was)); was = now; });
    expect(was).toBeGreaterThan(start + 0.02);
    expect(was).toBeLessThan(0.64);
    expect(leap).toBeLessThan(0.02);
    expect(c.loads[3]! / (c.loads[2]! + c.loads[3]!)).toBeGreaterThan(0.52); // and the one across from it
  });
  it('stays calm on a rough mesh', () => {
    let seed = 11;
    const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5, W = 30, N = 140, cell = 2.5, h = Array.from({ length: (W + 1) * (N + 1) }, () => r() * 0.06);
    const at = (i: number, j: number) => [(i - W / 2) * cell, h[j * (W + 1) + i]!, (j - 6) * cell], p: number[] = [];
    for (let j = 0; j < N; j++) for (let i = 0; i < W; i++) p.push(...at(i, j), ...at(i, j + 1), ...at(i + 1, j + 1), ...at(i, j), ...at(i + 1, j + 1), ...at(i + 1, j));
    const ground = new Collider(new Float32Array(p), new Uint8Array(p.length / 9), [road]);
    for (const s of [hatch, gt, formula]) for (const keys of [{ throttle: 1 }, { brake: 1 }, {}]) {
      const c = spawn(s, ground);
      c.position.y = 0.05;
      launch(c, 40);
      let was = c.yawRate, jolt = 0;
      until(c, keys, () => c.position.z > 300 || c.forwardSpeed < 8, 4, () => { jolt = Math.max(jolt, Math.abs(c.yawRate - was) / STEP); was = c.yawRate; });
      expect(jolt).toBeLessThan(0.5);
      expect(Math.abs(c.heading) * DEG).toBeLessThan(1);
      expect(Math.abs(c.position.x)).toBeLessThan(0.5);
    }
  });
});
