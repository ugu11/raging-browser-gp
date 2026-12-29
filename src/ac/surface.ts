import type { Kn5Material } from './kn5.ts';

/** What a mod's material says about its surface, read apart from three.js so that the choices can be tested. */

export const PAVED = /asph|tarmac|road|track|concrete|pit_?lane|runoff/i, GREEN = /grass|terrain|ground|field|sand|gravel|dirt/i;
const KERB = /kerb|curb|rumble/i, METAL = /metal|steel|armco|guard_?rail|alumin|chrome/i, GLASS = /glass|window/i, MASONRY = /concrete|cement|beton|brick|stone/i;
/** Upright things a driver passes closely. With the road and kerbs they are what relief shows on most. */
const NEAR = /wall|barrier|armco|guard_?rail|build|brick|concrete|tunnel|bridge|house|pit/i;
const PLANT = /tree|grass/i;
const LEAF = /tree|leaf|leaves|foliage|bush|hedge|shrub|pine|conifer|birch|\boak|palm|forest|wood|plant|grass|baum|wald|arbre|albero/i, WIRE = /fence|wire|\bnet|mesh|grid|rail|sign|people|crowd|zaun|gate/i;
const LAWN = /grass|gras\b|gras_|turf|lawn|meadow|rasen|wiese|herbe|hierba|erba|prato/i, LOOSE = /sand|gravel|dirt|mud|soil|earth|kies|ghiaia/i, FINE = /sand/i;

const clamp = (v: number, lo: number, hi: number) => (v > lo ? Math.min(v, hi) : lo); // NaN gives lo
const nameOf = (m: Kn5Material) => `${m.name} ${m.samplers.txDiffuse ?? ''}`;

/** Whether a cut-out picture is of something with leaves. */
export const leafy = (m: Kn5Material) => PLANT.test(m.shader) || (LEAF.test(nameOf(m)) && !WIRE.test(nameOf(m)));

export type Ground = 'grass' | 'loose' | 'paved';
/** Whether a colour (linear, 0..1) can be grass, green or gone dry. Tells grass from the roads and roofs on one big aerial picture. */
export const growing = (r: number, g: number, b: number) => g > b * 1.25 && g > r * 0.86;
/**
 * What kind of ground a material is, if any. Names are all most mods give. The vague ones, and materials whose only sign is that
 * driving on them counts as grass (`driven`), also have to look the part. `mean` is the average colour, or null if unknown.
 */
export function groundOf(name: string, driven: boolean, mean: readonly [number, number, number] | null): 'grass' | 'loose' | null {
  if (KERB.test(name) || (!GREEN.test(name) && NEAR.test(name))) return null;
  const green = mean ? growing(...mean) : null;
  if (LOOSE.test(name)) return LAWN.test(name) && green !== false ? 'grass' : 'loose';
  if (LAWN.test(name)) return 'grass';
  if (driven && (green ?? true)) return 'grass';
  return GREEN.test(name) ? (green ? 'grass' : 'loose') : null;
}
/** How coarse loose ground is, 0..1: sand has no stones. */
export const coarseness = (name: string) => (FINE.test(name) && !/gravel/i.test(name) ? 0.35 : 1);

export interface ReliefLayer { name: string; uv: number; strength: number }
/** The normal maps worth loading, strongest first. `shading` is that of TextureLimits. */
export function reliefOf(m: Kn5Material, use: 'track' | 'car', shading: number): ReliefLayer[] {
  const { samplers: s, props: p, shader } = m, name = nameOf(m);
  if (!shading || PLANT.test(shader)) return [];
  if (shading === 1 && (use === 'car' || !(NEAR.test(name) || KERB.test(name) || (PAVED.test(name) && !GREEN.test(name))))) return [];
  const colours = new Set(['txDiffuse', 'txDetail', 'txMask'].map((k) => s[k]?.toLowerCase()));
  const layers: ReliefLayer[] = [], add = (tex: string | undefined, uv: number | undefined, strength: number) => {
    if (tex && uv && uv > 0 && uv < 1e4 && strength > 0.02 && !colours.has(tex.toLowerCase())) layers.push({ name: tex, uv, strength });
  };
  // Object-space maps hold directions of the model, not of the surface.
  if (!/objsp/i.test(shader) && !p.nmObjectSpace) add(s.txNormal, /NM_UVMult/i.test(shader) ? p.normalMult || 1 : 1, 1);
  if (/multilayer/i.test(shader)) add(s.txDetailNM, p.detailNMMult, 1);
  else if (p.useDetail) add(s.txNormalDetail, p.detailUVMultiplier ?? 1, clamp(p.detailNormalBlend ?? 0.5, 0, 1));
  return shading === 1 ? layers.slice(0, 1) : layers;
}

/** The multimap shaders' extra texture: red is specular strength, green gloss, blue reflection. */
export const mapsOf = (m: Kn5Material, shading: number) =>
  shading === 2 && /multimap/i.test(m.shader) && m.samplers.txMaps?.toLowerCase() !== m.samplers.txDiffuse?.toLowerCase() ? m.samplers.txMaps : undefined;

