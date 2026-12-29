import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { decodeBlocks, halve, parseDds, sampleTexels } from '../src/ac/dds.ts';
import type { Kn5, Kn5Material } from '../src/ac/kn5.ts';
import { buildMaterial, TextureBank } from '../src/ac/materials.ts';
import { finishOf, judgeNormals, mapsOf, pavedRoughness, reliefOf } from '../src/ac/surface.ts';
import { dds, gpu, relief } from './helpers.ts';

const mat = (o: Partial<Kn5Material> = {}): Kn5Material => ({ name: 'wall', shader: 'ksPerPixelNM', blend: 0, alphaTested: false, props: {}, ...o, samplers: { txDiffuse: 'wall.dds', ...o.samplers } });
const grey = () => dds(16, () => [128, 128, 128, 255]);
/** Builds a material and tells which textures it asked for. */
async function build(m: Kn5Material, use: 'track' | 'car', shading: 0 | 1 | 2, files: Record<string, Uint8Array> = {}) {
  const asked: string[] = [], bank = new TextureBank(async (n) => { asked.push(n); return files[n] ?? grey(); }, gpu, { maxSize: 64, anisotropy: 1, shading });
  return { asked, bank, made: await buildMaterial({ materials: [m] } as unknown as Kn5, 0, bank, use, false) as THREE.MeshPhysicalMaterial };
}
const NM = { txNormal: 'wall_nm.dds' };

describe('normal maps', () => {
  const layers = (m: Partial<Kn5Material>, use: 'track' | 'car' = 'track', shading = 2) => reliefOf(mat(m), use, shading).map((l) => [l.name, l.uv, l.strength]);
  it('are found under the names each kind of shader uses', () => {
    expect(layers({ samplers: NM })).toEqual([['wall_nm.dds', 1, 1]]);
    expect(layers({ shader: 'ksPerPixelNM_UVMult', props: { normalMult: 8 }, samplers: NM })).toEqual([['wall_nm.dds', 8, 1]]);
    expect(layers({ shader: 'ksPerPixelMultiMap_NMDetail', props: { useDetail: 1, detailUVMultiplier: 30, detailNormalBlend: 0.4 }, samplers: { ...NM, txNormalDetail: 'grain.dds' } })).toEqual([['wall_nm.dds', 1, 1], ['grain.dds', 30, 0.4]]);
    expect(layers({ shader: 'ksPerPixelMultiMap_NMDetail', props: { detailUVMultiplier: 30 }, samplers: { txNormalDetail: 'grain.dds' } })).toEqual([]);
    expect(layers({ shader: 'ksMultilayer_fresnel_nm', props: { detailNMMult: 50 }, samplers: { txDetailNM: 'tar_nm.dds' } })).toEqual([['tar_nm.dds', 50, 1]]);
  });
  it('are left alone where they mean something else', () => {
    expect(layers({ samplers: { txNormal: 'WALL.dds' } })).toEqual([]); // the colour picture again
    expect(layers({ props: { nmObjectSpace: 1 }, samplers: NM })).toEqual([]);
    expect(layers({ shader: 'ksMultilayer_objsp_nm4', samplers: NM })).toEqual([]);
    expect(layers({ shader: 'ksTree', samplers: NM })).toEqual([]);
    expect(layers({ shader: 'ksPerPixelNM_UVMult', props: { normalMult: NaN }, samplers: NM })).toEqual([['wall_nm.dds', 1, 1]]);
  });
  it('are off on Low, near the driver on Medium, everywhere on High', () => {
    expect(layers({ samplers: NM }, 'track', 0)).toEqual([]);
    expect(layers({ samplers: NM }, 'track', 1)).toHaveLength(1);
    expect(layers({ samplers: NM }, 'car', 1)).toEqual([]);
    const far = { name: 'hill', samplers: { ...NM, txDiffuse: 'hill.dds' } };
    expect(layers(far, 'track', 1)).toEqual([]);
    expect(layers(far)).toHaveLength(1);
  });
  it('are told from dummies and pictures', () => {
    const judge = (px: (u: number, v: number) => number[]) => judgeNormals(sampleTexels(parseDds(dds(32, px)).mips[0]!, 'rgba')!, false);
    const bump = (u: number, v: number) => relief(Math.sin(u * 40) * 0.4, Math.sin(v * 40) * 0.4);
    expect(judge(bump)).toBe('rg');
    expect(judge(() => [128, 128, 255, 255])).toBeNull();
    expect(judge(() => [255, 255, 255, 255])).toBeNull();
    expect(judge((u, v) => [40 + u * 90, 90 + v * 80, 40, 255])).toBeNull(); // grass
    expect(judge((u) => [120 + u * 20, 175 + u * 20, 240, 255])).toBeNull(); // sky
    expect(judge((u, v) => { const [x, y] = bump(u, v); return [255, y!, 255, x!]; })).toBe('ag');
    expect(judge((u, v) => { const [x, y] = bump(u, v); return [y!, y!, y!, x!]; })).toBe('ag');
    expect(judge((u) => [90 + u * 80, 90 + u * 80, 90 + u * 80, u > 0.5 ? 255 : 0])).toBeNull(); // a grey cut-out
  });
  it('keep to half size, get smaller versions, and use no colour conversion', async () => {
    const { made } = await build(mat({ samplers: NM }), 'track', 2, { 'wall_nm.dds': dds(128, (u, v) => relief(Math.sin(u * 40) * 0.4, Math.sin(v * 40) * 0.4)) });
    expect(made.normalMap).toMatchObject({ flipY: false, colorSpace: THREE.NoColorSpace, generateMipmaps: true });
    expect((made.normalMap!.image as { width: number }).width).toBe(32);
    expect(made.normalScale.toArray()).toEqual([1, 1]); // green stays as drawn; test/relief.mjs looks at the result
    for (const bad of [dds(1, () => [255, 0, 0, 255]), new Uint8Array(20)]) expect((await build(mat({ samplers: NM }), 'track', 2, { 'wall_nm.dds': bad })).made.normalMap).toBeNull();
  });
});

