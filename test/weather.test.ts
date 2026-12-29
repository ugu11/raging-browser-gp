import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TIMES, WEATHERS, outlookOf, type Outlook } from '../shared/protocol.ts';
import type { Surface } from '../src/ac/collider.ts';
import { greens } from '../src/ac/foliage.ts';
import type { Kn5, Kn5Material } from '../src/ac/kn5.ts';
import { buildMaterial, TextureBank } from '../src/ac/materials.ts';
import { skyShader } from '../src/ac/shade.ts';
import { Skylight } from '../src/ac/skylight.ts';
import { dress, plain, wet, wetShader } from '../src/ac/wet.ts';
import { conditionsOf } from '../src/game/conditions.ts';
import { Dust, LEVELS, stirred, Trail } from '../src/game/dust.ts';
import { CALM, DROPS, Rain } from '../src/game/rain.ts';
import { layWater } from '../src/game/rubber.ts';
import { squash, Stage } from '../src/game/stage.ts';
import { CARS, flat, spawn } from './bench.ts';
import { dds, gpu } from './helpers.ts';

const ALL: Outlook[] = TIMES.flatMap((time) => WEATHERS.map((weather) => ({ time, weather })));
const ROAD: Surface = { kind: 'road', grip: 1, drag: 0 }, GRAVEL: Surface = { kind: 'sand', grip: 0.55, drag: 0.9, valid: false };
afterEach(() => { wet.value.set(0, 0, 0); greens.value.set(1, 1, 1, 1); vi.unstubAllGlobals(); });

describe('time of day and weather', () => {
  it('leave a clear day as it always was', () => {
    expect(conditionsOf({ time: 'day', weather: 'clear' })).toEqual({
      sun: [0.62, 0.55, 0.42], rays: [0.62, 0.55, 0.42], sunColour: 0xffe2b8, sunPower: 4.3, soft: 1.5, above: 0xbcd6f5, below: 0x6b6450, fill: 1.65,
      horizon: 0xd3d6d2, zenith: 0x2f6bb5, glow: [1, 0.8, 0.52], halo: [0.4, 0.14], flare: [1, 0.85, 0.6], disc: 6, cover: [0.46, 0.78, 0, 1], cloudLit: [1.02, 1, 0.97], cloudDark: [0.62, 0.67, 0.74],
      sight: Infinity, exposure: 1.04, mirror: 0.6, floor: 0x4c4f4e, greens: [1, 1, 1, 1], wet: 0, rain: 0, wind: 1,
    });
    expect(squash(new THREE.Vector3(0.62, 0.55, 0.42).normalize())).toBe(1); // the same shadow maps too
  });
  it.each(ALL)('are complete for $time and $weather', (o) => {
    const c = conditionsOf(o), up = new THREE.Vector3(...c.rays).normalize().y;
    for (const v of Object.values(c).flat()) expect(v).toBeGreaterThanOrEqual(0);
    expect([c.wet, c.rain]).toEqual(o.weather === 'rain' ? [1, 1] : [0, 0]);
    expect(c.disc > 0).toBe(o.weather === 'clear');
    // Low enough for an evening, high enough for the ground to stay within the 520 metres that the shadow map is deep.
    expect(up).toBeGreaterThan(0.15);
    expect(260 + (90 * squash(new THREE.Vector3(0, up, 0))) / up).toBeLessThan(520);
    expect(800 + (340 * squash(new THREE.Vector3(0, up, 0))) / up).toBeLessThan(1600);
    // Dark is not hard to see in.
    expect(c.fill * c.exposure).toBeGreaterThan(1.6);
  });
  it('are a clear day wherever something is missing or odd', () => {
    for (const v of [undefined, null, 3, 'rain', {}, { time: 'night', weather: ['rain'] }]) expect(outlookOf(v)).toEqual({ time: 'day', weather: 'clear' });
    expect(outlookOf({ time: 'sunset', weather: 'hail' })).toEqual({ time: 'sunset', weather: 'clear' });
    expect(outlookOf({ time: 'sunset', weather: 'rain', laps: 3 })).toEqual({ time: 'sunset', weather: 'rain' });
  });
});

