import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Mip } from '../src/ac/dds.ts';
import { grainOf, groundShader, patches } from '../src/ac/ground.ts';
import type { Kn5, Kn5Material } from '../src/ac/kn5.ts';
import { buildMaterial, TextureBank } from '../src/ac/materials.ts';
import { groundOf, growing } from '../src/ac/surface.ts';
import { loadTrack, type Track } from '../src/ac/track.ts';
import { hasBand, Turf } from '../src/ac/turf.ts';
import { buildBuiltinTrack } from '../src/builtin.ts';
import { racingPath } from '../src/game/racing-line.ts';
import { layRubber, PathFinder, wearOf } from '../src/game/rubber.ts';
import { dds, gpu, limits } from './helpers.ts';

const GREEN: [number, number, number] = [0.1, 0.17, 0.05], BROWN: [number, number, number] = [0.25, 0.17, 0.1], GREY: [number, number, number] = [0.2, 0.2, 0.2];
const CAR = { grip: 1.35, downforce: 0.0012, topSpeed: 75, brakes: 1 };
const mip = (size: number, px: (u: number, v: number) => number[]): Mip => ({ width: size, height: size, data: dds(size, px).slice(128) });

describe('kinds of ground', () => {
  it('go by name, and by colour where the name is vague', () => {
    expect(groundOf('grass_01 g.dds', false, BROWN)).toBe('grass'); // gone dry
    expect(groundOf('rasen', false, null)).toBe('grass');
    expect(groundOf('gravel_trap', false, GREEN)).toBe('loose');
    expect(groundOf('grass_dirt', false, GREEN)).toBe('grass');
    expect(groundOf('grass_dirt', false, BROWN)).toBe('loose');
    expect(groundOf('terrain', false, GREEN)).toBe('grass');
    expect(groundOf('terrain', false, BROWN)).toBe('loose');
    expect(groundOf('house', false, GREEN)).toBeNull();
  });
  it('believe the collision mesh about odd names, unless they are plainly something else', () => {
    expect(groundOf('mat_12', false, GREEN)).toBeNull();
    expect(groundOf('mat_12', true, GREEN)).toBe('grass');
    expect(groundOf('mat_12', true, GREY)).toBeNull();
    for (const n of ['kerb_green', 'pitwall', 'armco']) expect(groundOf(n, true, GREEN), n).toBeNull();
  });
  it('tell grass from roads by colour', () => {
    expect(growing(...GREEN)).toBe(true);
    expect(growing(0.3, 0.29, 0.12)).toBe(true); // dry
    expect(growing(...GREY)).toBe(false);
    expect(growing(...BROWN)).toBe(false);
  });
});

describe('detail pictures', () => {
  it('leave the brightness and the lie of the ground alone on average, and are the same every time', () => {
    for (const t of [patches(), grainOf('grass'), grainOf('loose'), grainOf('paved')]) {
      const d = (t.image as { data: Uint8Array }).data, sum = [0, 0, 0, 0];
      for (let i = 0; i < d.length; i++) sum[i % 4]! += d[i]! / (d.length / 4);
      for (const k of [0, 1, 2]) expect(Math.abs(sum[k]! - 127.5)).toBeLessThan(2);
      expect(t.wrapS).toBe(THREE.RepeatWrapping);
      expect(t.generateMipmaps).toBe(true); // or it would shimmer
    }
    expect(grainOf('paved')).toBe(grainOf('paved'));
  });
});