describe('block formats', () => {
  /** One 4 x 4 block of a two-channel texture. */
  const bc5 = (dxgi: number, block: number[]) => {
    const d = new Uint8Array(148 + 16), v = new DataView(d.buffer);
    d.set(new TextEncoder().encode('DDS ')); d.set(new TextEncoder().encode('DX10'), 84);
    v.setUint32(12, 4, true); v.setUint32(16, 4, true); v.setUint32(80, 4, true); v.setUint32(128, dxgi, true);
    d.set(block, 148);
    return parseDds(d);
  };
  it('decodes two-channel normals, signed ones too', () => {
    // First texel takes the second end point, the others the first.
    const plain = bc5(83, [200, 60, 1, 0, 0, 0, 0, 0, 100, 30, 0, 0, 0, 0, 0, 0]);
    expect([...decodeBlocks(plain.mips[0]!, 'bc5').slice(0, 8)]).toEqual([60, 100, 0, 255, 200, 100, 0, 255]);
    const signed = bc5(84, [72, 188, 1, 0, 0, 0, 0, 0, 228, 158, 0, 0, 0, 0, 0, 0]);
    expect([...decodeBlocks(signed.mips[0]!, 'bc5').slice(0, 8)]).toEqual([60, 100, 0, 255, 200, 100, 0, 255]);
  });
  it('halves by averaging, down to one texel', () => {
    const m = halve({ width: 2, height: 2, data: new Uint8Array([0, 0, 0, 0, 100, 0, 0, 0, 0, 40, 0, 0, 100, 40, 0, 200]) });
    expect([m.width, m.height, ...m.data]).toEqual([1, 1, 50, 20, 0, 50]);
    expect(halve({ width: 1, height: 2, data: new Uint8Array([0, 0, 0, 0, 10, 10, 10, 10]) }).data[0]).toBe(5);
  });
});