describe('wet surfaces', () => {
  const src = (name: string, more: Partial<Kn5Material> = {}): Kn5Material => ({ name, shader: 'ksPerPixel', blend: 0, alphaTested: false, props: {}, samplers: { txDiffuse: 'c.dds' }, ...more });
  const make = (m: Kn5Material, shading: 0 | 1 | 2, use: 'track' | 'car' = 'track') => buildMaterial({ materials: [m] } as unknown as Kn5, 0, new TextureBank(async () => dds(16, () => [128, 128, 128, 255]), gpu, { maxSize: 64, anisotropy: 1, shading }), use, false);
  it('need the same shader whatever the weather, and none of their own on Low', async () => {
    for (const shading of [1, 2] as const) {
      expect((await make(src('house'), shading)).customProgramCacheKey()).toContain('|wet');
      expect((await make(src('asphalt'), shading)).customProgramCacheKey()).not.toContain('|wet'); // roads do it themselves
      expect((await make(src('paint'), shading, 'car')).customProgramCacheKey()).not.toContain('|wet');
      const dry = (await make(src('asphalt'), shading)).customProgramCacheKey();
      wet.value.x = 1;
      expect((await make(src('asphalt'), shading)).customProgramCacheKey()).toBe(dry);
      wet.value.x = 0;
    }
    expect((await make(src('house'), 0)).customProgramCacheKey()).not.toContain('wet');
  });
  it('find every place of the shader they edit', () => {
    for (const lib of ['lambert', 'physical'] as const) {
      const { vertexShader, fragmentShader } = THREE.ShaderLib[lib], shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader, fragmentShader };
      skyShader(shader); wetShader(shader);
      for (const part of ['uniform vec3 wet;', 'soaked = wet.x * rainedOn(', 'fogColor * soaked']) expect(shader.fragmentShader).toContain(part);
      expect(shader.fragmentShader.includes('min(roughnessFactor, 0.34)')).toBe(lib === 'physical');
      expect(shader.uniforms.wet).toBe(wet);
    }
  });
  it('are darker on Low, roads most of all, and come back exactly', () => {
    const part = (kind: 'paved' | 'grass' | null) => { const m = new THREE.MeshLambertMaterial({ color: 0x808080 }); plain(m, kind); return new THREE.Mesh(new THREE.BufferGeometry(), m); };
    const [road, grass, wall] = [part('paved'), part('grass'), part(null)], g = new THREE.Group().add(road, grass, wall), was = road.material.color.clone();
    wet.value.x = 1; dress(g); dress(g);
    expect(road.material.color.g).toBeCloseTo(was.g * 0.66);
    expect(wall.material.color.g).toBeCloseTo(was.g * 0.75);
    wet.value.x = 0; dress(g);
    for (const m of [road, grass, wall]) for (const k of ['r', 'g', 'b'] as const) expect(m.material.color[k]).toBeCloseTo(was[k], 6);
  });
  it('hold water in dips and not on crests, with or without a racing line', () => {
    const geometry = new THREE.PlaneGeometry(40, 120, 10, 30).rotateX(-Math.PI / 2), pos = geometry.getAttribute('position'), m = new THREE.MeshStandardMaterial();
    for (let i = 0; i < pos.count; i++) pos.setY(i, -0.3 * Math.cos((pos.getZ(i) / 60) * Math.PI)); // lowest in the middle, highest at the ends
    m.userData.paved = true;
    layWater({ group: new THREE.Group().add(new THREE.Mesh(geometry, m)) });
    const low = geometry.getAttribute('low'), at = (z: number) => { let sum = 0, n = 0; for (let i = 0; i < pos.count; i++) if (Math.abs(pos.getZ(i) - z) < 3) { sum += low.getX(i); n++; } return sum / n; };
    expect(at(0)).toBeGreaterThan(0.02);
    expect(at(56)).toBeLessThan(-0.005);
  });
  it('copes with roads so steep that one square holds many heights', () => {
    const ys = [0, ...Array(5).fill(2.9), ...Array(20).fill(5.2)], g = new THREE.BufferGeometry(), m = new THREE.MeshLambertMaterial();
    g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(ys.flatMap((y) => [1, y, 1])), 3));
    m.userData.paved = true;
    layWater({ group: new THREE.Group().add(new THREE.Mesh(g, m)) });
    expect([...g.getAttribute('low').array].every(Number.isFinite)).toBe(true);
  });
});

describe('rain', () => {
  const camera = new THREE.PerspectiveCamera(), rainy = conditionsOf({ time: 'day', weather: 'rain' }), size = new THREE.Vector4(1, 1.3, -2, 2);
  const fall = (r: Rain, quality: 'low' | 'medium' | 'high', calm = false, c = rainy, dt = 1 / 60) => { vi.stubGlobal('innerHeight', 720); r.update(camera, new THREE.Vector3(0, 0, 60), c, quality, calm, new THREE.Matrix4(), size, dt); return r.mesh.visible ? r.mesh.geometry.instanceCount : 0; };
  it('falls only when it rains, less of it on Low, with reduced motion and where frames run long', () => {
    const r = new Rain();
    for (const o of ALL) expect(fall(r, 'high', false, conditionsOf(o)) > 0).toBe(o.weather === 'rain');
    expect([fall(r, 'low'), fall(r, 'medium'), fall(r, 'high')]).toEqual([DROPS.low, DROPS.medium, DROPS.high]);
    expect(DROPS.low).toBeLessThanOrEqual(400);
    expect(DROPS.high).toBeLessThanOrEqual(3000);
    expect(fall(r, 'high', true)).toBe(Math.round(DROPS.high * CALM));
    r.share = 0.35;
    expect(fall(r, 'high')).toBe(Math.round(DROPS.high * 0.35));
  });
  it('keeps its numbers small over a long race', () => {
    const r = new Rain();
    for (let i = 0; i < 2000; i++) fall(r, 'low', false, rainy, 5);
    expect((r.mesh.material.uniforms.fallen!.value as THREE.Vector3).length()).toBeLessThan(50);
  });
  it('does not get under a bridge, but onto it', () => {
    const box = (y: number, w: number, h: number, d: number) => { const g = new THREE.BoxGeometry(w, h, d).translate(0, y + h / 2, 0); g.computeBoundingSphere(); return new THREE.Mesh(g, new THREE.MeshLambertMaterial()); };
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200).rotateX(-Math.PI / 2), new THREE.MeshLambertMaterial()); ground.geometry.computeBoundingSphere();
    const s = new Skylight({ group: new THREE.Group().add(ground, box(5.4, 60, 1, 12)), spline: null, spawns: [{ position: new THREE.Vector3(), heading: 0 }] });
    while (s.work(1000));
    expect(s.rained(0, 1, 0)).toBeLessThan(0.2);
    expect(s.rained(0, 7.5, 0)).toBeGreaterThan(0.9);
    expect(s.rained(0, 1, 30)).toBeGreaterThan(0.95);
    expect(s.rained(5000, 1, 0)).toBe(1); // nothing is known there
  });
});

