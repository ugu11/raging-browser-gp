import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { edgeShader, leafShader, puff } from '../src/ac/foliage.ts';
import type { Kn5, Kn5Material } from '../src/ac/kn5.ts';
import { buildMaterial, TextureBank } from '../src/ac/materials.ts';
import { LAYER, sky, skyShader } from '../src/ac/shade.ts';
import { Skylight, squares } from '../src/ac/skylight.ts';
import { Spline } from '../src/ac/spline.ts';
import { leafy } from '../src/ac/surface.ts';
import { dds, gpu, limits } from './helpers.ts';

type Source = ConstructorParameters<typeof Skylight>[0];
const solid = new THREE.MeshLambertMaterial(), leaves = new THREE.MeshLambertMaterial({ alphaTest: 0.4 });
leaves.userData.leaf = true;
const mesh = (g: THREE.BufferGeometry, m: THREE.Material = solid) => { g.computeBoundingSphere(); return new THREE.Mesh(g, m); };
const box = (x: number, y: number, z: number, w: number, h: number, d: number) => mesh(new THREE.BoxGeometry(w, h, d).translate(x, y + h / 2, z));
const floor = (size = 200, y = 0) => mesh(new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2).translate(0, y, 0));
const place = (...meshes: THREE.Mesh[]): Source => ({ group: new THREE.Group().add(...meshes), spline: null, spawns: [{ position: new THREE.Vector3(), heading: 0 }] });
const bake = (t: Source) => { const s = new Skylight(t); while (s.work(1000)); return s; };
const circle = (length: number, n = 400) => {
  const r = length / 6.2832, at = (f: (a: number) => number) => Float32Array.from({ length: n }, (_, i) => f((i / n) * 6.2832));
  return new Spline({ x: at((a) => Math.cos(a) * r), y: at(() => 0), z: at((a) => Math.sin(a) * r), left: at(() => 6), right: at(() => 6) } as ConstructorParameters<typeof Spline>[0]);
};

describe('light from the sky', () => {
  let s: Skylight;
  // A barrier, a house and a bridge on two piers, on two triangles of ground.
  beforeAll(() => { s = bake(place(floor(), box(-9, -0.2, 0, 0.4, 1.4, 80), box(24, -0.2, 0, 14, 8, 26), box(0, 5.4, -30, 60, 1, 8), box(-12, -0.2, -30, 1, 5.6, 5))); });

  it('is all there on open ground', () => { for (const [x, z] of [[0, 0], [2, 20], [-2, 10]] as const) expect(s.at(x, z)).toBeGreaterThan(0.93); });
  it('gets less towards a wall, and more towards the top of a high one', () => {
    const [foot, near, far] = [-8.5, -7.6, -4].map((x) => s.at(x, 0)) as [number, number, number];
    expect(foot).toBeLessThan(0.78);
    expect(near).toBeGreaterThan(foot);
    expect(far).toBeGreaterThan(near);
    expect(s.at(-8.5, 0, 3)).toBeGreaterThan(0.95); // three metres up there is no barrier
    expect(s.at(16.5, 0)).toBeLessThan(0.6);
  });
  it('does not leak along the foot of a wall or through a house', () => {
    for (let x = -11; x <= -7; x += 0.25) expect(s.at(x, 5), `x ${x}`).toBeLessThan(0.97);
    for (let x = 15; x <= 33; x += 0.5) expect(s.at(x, 0), `x ${x}`).toBeLessThan(0.75);
  });
  it('hardly reaches the ground under a bridge, nor whatever is up there', () => {
    expect(s.at(0, -30)).toBeLessThan(0.4);
    expect(s.at(-10.5, -30)).toBeLessThan(0.5);
    expect(s.at(0, -30, 3)).toBeLessThan(0.7);
    expect(s.at(0, -30, 3)).toBeGreaterThanOrEqual(s.at(0, -30));
  });
  it('is the same on both sides of a square', () => {
    for (const z of [-10, 0, 10]) for (const at of [-1, 0, 1].map((k) => k * s.side)) expect(Math.abs(s.at(at - 0.05, z) - s.at(at + 0.05, z)), `x ${at}`).toBeLessThan(0.05);
  });
  it('comes out the same every time', () => {
    const t = () => place(floor(), box(-9, -0.2, 0, 0.4, 1.4, 80), box(8, 0, 9, 3, 3, 3)), a = bake(t()), b = new Skylight(t());
    while (b.work(0)); // however it is cut up
    expect(b.texture.image.data).toEqual(a.texture.image.data);
  });
  it('takes no notice of glass, or of ground hidden below the ground', () => {
    const plain = bake(place(floor())), glass = box(2, 0, 0, 1, 4, 20);
    glass.material = new THREE.MeshLambertMaterial({ transparent: true });
    expect(bake(place(floor(), glass)).at(1, 0)).toBe(plain.at(1, 0));
    expect(bake(place(floor(), floor(200, -1), floor(200, -40))).at(1, 0)).toBe(1);
  });
  it('partly comes through a tree', () => {
    const card = (turn: number) => mesh(new THREE.PlaneGeometry(6, 8).rotateY(turn).translate(3, 4, 3), leaves), v = bake(place(floor(), card(0.3), card(1.87))).at(3.4, 4);
    expect(v).toBeGreaterThan(0.3);
    expect(v).toBeLessThan(0.85);
  });
});

