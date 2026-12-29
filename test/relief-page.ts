// Runs inside the browser for relief.mjs: loads panels with a known bump through the real track loader and lights them from one side.
import * as THREE from 'three';
import type { Kn5 } from '../src/ac/kn5.ts';
import { writeKn5 } from '../src/ac/kn5-writer.ts';
import { buildMaterial, gpuSupport, TextureBank } from '../src/ac/materials.ts';
import { Pack } from '../src/ac/pack.ts';
import { loadTrack } from '../src/ac/track.ts';
import { dds, relief } from './helpers.ts';

/**
 * A round bump standing out of the picture, as an Assetto Corsa (DirectX) normal map has it: where it falls away to the right
 * red is high, where it falls away downwards green is high. The first row of the file is the top of the picture.
 */
const bump = (u: number, v: number) => {
  const x = u * 2 - 1, y = v * 2 - 1, r = Math.hypot(x, y);
  return r > 0.8 ? relief(0, 0) : relief(x * 1.1, y * 1.1);
};
/** The same as BC5, one colour per block. */
function bc5(size: number) {
  const n = size / 4, d = new Uint8Array(128 + n * n * 16), v = new DataView(d.buffer);
  d.set(new TextEncoder().encode('DDS ')); d.set(new TextEncoder().encode('ATI2'), 84);
  for (const [o, x] of [[12, size], [16, size], [28, 1], [80, 4]] as const) v.setUint32(o, x, true);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const [r, g] = bump((x + 0.5) / n, (y + 0.5) / n);
    d.set([r!, r!, 0, 0, 0, 0, 0, 0, g!, g!, 0, 0, 0, 0, 0, 0], 128 + (y * n + x) * 16);
  }
  return d;
}
/** The same as a PNG file. */
async function png(size: number) {
  const c = document.createElement('canvas'), g = c.getContext('2d')!;
  c.width = c.height = size;
  g.putImageData(new ImageData(new Uint8ClampedArray(dds(size, bump).slice(128)), size), 0, 0);
  return new Uint8Array(await (await new Promise<Blob>((r) => c.toBlob((b) => r(b!)))).arrayBuffer());
}
const MAPS = {
  plain: dds(64, bump), png: new Uint8Array(), 'two-channel': bc5(64), swizzled: dds(64, (u, v) => { const [x, y] = bump(u, v); return [255, y!, 255, x!]; }),
  picture: dds(64, (u, v) => [120 + u * 60, 90 + v * 60, 60, 255]), flat: dds(64, () => [128, 128, 255, 255]),
};
const ready = png(64).then((d) => { MAPS.png = d; });
/** Corner UVs, left to right and then upwards. "Upright" shows the picture as drawn: v = 0 is its top. */
const LAYOUTS = { upright: [0, 1, 1, 1, 1, 0, 0, 0], mirrored: [1, 1, 0, 1, 0, 0, 1, 0], 'upside down': [1, 0, 0, 0, 0, 1, 1, 1], 'on its side': [0, 0, 0, 1, 1, 1, 1, 0] };

const renderer = new THREE.WebGLRenderer(), gl = renderer.getContext(), gpu = gpuSupport(gl);
renderer.setSize(64, 64);
renderer.toneMapping = THREE.NoToneMapping;
/** Brightness of the four sides of the bump, for light from the given side. */
async function look(map: keyof typeof MAPS, layout: keyof typeof LAYOUTS, light: [number, number, number], flipped: boolean, shading: 1 | 2, name: string) {
  await ready;
  const kn5 = writeKn5([{ name: 'c.dds', data: dds(8, () => [128, 128, 128, 255]) }, { name: 'n.dds', data: MAPS[map] }],
    [{ name, shader: 'ksPerPixelNM', blend: 0, alphaTested: false, props: { ksAmbient: 0.4, ksDiffuse: 0.4 }, samplers: { txDiffuse: 'c.dds', txNormal: 'n.dds' } }],
    { name: 'root', matrix: new THREE.Matrix4().makeScale(flipped ? -1 : 1, 1, 1).elements, children: [{ name: '1WALL', material: 0, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: LAYOUTS[layout], indices: [0, 1, 2, 0, 2, 3] }] });
  const track = await loadTrack(Pack.build({ kind: 'track', id: 't', name: 't' }, [{ path: 't.kn5', data: kn5 }]), '', gpu, { maxSize: 128, anisotropy: 1, shading }, () => {});
  const scene = new THREE.Scene(), sun = new THREE.DirectionalLight(0xffffff, 2), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  sun.position.set(...light);
  camera.position.z = 5;
  scene.add(track.group, sun);
  renderer.render(scene, camera);
  const px = new Uint8Array(64 * 64 * 4);
  gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const at = (x: number, y: number) => px[(y * 64 + x) * 4]!;
  const mapped = !!((track.group.children[0] as THREE.Mesh).material as THREE.MeshLambertMaterial).normalMap;
  track.dispose();
  return { left: at(16, 32), right: at(47, 32), top: at(32, 47), bottom: at(32, 16), mapped, errors: gl.getError() };
}
/** Car paint and trim with every extra texture there is. Resolves to how brightly paint shines where txMaps says so, and where not. */
async function paint(maps: number, max: number) {
  const files: Record<string, Uint8Array> = { 'c.dds': dds(8, () => [20, 20, 20, 0]), 'n.dds': MAPS.plain, 'd.dds': MAPS.plain, 'm.dds': dds(8, () => [maps, maps, maps, 255]) };
  const src = { name: 'paint', shader: 'ksPerPixelMultiMap_NMDetail', blend: 0, alphaTested: false, props: { fresnelMaxLevel: max, ksSpecularEXP: 200, useDetail: 1, detailUVMultiplier: 4, detailNormalBlend: 0.5 }, samplers: { txDiffuse: 'c.dds', txNormal: 'n.dds', txNormalDetail: 'd.dds', txMaps: 'm.dds' } };
  const bank = new TextureBank(async (n) => files[n], gpu, { maxSize: 128, anisotropy: 1, shading: 2 });
  const mat = await buildMaterial({ materials: [src] } as unknown as Kn5, 0, bank, 'car', false), scene = new THREE.Scene(), env = new THREE.Scene();
  env.background = new THREE.Color(1, 1, 1);
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(env).texture;
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 5;
  renderer.render(scene, camera);
  const px = new Uint8Array(4);
  gl.readPixels(32, 32, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return px[0]!;
}
Object.assign(window, { look, paint, gpu });