describe('spray', () => {
  it('comes from fast wheels on hard ground, and wet loose ground gives no dust', () => {
    expect(stirred(ROAD, 0, 0, 60, 3, 1)).toBeGreaterThan(0.95);
    expect(stirred(ROAD, 1, 1, 5, 3, 1)).toBe(0); // too slow, and no smoke either
    expect(stirred(ROAD, 0, 0, 60, 0, 1)).toBe(0); // in the air
    expect(stirred(ROAD, 0, 0, 60, 3)).toBe(0); // dry
    expect(stirred(GRAVEL, 1, 1, 30, 3, 1)).toBe(0);
    expect(stirred(GRAVEL, 1, 1, 30, 3)).toBeGreaterThan(0.5);
  });
  it('keeps within the budget with a full grid, and thins out with the rain', () => {
    const { collider, shape } = spawn(CARS.gt!, flat(ROAD)), laid: number[] = [];
    for (const share of [1, 0.35]) {
      const dust = new Dust(), eye = new THREE.Vector3(), cars = Array.from({ length: 11 }, (_, i) => ({ position: new THREE.Vector3(i * 4 - 20, 0.02, 0), rotation: new THREE.Quaternion(), velocity: new THREE.Vector3(0, 0, 40), ahead: { shape }, state: { sliding: false, throttle: true }, trail: new Trail() }));
      dust.wetness = () => 1;
      for (let t = 0; t < 180; t++) {
        dust.begin('high', 1 / 60, false, share);
        for (const c of cars) { c.position.z += 40 / 60; dust.rival(c, collider, eye); }
        dust.end();
        expect(dust.alive).toBeLessThanOrEqual(LEVELS.high.max);
      }
      laid.push(dust.laid);
    }
    expect(laid[0]).toBeGreaterThan(100);
    expect(laid[1]).toBeLessThan(laid[0]!);
  });
});

describe('what was chosen', () => {
  it('is kept with the settings, and nonsense in them is a clear day', async () => {
    const kept: Record<string, string> = { rbgp: '{"name":"Ana","time":"sunset","weather":"rain"}' }, none = () => ({ matches: false });
    vi.stubGlobal('matchMedia', none); vi.stubGlobal('localStorage', { getItem: (k: string) => kept[k] ?? null });
    const { load } = await import('../src/ui/app.ts');
    expect(load()).toMatchObject({ name: 'Ana', time: 'sunset', weather: 'rain' });
    kept.rbgp = '{"name":"Bo","weather":"fog"}';
    expect(load()).toMatchObject({ name: 'Bo', time: 'day', weather: 'clear' });
    delete kept.rbgp;
    expect(load()).toMatchObject({ time: 'day', weather: 'clear' });
  });
});

describe('the frame-rate governor', () => {
  it('thins rain first, then grass, then resolution, and brings them back the other way round', () => {
    vi.stubGlobal('document', { hidden: false });
    const rain = { share: 1 }, grass = { share: 1 }, s = Object.assign(Object.create(Stage.prototype), { rain, grass, scale: 1, slow: 0, fast: 0, holdUntil: 0, frame: 1 / 60, postOn: true }) as { govern(dt: number, now: number): void; scale: number };
    const seen: string[] = [];
    let now = 0;
    const run = (dt: number, seconds: number) => { for (let t = 0; t < seconds; t += dt) { s.govern(dt, (now += dt * 1000)); const v = `${rain.share} ${grass.share} ${s.scale.toFixed(1)}`; if (seen.at(-1) !== v) seen.push(v); } };
    run(1 / 40, 5);
    expect(seen.slice(0, 5)).toEqual(['1 1 1.0', '0.35 1 1.0', '0.35 0.5 1.0', '0.35 0 1.0', '0.35 0 0.9']);
    run(1 / 60, 120);
    expect(seen.at(-1)).toBe('1 1 1.0');
    expect(seen.at(-2)).toBe('0.35 1 1.0');
  });
});