describe('finish of track surfaces', () => {
  const shiny = { ksSpecular: 0.8, ksSpecularEXP: 60 }, mirror = { fresnelMaxLevel: 0.6, fresnelC: 0.05 };
  const of = (name: string, props: Record<string, number> = {}, shader = 'ksPerPixel') => finishOf(mat({ name, shader, props, samplers: { txDiffuse: 'x.dds' } }));
  it('is matt unless the mod says otherwise', () => {
    for (const n of ['wall', 'concrete', 'armco', 'window', 'house']) { expect(of(n), n).toBeNull(); expect(of(n, { ksSpecular: 0.2, ksSpecularEXP: 10 }), n).toBeNull(); }
    expect(of('grass', { ...shiny, ...mirror }, 'ksPerPixelReflection')).toBeNull();
    expect(of('house', { fresnelMaxLevel: 1 })).toBeNull(); // not a reflecting shader
  });
  it('differs between metal, glass, kerbs and concrete', () => {
    const [metal, glass, kerb, concrete] = [of('armco', shiny)!, of('window', mirror, 'ksPerPixelReflection')!, of('kerb')!, of('concrete', shiny)!];
    expect(metal.metalness).toBeGreaterThan(0.3);
    expect(glass.roughness).toBeLessThan(metal.roughness);
    expect(metal.roughness).toBeLessThan(kerb.roughness);
    expect(kerb.roughness).toBeLessThan(concrete.roughness);
  });
  it('never becomes a mirror, whatever the numbers', () => {
    for (const v of [-5, 0, 1, 50, 1e9, NaN, Infinity]) for (const n of ['wall', 'steel', 'kerb', 'window', 'concrete']) {
      const props = { ksSpecular: v, ksSpecularEXP: v, fresnelMaxLevel: v, fresnelC: v }, f = of(n, props, 'ksPerPixelMultiMap');
      if (f) {
        for (const k of [f.roughness, f.metalness, f.shine, f.facing]) expect(k >= 0 && k <= 1, `${n} ${v}`).toBe(true);
        if (n !== 'window') expect(f.roughness).toBeGreaterThan(0.3);
        expect(f.facing).toBeLessThan(0.17);
      }
      const r = pavedRoughness(mat({ props }));
      expect(r >= 0.58 && r <= 0.74).toBe(true);
    }
  });
});

describe('building materials', () => {
  const props = { ksSpecular: 0.8, ksSpecularEXP: 60, fresnelMaxLevel: 0.5, useDetail: 1 };
  const full = mat({ shader: 'ksPerPixelMultiMap_NMDetail', props, samplers: { ...NM, txMaps: 'wall_map.dds', txNormalDetail: 'grain.dds' } });
  it('loads on Low exactly what it always did', async () => {
    for (const use of ['track', 'car'] as const) {
      const { asked, made } = await build(full, use, 0);
      expect(asked).toEqual(['wall.dds']);
      expect(made.type).toBe(use === 'track' ? 'MeshLambertMaterial' : 'MeshStandardMaterial');
      expect(made.normalMap).toBeNull();
    }
  });
  it('loads more only where it is used', async () => {
    expect((await build(full, 'track', 1)).asked).toEqual(['wall.dds', 'wall_nm.dds']);
    expect((await build(full, 'car', 1)).asked).toEqual(['wall.dds']);
    expect((await build(full, 'track', 2)).asked.sort()).toEqual(['grain.dds', 'wall.dds', 'wall_map.dds', 'wall_nm.dds']);
    // A matt surface has no shine to modulate.
    expect((await build(mat({ ...full, props: {} }), 'track', 2)).asked).toEqual(['wall.dds', 'wall_nm.dds']);
    expect(mapsOf(mat({ samplers: { txMaps: 'm.dds' } }), 2)).toBeUndefined(); // not a multimap shader
  });
  it('shares a texture between materials', async () => {
    const { bank, asked } = await build(mat({ samplers: NM }), 'track', 2);
    await bank.relief('WALL_NM.dds');
    expect(asked).toHaveLength(2);
  });
});
