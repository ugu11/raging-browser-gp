import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { readChassis, readPower, type Data } from '../src/ac/chassis.ts';
import { handlingOf } from '../src/ac/class.ts';
import type { CarSpecs } from '../src/ac/pack.ts';
import { lookUp, parseIni, parseLut } from '../src/ac/text.ts';
import { helpFor, wildest } from '../src/game/help.ts';
import { CarPhysics, STEP } from '../src/game/physics.ts';
import { flat, launch, shape, slideOf, until } from './bench.ts';

const BASE: CarSpecs = { mass: 1300, power: 260e3, topSpeed: 70, drive: 'RWD', gears: 6, maxRpm: 7500, class: 'sports', frontWeight: 0.5, cgHeight: 0.5, grip: 1.3 };
const FILES: Record<string, string> = { 'cl.lut': '0|0.1\n10|0.3 ; steep', 'gh.lut': '0|1\n0.5|0.5', 'power.lut': '1000|100\n3000|200\n5000|200\n7000|100' };
const data = (more: Partial<Record<'suspension' | 'brakes' | 'aero' | 'engine' | 'tyre', string>> = {}): Data => ({
  suspension: parseIni(more.suspension ?? '[BASIC]\nWHEELBASE=2.6\n[ARB]\nFRONT=30000\nREAR=10000\n[FRONT]\nTRACK=1.5\nHUB_MASS=40\nSPRING_RATE=60000\nDAMP_BUMP=4000\nDAMP_REBOUND=6000\n[REAR]\nTRACK=1.5\nHUB_MASS=40\nSPRING_RATE=60000\nDAMP_BUMP=4000\nDAMP_REBOUND=6000'),
  brakes: parseIni(more.brakes ?? '[DATA]\nMAX_TORQUE=2500'), engine: parseIni(more.engine ?? '[HEADER]\nPOWER_CURVE=power.lut'),
  aero: parseIni(more.aero ?? '[WING_0]\nCHORD=1\nSPAN=2\nPOSITION=0,0,-1.3\nLUT_AOA_CL=cl.lut\nLUT_GH_CL=gh.lut\nCL_GAIN=1\nANGLE=5\n[WING_1]\nCHORD=1\nSPAN=2\nPOSITION=0,-0.5,1.3\nLUT_AOA_CL=cl.lut\nLUT_GH_CL=gh.lut\nCL_GAIN=0.5'),
  tyre: parseIni(more.tyre ?? '[T]\nLS_EXPY=0.8\nFALLOFF_LEVEL=0.9\nFZ0=3188\nRADIUS=0.33').T, table: async (n) => FILES[n],
});

describe("a mod's chassis", () => {
  it('reads tables', () => {
    const t = parseLut('; load|grip\r\n10|2\n0|1\nnonsense\n20|x\n');
    expect(t).toEqual([[0, 1], [10, 2]]);
    expect([-5, 5, 50].map((x) => lookUp(t, x))).toEqual([1, 1.5, 2]);
  });
  it('adds up wings, springs, bars, tyres and brakes', async () => {
    const c = await readChassis(data(), BASE);
    // The rear wing is half a metre up and gives half; the front one is on the ground.
    expect(c.aero![0]).toBeCloseTo(1.225 * (0.2 * 0.5 + 0.1 * 0.5));
    expect(c.aero![1]).toBeCloseTo(1 / 3);
    expect(c.rollFront).toBeCloseTo(0.3 * 0.5 + 0.7 * 0.6);
    expect(c.spring![0]).toBeCloseTo(Math.sqrt(60000 / 285));
    expect(c.spring![1]).toBeCloseTo(5000 / (2 * Math.sqrt(60000 * 285)));
    expect(c).toMatchObject({ loadGrip: 0.8, falloff: 0.9 });
    expect(c.grip).toBeCloseTo(1.3, 2);
    expect(c.brakes).toBeCloseTo(0.914, 2);
    expect(c.lean![0]).toBeGreaterThan(0.5); expect(c.lean![0]).toBeLessThan(3);
  });
  it('leaves out what is missing or cannot be true', async () => {
    expect(await readChassis(data({ suspension: '', brakes: '', aero: '', engine: '', tyre: '' }), BASE)).toEqual({});
    expect((await readChassis(data({ aero: '[WING_0]\nCHORD=1\nSPAN=2\nLUT_AOA_CL=gone.lut' }), BASE)).aero).toBeUndefined();
    expect((await readChassis(data({ aero: '[WING_0]\nCHORD=1\nSPAN=2\nLUT_AOA_CL=cl.lut\nCL_GAIN=-1' }), BASE)).aero![0]).toBe(0); // lifts
    const odd = await readChassis(data({ suspension: '[FRONT]\nSPRING_RATE=9e99\n[REAR]\nSPRING_RATE=1', tyre: '[T]\nLS_EXPY=7\nFALLOFF_LEVEL=-1\nFZ0=0\nRADIUS=900', brakes: '[DATA]\nMAX_TORQUE=1' }), BASE);
    expect(Object.keys(odd)).toEqual(['aero']);
  });
  it('reads the turbo, and power from the torque when nothing else gives it', async () => {
    const d = data({ engine: '[HEADER]\nPOWER_CURVE=power.lut\n[TURBO_0]\nMAX_BOOST=1\nWASTEGATE=1\nREFERENCE_RPM=5000\nGAMMA=2\nLAG_UP=0.994' });
    const { spool } = await readChassis(d, BASE);
    expect(spool!.slice(0, 2)).toEqual([5000, 2]); expect(spool![2]).toBeCloseTo(2, 1);
    expect((await readPower(d))!.map(([r, w]) => [r, +w.toFixed(2)])).toEqual([[1000, 0.05], [3000, 0.41], [5000, 1], [7000, 0.7]]);
    expect(await readPower(data({ engine: '[HEADER]\nPOWER_CURVE=gone.lut' }))).toBeUndefined();
  });
});