describe('the budget', () => {
  it('holds for tracks of any length, and squares follow the line from the start', () => {
    for (const km of [2, 5, 24, 60]) {
      const spline = circle(km * 1000), p = spline.sample(200), t = { ...place(), spline, spawns: [{ position: new THREE.Vector3(p.x, p.y, p.z), heading: 0 }] }, { side, cells } = squares(t);
      expect(cells.length, `${km} km`).toBeLessThanOrEqual(510);
      if (km === 24) expect(side).toBeLessThanOrEqual(160);
      const span = (k: 0 | 1) => Math.max(...cells.map((c) => c[k])) - Math.min(...cells.map((c) => c[k]));
      expect(Math.max(span(0), span(1))).toBeLessThan(LAYER);
      for (let at = 0; at < spline.length; at += 50) { const q = spline.sample(at); expect(cells.some(([i, j]) => i === Math.floor(q.x / side) && j === Math.floor(q.z / side))).toBe(true); }
      expect(Math.hypot((cells[0]![0] + 0.5) * side - p.x, (cells[0]![1] + 0.5) * side - p.z)).toBeLessThan(60 + 48 + side * 1.5);
    }
    expect(new Skylight({ ...place(), spline: circle(24_000) }).texture.image.data!.byteLength).toBeLessThan(34e6);
  });
  it('is kept to by small steps, and what comes late fades in', () => {
    const s = new Skylight(place(floor(), box(-9, 0, 0, 0.4, 1.2, 80)));
    let steps = 0;
    while (s.work(0)) steps++;
    expect(steps).toBeGreaterThan(s.cells.length * 20);
    const late = new Skylight(place(floor(), box(-9, 0, 0, 0.4, 1.2, 80)));
    while (!late.done) late.update(0.001);
    const table = late.texture.image.data!, [i, j] = late.cells[0]!, i0 = Math.min(...late.cells.map((c) => c[0])), j0 = Math.min(...late.cells.map((c) => c[1])), o = ((j - j0) * LAYER + i - i0) * 4 + 2;
    expect(table[o]).toBeLessThan(10);
    for (let k = 0; k < 100; k++) late.update(0.03);
    expect(table[o]).toBe(255);
  });
  it('is given back with the track', () => {
    const s = bake(place(floor()));
    s.use();
    expect(sky.grid.value.z).toBeGreaterThan(0);
    s.dispose();
    expect(sky.grid.value.z).toBe(0);
  });
});

const source = (name: string, extra: Partial<Kn5Material> = {}): Kn5Material => ({ name, shader: 'ksPerPixel', blend: 0, alphaTested: false, props: { ksAmbient: 0.4, ksDiffuse: 0.4 }, samplers: { txDiffuse: 'a.dds' }, ...extra });
const bank = (shading: 0 | 1 | 2) => new TextureBank(async () => dds(8, () => [90, 120, 50, 255]), gpu, { ...limits, shading });
const build = (m: Kn5Material, shading: 0 | 1 | 2) => buildMaterial({ materials: [m] } as Kn5, 0, bank(shading), 'track', false);
const compiled = (m: THREE.Material, lib: { vertexShader: string; fragmentShader: string }) => { const s = { uniforms: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader } as THREE.WebGLProgramParametersWithUniforms; m.onBeforeCompile(s, null!); return s; };