describe('ground materials', () => {
  const src = (name: string, more: Partial<Kn5Material> = {}): Kn5Material => ({ name, shader: 'ksPerPixel', blend: 0, alphaTested: false, props: {}, ...more, samplers: { txDiffuse: 'c.dds', ...more.samplers } });
  const make = (m: Kn5Material, shading: 0 | 1 | 2, px = [92, 118, 58, 255], driven = false) =>
    buildMaterial({ materials: [m] } as unknown as Kn5, 0, new TextureBank(async () => dds(16, () => px), gpu, { maxSize: 64, anisotropy: 1, shading }), 'track', false, driven);
  const key = async (...a: Parameters<typeof make>) => (await make(...a)).customProgramCacheKey();
  it('stay as they were on Low', async () => {
    const plain = new THREE.MeshLambertMaterial().customProgramCacheKey();
    for (const n of ['grass', 'asphalt', 'gravel']) { expect(await key(src(n), 0)).toBe(plain); expect((await make(src(n), 0)).userData.turf).toBeUndefined(); }
  });
  it('have a shader of their own per kind, and walls none', async () => {
    const [grass, road, gravel, wall] = await Promise.all([key(src('grass'), 1), key(src('asphalt'), 1), key(src('gravel'), 1), key(src('house'), 1)]);
    expect([grass, road, gravel].map((k) => /ground-(\w+)/.exec(k)?.[1])).toEqual(['grass', 'paved', 'loose']);
    expect(wall).not.toContain('ground-');
    expect(await key(src('grass'), 2)).toBe(grass);
    expect(await key(src('mat_12'), 1, undefined, true)).toBe(grass);
  });
  it('show less of our detail where the mod has its own', async () => {
    const much = async (m: Kn5Material) => {
      const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: '#include <common>', fragmentShader: '#include <common>\n#include <map_fragment>\n#include <color_fragment>' };
      (await make(m, 2)).onBeforeCompile(shader as never, null as never);
      return (shader.uniforms.gMuch!.value as THREE.Vector2).x;
    };
    expect(await much(src('asphalt', { props: { useDetail: 1 }, samplers: { txDetail: 'd.dds' } }))).toBeLessThan(await much(src('asphalt')) * 0.6);
  });
  it('find every place of the shader they edit', () => {
    for (const [kind, lib] of [['grass', 'lambert'], ['loose', 'lambert'], ['paved', 'standard']] as const) {
      const { vertexShader, fragmentShader } = THREE.ShaderLib[lib], shader = { uniforms: {}, vertexShader, fragmentShader };
      groundShader(kind, { colour: 1, lean: 1, rubber: 1 })(shader as never);
      expect(shader.vertexShader).toContain('vGround = ');
      for (const part of ['gDetail', 'gLean *=', 'normal = normalize(normal - mat3(viewMatrix)']) expect(shader.fragmentShader).toContain(part);
      if (lib === 'standard') expect(shader.fragmentShader).toContain('roughnessFactor + gGloss');
    }
  });
});

describe('colour of blades', () => {
  const c = new THREE.Color(), srgb = (r: number, g: number, b: number) => new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
  it('is that of the texture, darkened like its material', () => {
    const want = srgb(80, 120, 50);
    new Turf(mip(16, () => [80, 120, 50, 255]), null, 0.5).at(0.3, 7.6, c);
    for (const k of ['r', 'g', 'b'] as const) expect(c[k]).toBeCloseTo(want[k] * 0.5, 4);
  });
  it('follows places in the picture, wherever the texture repeats', () => {
    const t = new Turf(mip(16, (u) => (u < 0.5 ? [60, 120, 40, 255] : [130, 130, 60, 255])), null, 1), a = t.at(0.1, 0, c).r, b = t.at(0.9, 0, c).r;
    expect(b).toBeGreaterThan(a * 1.5);
    expect(t.at(-2.9, 5, c).r).toBeCloseTo(a);
  });
  it('includes detail layers, chosen by the mask', () => {
    const t = new Turf(mip(8, () => [128, 128, 128, 255]), null, 1, mip(8, (u) => (u < 0.5 ? [255, 0, 0, 255] : [0, 255, 0, 255])), [mip(8, () => [40, 128, 20, 255]), mip(8, () => [128, 80, 40, 255])], 2);
    t.at(0.1, 0, c); expect(c.g).toBeGreaterThan(c.r * 3);
    t.at(0.9, 0, c); expect(c.r).toBeGreaterThan(c.g * 2);
  });
  it('leaves out the roads in a picture of a whole valley', () => {
    const t = new Turf(mip(64, (u) => (u < 0.1 ? [150, 150, 152, 255] : [80, 120, 50, 255])), null, 1);
    expect(t.grows(t.at(0.05, 0.5, c))).toBe(false);
    expect(t.grows(t.at(0.5, 0.5, c))).toBe(true);
  });
  it('has something to go by until the GPU has read the texture', () => {
    const map = new THREE.Texture(), t = new Turf(null, map, 1);
    expect(t.unread).toBe(map);
    expect(growing(...(t.at(0, 0, c).toArray() as [number, number, number]))).toBe(true);
    t.fill(mip(8, () => [200, 190, 90, 255]));
    expect(t.unread).toBeNull();
    expect(t.at(0, 0, c).r).toBeGreaterThan(0.4);
  });
});