const known = (more: Partial<CarSpecs> = {}): CarSpecs => ({ ...BASE, rollFront: 0.52, loadGrip: 0.85, falloff: 0.9, spring: [13, 0.7], aero: [0.3, 0.45], lean: [3, 1.4], brakes: 0.92, ...more });
const box = shape(2.6), ground = flat(), DEG = 180 / Math.PI;
const make = (c: CarSpecs) => { const car = new CarPhysics(box, c, ground, null, helpFor(box, c)); car.place(new THREE.Vector3(), 0); return car; };
/** How much further the front tyres are turned than the rear ones in a steady corner, degrees. */
const wide = (c: CarSpecs) => { const p = make(c); launch(p, 27.8); until(p, { steer: 1 }, () => false, 3, () => p.velocity.setLength(27.8)); return ((p.angles[0]! + p.angles[1]! - p.angles[2]! - p.angles[3]!) / 2) * DEG; };
const corner = (c: CarSpecs, v: number) => { const p = make(c), was = new THREE.Vector3(); let g = 0, n = 0, t = 0; launch(p, v); until(p, { steer: 1 }, () => false, 4, () => { t += STEP; if (t > 3) { g += (was.angleTo(p.velocity) * v) / STEP / 9.81; n++; } was.copy(p.velocity.setLength(v)); }); return g / n; };

describe('cars that drive like themselves', () => {
  it('push wide or turn in as their bars and weight say, and hold on at speed as their wings do', () => {
    expect(wide(known({ rollFront: 0.65, frontWeight: 0.57 }))).toBeGreaterThan(wide(known({ rollFront: 0.4 })) + 1.5);
    const gain = (down: number) => corner(known({ aero: [down, 0.45] }), 50) - corner(known({ aero: [down, 0.45] }), 20);
    expect(gain(1.4)).toBeGreaterThan(gain(0) + 0.15);
  });
  it('leave racing cars near each other, and cars without data exactly as they were', () => {
    const gt = (more: Partial<CarSpecs>) => known({ class: 'gt', power: 395e3, topSpeed: 78, grip: 1.55, ...more }), plain: CarSpecs = { ...BASE, class: 'gt', power: 395e3, topSpeed: 78, grip: 1.55 };
    for (const c of [gt({ aero: [9, 0.9], rollFront: 0.9, loadGrip: 0.6 }), gt({ aero: [0, 0], rollFront: 0.1, loadGrip: 1, spring: [50, 3] })]) for (const v of [22, 50]) expect(Math.abs(corner(c, v) / corner(plain, v) - 1), `${v}`).toBeLessThan(0.08);
    expect(helpFor(box, BASE)).toBe(1);
    expect(handlingOf(BASE, 2.6)).toMatchObject({ lean: [1, 1], known: false, brakes: 0.92 });
  });
  it('get less help than unknown ones, but as much as it takes to stay easy', () => {
    expect(helpFor(box, known())).toBe(0.35);
    const nasty = known({ frontWeight: 0.36, cgHeight: 0.7, yawInertia: 1.5, rollFront: 0.38, loadGrip: 0.72, falloff: 0.72, spring: [7, 0.4], aero: [1.4, 0.7], grip: 1.5 });
    expect(helpFor(box, nasty)).toBeGreaterThan(0.35);
  });
  it('never spin on keys or a stick, however odd the mod', { timeout: 30_000 }, () => {
    let seed = 11;
    const any = (lo: number, hi: number) => lo + ((hi - lo) * (seed = (seed * 16807) % 2147483647)) / 2147483647;
    for (let i = 0; i < 25; i++) {
      const c = known({ mass: any(700, 2000), drive: (['RWD', 'FWD', 'AWD'] as const)[i % 3]!, class: (['sports', 'road', 'gt', 'formula'] as const)[i % 4]!, grip: any(0.9, 1.7), frontWeight: any(0.36, 0.66), cgHeight: any(0.25, 0.7), rollFront: any(0, 1), loadGrip: any(0.6, 1), falloff: any(0.5, 1), spring: [any(5, 40), any(0.1, 3)], aero: [any(0, 5), any(0, 1)], brakes: any(0.3, 3) });
      expect(wildest(box, c, helpFor(box, c)), JSON.stringify(c)).toBeLessThan(35);
    }
  });
  it('still keep a slide and its speed where they are set up for it', () => {
    const c = known({ power: 300e3, falloff: 0.96 }), setup = { diff: 0.9, lock: 50 }, p = new CarPhysics(box, c, ground, setup, helpFor(box, c, setup));
    p.place(new THREE.Vector3(), 0); launch(p, 22);
    until(p, { steer: 1, throttle: 1, handbrake: true }, () => false, 0.5);
    until(p, { steer: 0.5, throttle: 1 }, () => false, 6);
    expect(Math.abs(slideOf(p)) * DEG).toBeGreaterThan(14);
    expect(p.velocity.length()).toBeGreaterThan(18);
  });
});