describe('shaders', () => {
  it('dim light from all around and leave the sun alone', async () => {
    const low = await build(source('house'), 0), medium = await build(source('house'), 1);
    expect(low.customProgramCacheKey()).not.toContain('sky'); // costs nothing there
    expect(medium.customProgramCacheKey()).toContain('sky');
    for (const lib of [THREE.ShaderLib.lambert, THREE.ShaderLib.physical]) {
      const s = { uniforms: {} as Record<string, THREE.IUniform>, fragmentShader: lib.fragmentShader };
      skyShader(s);
      expect(s.fragmentShader).toContain('reflectedLight.indirectDiffuse *= skyOpen');
      expect(s.fragmentShader).not.toMatch(/direct(Diffuse|Specular) \*= skyOpen;(?<!indirect.*)/);
      expect(s.uniforms.skyMap).toBe(sky.map);
    }
  });
  it('give cut-outs an edge around the test, not beyond it', () => {
    const s = { uniforms: {}, vertexShader: '', fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
    edgeShader(s);
    expect(s.fragmentShader).not.toContain('#include <alphatest_fragment>');
    expect(s.fragmentShader).toContain('- alphaTest) / max(fwidth(');
  });
  it('know leaves from fences', async () => {
    expect(leafy(source('x', { shader: 'ksTree' }))).toBe(true);
    expect(leafy(source('pine_01'))).toBe(true);
    expect(leafy(source('wood_fence'))).toBe(false);
    const cut = { alphaTested: true }, tree = await build(source('pine', cut), 1), fence = await build(source('fence', cut), 1), plain = await build(source('pine', cut), 0);
    expect(tree.alphaToCoverage && fence.alphaToCoverage).toBe(true);
    expect(plain.alphaToCoverage).toBe(false);
    expect(new Set([tree, fence, plain].map((m) => m.customProgramCacheKey())).size).toBe(3);
    const full = compiled(tree, THREE.ShaderLib.lambert), s = compiled(plain, THREE.ShaderLib.lambert);
    for (const part of ['RE_Direct_Leaf', 'textureSize(map', 'float faceDirection = 1.0', 'skyOpen']) expect(full.fragmentShader).toContain(part);
    for (const part of ['sway * wind', 'z -= 3.0']) expect(full.vertexShader).toContain(part);
    expect(s.vertexShader).toBe(THREE.ShaderLib.lambert.vertexShader);
    leafShader(false)(s);
  });
});

describe('trees', () => {
  /** Two crossed cards, as a MeshBatch lays them out: normals of four bytes. */
  const crossed = (x: number, high = 8, normal?: number[]) => {
    const pos: number[] = [], nor: number[] = [], index: number[] = [];
    for (const [dx, dz] of [[3, 0], [0, 3]] as const) {
      const i = pos.length / 3;
      pos.push(x - dx, 0, -dz, x + dx, 0, dz, x + dx, high, dz, x - dx, high, -dz);
      for (let k = 0; k < 4; k++) nor.push(...(normal ?? [dz ? 127 : 0, 0, dx ? 127 : 0]), 0);
      index.push(i, i + 1, i + 2, i, i + 2, i + 3);
    }
    return { pos, nor, index };
  };
  const geometry = (...t: ReturnType<typeof crossed>[]) => {
    const pos = t.flatMap((c) => c.pos), index = t.flatMap((c, k) => c.index.map((i) => i + k * 8));
    return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3)).setAttribute('normal', new THREE.BufferAttribute(new Int8Array(t.flatMap((c) => c.nor)), 4, true)).setIndex(index);
  };
  it('are round: every tree of its own, turned away from its middle and up', () => {
    const g = geometry(crossed(0), crossed(20));
    puff(g);
    const n = g.getAttribute('normal'), p = g.getAttribute('position');
    for (let i = 0; i < 16; i++) {
      const middle = i < 8 ? 0 : 20, out = n.getX(i) * (p.getX(i) - middle) + n.getZ(i) * p.getZ(i);
      expect(out, `corner ${i}`).toBeGreaterThan(0.5);
      expect(Math.sign(n.getY(i))).toBe(p.getY(i) > 0 ? 1 : -1);
    }
  });
  it('sway at the top and stand still at the foot', () => {
    const g = geometry(crossed(0), crossed(20, 1));
    puff(g);
    const s = g.getAttribute('sway'), p = g.getAttribute('position');
    for (let i = 0; i < 8; i++) expect(s.getX(i)).toBeCloseTo(p.getY(i) ? 1 : 0, 1);
    for (let i = 8; i < 16; i++) expect(s.getX(i)).toBeLessThan(0.15); // a bush
  });
  it('keep normals that a mod has bent itself', () => {
    const g = geometry(crossed(0, 8, [0, 127, 0]));
    puff(g);
    for (let i = 0; i < 8; i++) expect(g.getAttribute('normal').getY(i)).toBeCloseTo(1);
  });
});