/** Blinn-Phong exponent to the roughness that spreads a highlight about as wide. */
const roughnessOf = (exponent: number) => (2 / (clamp(exponent, 0, 1e4) + 2)) ** 0.25;
export const pavedRoughness = ({ props: p }: Kn5Material) => (p.ksSpecular! > 0 && p.ksSpecularEXP! > 0 ? clamp(roughnessOf(p.ksSpecularEXP!), 0.58, 0.74) : 0.66);

export interface Finish { kind: 'glass' | 'metal' | 'paint'; roughness: number; metalness: number; /** 0..1, scales every reflection */ shine: number; /** reflection when seen head-on */ facing: number }
/** How shiny something beside the road is, or null for matt, which is also what anything doubtful gets. */
export function finishOf(m: Kn5Material): Finish | null {
  const { props: p, shader } = m, name = nameOf(m);
  if (m.alphaTested || m.blend === 2 || PLANT.test(shader) || (GREEN.test(name) && !GLASS.test(name))) return null;
  const exponent = clamp(p.ksSpecularEXP ?? 0, 0, 1000), spec = clamp(p.ksSpecular ?? 0, 0, 1) * Math.min(1, exponent / 30);
  const mirror = /refl|multimap|fresnel|windscreen/i.test(shader) ? clamp(p.fresnelMaxLevel ?? 0, 0, 1) : 0, base = clamp(p.fresnelC ?? 0, 0, 1);
  const shine = Math.max(mirror * 0.8, spec * 0.7), rough = roughnessOf(exponent);
  if (GLASS.test(name) || /windscreen/i.test(shader)) {
    return shine < 0.05 ? null : { kind: 'glass', roughness: 0.14, metalness: 0, shine: clamp(shine * 1.3, 0.35, 1), facing: clamp(Math.max(base, 0.04 + mirror * 0.07), 0.04, 0.16) };
  }
  // Painted kerbs have a dull gloss even where the mod says nothing.
  if (KERB.test(name)) return { kind: 'paint', roughness: clamp(rough - mirror * 0.2, 0.42, 0.6), metalness: 0, shine: clamp(shine, 0.3, 0.5), facing: 0.04 };
  if (MASONRY.test(name)) return shine < 0.12 ? null : { kind: 'paint', roughness: Math.max(0.7, rough), metalness: 0, shine: Math.min(shine, 0.3), facing: 0.04 };
  if (shine < 0.12) return null;
  const metal = METAL.test(name);
  return { kind: metal ? 'metal' : 'paint', roughness: clamp(rough - mirror * 0.25, metal ? 0.34 : 0.42, 0.85), metalness: metal ? 0.45 : 0, shine: metal ? clamp(shine * 1.5, 0.4, 0.9) : Math.min(shine, 0.6), facing: clamp(base, 0.04, 0.1) };
}

/**
 * Whether texels hold a usable normal map, and in which channels its slopes are. Mods bind flat dummies and even ordinary
 * pictures here. `two` marks formats with only red and green.
 */
export function judgeNormals(px: Uint8Array, two: boolean): 'rg' | 'ag' | null {
  const sum = [0, 0, 0, 0], sq = [0, 0, 0, 0], count = px.length / 4;
  let n = 0, unit = 0, pair = 0, swizzled = 0, grey = 0;
  for (let i = 0; i < px.length; i += 4) {
    const [r, g, b, a] = [0, 1, 2, 3].map((k) => px[i + k]! / 127.5 - 1) as [number, number, number, number];
    n++;
    [r, g, b, a].forEach((v, k) => { sum[k]! += v; sq[k]! += v * v; });
    if (b > 0 && Math.abs(Math.hypot(r, g, b) - 1) < 0.25) unit++;
    if (Math.hypot(r, g) < 1.05) pair++;
    if (Math.hypot(a, g) < 1.05 && Math.abs(a) < 0.98) swizzled++; // a cut-out is fully on or off
    if (Math.abs(r - g) < 0.05) grey++;
  }
  const mean = sum.map((v) => v / n), spread = sq.map((v, k) => Math.sqrt(Math.max(0, v / n - mean[k]! ** 2)));
  // Slopes to one side cancel those to the other; a picture has a colour.
  const slopes = (x: number, y: number) => Math.hypot(mean[x]!, mean[y]!) < 0.25 && Math.hypot(spread[x]!, spread[y]!) > 0.012;
  if ((two ? pair : unit) > count * 0.85) return slopes(0, 1) ? 'rg' : null;
  // DXT5nm: x moved to alpha for precision, red left constant or a copy of green.
  return !two && swizzled > count * 0.95 && (spread[0]! < 0.02 || grey > count * 0.95) && spread[3]! > 0.005 && slopes(3, 1) ? 'ag' : null;
}