describe('rubber on the racing line', () => {
  let track: Track;
  beforeAll(async () => { track = await loadTrack(buildBuiltinTrack(), '', gpu, { ...limits, shading: 1 }, () => {}); });
  it('is told from pictures that have it already', () => {
    const noise = (u: number, v: number) => Math.sin(u * 997 + v * 1311) * 12;
    expect(hasBand(mip(64, (u, v) => [90, 90, 90].map((x) => x + noise(u, v) - 20 * Math.exp(-(((u - 0.5) * 5) ** 2)))))).toBe(true);
    expect(hasBand(mip(64, (u, v) => [90, 90, 90].map((x) => x + noise(u, v) - 20 * Math.exp(-(((v - 0.5) * 5) ** 2)))))).toBe(true);
    expect(hasBand(mip(64, (u, v) => [90, 90, 90].map((x) => x + noise(u, v))))).toBe(false);
    expect(hasBand(mip(64, (u, v) => [90, 90, 90].map((x) => x + 20 * Math.sin(u * 6.28) * Math.sin(v * 6.28))))).toBe(false); // patchy
    expect(hasBand(mip(64, (u, v) => (Math.abs(u - 0.05) < 0.02 ? [230, 230, 230] : [90, 90, 90]).map((x) => x + noise(u, v))))).toBe(false); // only a white line
  });
  it('is thickest where cars brake', () => {
    const p = racingPath(track.spline!, CAR, track.collider), w = wearOf(p), slowing = [...w].filter((_, i) => p.limit[i]! > p.limit[(i + 4) % w.length]! + 1.5), flat = [...w].filter((_, i) => p.limit[i]! > 80);
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    expect(Math.min(...w)).toBeGreaterThan(0.2);
    expect(Math.max(...w)).toBeLessThanOrEqual(1.0001);
    expect(mean(slowing)).toBeGreaterThan(mean(flat) * 1.5);
  });
  it('finds sides and distances along a path', () => {
    const p = racingPath(track.spline!, CAR), f = new PathFinder(p), out = { side: 0, at: 0 }, i = 40;
    const dx = p.x[i + 1]! - p.x[i - 1]!, dz = p.z[i + 1]! - p.z[i - 1]!, l = Math.hypot(dx, dz);
    expect(f.find(p.x[i]! + (dz / l) * 5, p.y[i]!, p.z[i]! - (dx / l) * 5, out)).toBeGreaterThan(-1);
    expect(out.side).toBeCloseTo(5, 0); // to the left
    expect(out.at).toBeCloseTo(p.at[i]!, 0);
    expect(f.find(p.x[i]!, p.y[i]! + 9, p.z[i]!, out)).toBe(-1); // a bridge
    expect(f.find(9999, 0, 9999, out)).toBe(-1);
  });
  it('goes on paved meshes only, and nowhere without a line', () => {
    const parts = track.group.children as THREE.Mesh<THREE.BufferGeometry, THREE.Material>[], marked = () => parts.filter((m) => m.geometry.hasAttribute('line')).map((m) => m.material.name);
    layRubber({ ...track, spline: null });
    expect(marked()).toEqual([]);
    layRubber(track);
    expect(new Set(marked())).toEqual(new Set(['road']));
    const line = parts.find((m) => m.material.name === 'road')!.geometry.getAttribute('line');
    for (let i = 0; i < line.count; i++) { expect(Math.abs(line.getX(i))).toBeLessThan(13.1); expect(line.getZ(i)).toBeGreaterThan(0); expect(Math.abs(line.getW(i))).toBeLessThan(1); }
  });
});

describe('layered ground', () => {
  const colour = async (props: Record<string, number>) => {
    const m = { name: 'grass', shader: 'ksMultilayer_fresnel_nm', blend: 0, alphaTested: false, props, samplers: { txDiffuse: 'grass.dds', txMask: 'mask.dds', txDetailR: 'grain.dds' } };
    const files: Record<string, [number, number, number, number]> = { 'grass.dds': [90, 110, 50, 255], 'mask.dds': [255, 0, 0, 0], 'grain.dds': [70, 70, 70, 255] };
    const made = await buildMaterial({ materials: [m] } as unknown as Kn5, 0, new TextureBank(async (n) => dds(16, () => files[n]!), gpu, { maxSize: 64, anisotropy: 1, shading: 2 }), 'track', false);
    return (made.userData.turf as Turf).at(0, 0, new THREE.Color()).g;
  };
  it('with dark detail is as bright as the light it asks for', async () => {
    const usual = await colour({ ksAmbient: 0.4, ksDiffuse: 0.4 }), dark = await colour({ ksAmbient: 1.5, ksDiffuse: 0.5 });
    expect(dark / usual).toBeGreaterThan(4);
    expect(await colour({ ksAmbient: 9, ksDiffuse: 9 }) / dark).toBeLessThan(2); // within reason
  });
});
