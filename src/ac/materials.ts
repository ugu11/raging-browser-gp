import * as THREE from 'three';
import { canDecode, decodeBlocks, halve, isDds, parseDds, sampleTexels, type Dds, type Mip } from './dds.ts';
import { edgeShader, leafShader } from './foliage.ts';
import { groundShader } from './ground.ts';
import type { Kn5, Kn5Material } from './kn5.ts';
import { skyShader } from './shade.ts';
import { plain, wetShader } from './wet.ts';
import { coarseness, finishOf, groundOf, GREEN, judgeNormals, leafy, mapsOf, PAVED, pavedRoughness, reliefOf, type ReliefLayer } from './surface.ts';
import { hasBand, layersOf, meanOf, Turf } from './turf.ts';

/** `shading`: 0 plain, 1 surfaces react to light and surroundings, 2 adds the costly parts. */
export interface TextureLimits { maxSize: number; anisotropy: number; shading?: 0 | 1 | 2 }
type Loader = (name: string) => Promise<Uint8Array | undefined>;

const GPU_FORMATS = {
  bc1: ['s3tc', THREE.RGBA_S3TC_DXT1_Format], bc2: ['s3tc', THREE.RGBA_S3TC_DXT3_Format], bc3: ['s3tc', THREE.RGBA_S3TC_DXT5_Format],
  bc4: ['rgtc', THREE.RED_RGTC1_Format], bc5: ['rgtc', THREE.RED_GREEN_RGTC2_Format], bc7: ['bptc', THREE.RGBA_BPTC_Format],
} as const;

export function gpuSupport(gl: WebGL2RenderingContext | WebGLRenderingContext) {
  return {
    s3tc: !!gl.getExtension('WEBGL_compressed_texture_s3tc') && !!gl.getExtension('WEBGL_compressed_texture_s3tc_srgb'),
    rgtc: !!gl.getExtension('EXT_texture_compression_rgtc'),
    bptc: !!gl.getExtension('EXT_texture_compression_bptc'),
  };
}
export type GpuSupport = ReturnType<typeof gpuSupport>;

/** `even` is for data such as normals: without smaller versions of itself it would glitter in the distance, so it gets them. */
function ddsTexture(dds: Dds, gpu: GpuSupport, maxSize: number, even = false): THREE.Texture {
  // Dropping the top mips is a free way to fit big mod textures in memory.
  let mips = dds.mips;
  while (mips.length > 1 && Math.max(mips[0]!.width, mips[0]!.height) > maxSize) mips = mips.slice(1);
  let base = mips[0]!;
  const lone = even && mips.length === 1 && Math.max(base.width, base.height) > 64;
  if (lone && dds.format !== 'rgba' && !canDecode(dds.format)) throw new Error('no mipmaps');
  if (dds.format !== 'rgba') {
    const [family, format] = GPU_FORMATS[dds.format];
    if (gpu[family] && !lone && base.width % 4 === 0 && base.height % 4 === 0) {
      const t = new THREE.CompressedTexture(mips as never, base.width, base.height, format as THREE.CompressedPixelFormat);
      t.minFilter = mips.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
      return t;
    }
    if (!canDecode(dds.format)) throw new Error(`${dds.format} textures are not supported on this device`);
  }
  if (dds.format !== 'rgba') base = { ...base, data: decodeBlocks(base, dds.format) };
  while (even && Math.max(base.width, base.height) > maxSize) base = halve(base);
  const t = new THREE.DataTexture(base.data as Uint8Array<ArrayBuffer>, base.width, base.height, THREE.RGBAFormat);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  return t;
}

/** 64 x 64 texels of a picture. */
function samplePicture(bmp: ImageBitmap, smooth = false) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.imageSmoothingEnabled = smooth;
  g.drawImage(bmp, 0, 0, 64, 64);
  return new Uint8Array(g.getImageData(0, 0, 64, 64).data.buffer);
}
const NORMAL_NAME = /norm|nrm|bump|nm\.\w+$|[_-]nm?(?![a-z])/i;

export interface Relief { map: THREE.Texture; /** channels that hold the slopes */ xy: 'rg' | 'ag' }
/** Decodes textures on demand; ones no material uses are never touched. */
export class TextureBank {
  private cache = new Map<string, Promise<THREE.Texture | null>>();
  private extra = new Map<string, Promise<Relief | null>>();
  private load: Loader;
  private gpu: GpuSupport;
  readonly limits: TextureLimits;
  constructor(load: Loader, gpu: GpuSupport, limits: TextureLimits) {
    this.load = load; this.gpu = gpu; this.limits = limits;
  }
  get(name: string | undefined, raw = false): Promise<THREE.Texture | null> {
    if (!name) return Promise.resolve(null);
    const key = `${name.toLowerCase()}|${raw}`;
    let p = this.cache.get(key);
    if (!p) this.cache.set(key, (p = this.decode(name, raw).catch((e) => { console.warn(`Texture ${name}: ${(e as Error).message}`); return null; })));
    return p;
  }
  /** A texture that holds numbers, such as txMaps. Half size is plenty for these. Tiny ones are placeholders. */
  data(name: string | undefined) { return this.numbers(name, 4).then((r) => r?.map ?? null); }
  /** A normal map, or null if the texture is not really one. */
  relief(name: string) { return this.numbers(name, 8, true); }
  /** A small copy to look at on the CPU, or null if there is none or only the GPU can read it. */
  async glance(name: string | undefined): Promise<Mip | null> {
    try {
      const data = name && (await this.load(name));
      if (!data || !data.length) return null;
      if (!isDds(data)) { const bmp = await this.picture(data, 128), px = samplePicture(bmp, true); bmp.close(); return { data: px, width: 64, height: 64 }; }
      const { format, mips } = parseDds(data), small = mips.find((m) => Math.max(m.width, m.height) <= 128);
      if (!small) { const px = sampleTexels(mips.at(-1)!, format); return px && { data: px, width: 64, height: 64 }; }
      return format === 'rgba' ? small : canDecode(format) ? { ...small, data: decodeBlocks(small, format) } : null;
    } catch { return null; }
  }
  private numbers(name: string | undefined, least: number, normals = false): Promise<Relief | null> {
    if (!name) return Promise.resolve(null);
    const key = `${name.toLowerCase()}|${normals}`;
    let p = this.extra.get(key);
    if (!p) this.extra.set(key, (p = this.decodeNumbers(name, least, normals).catch((e) => { console.warn(`Texture ${name}: ${(e as Error).message}`); return null; })));
    return p;
  }
  private async decodeNumbers(name: string, least: number, normals: boolean): Promise<Relief | null> {
    const data = await this.load(name), size = this.limits.maxSize / 2;
    if (!data?.length) return null;
    let xy: Relief['xy'] | null = 'rg', t: THREE.Texture;
    if (isDds(data)) {
      const dds = parseDds(data), top = dds.mips[0]!;
      if (Math.min(top.width, top.height) < least) return null;
      if (normals) {
        const px = sampleTexels(dds.mips.find((m) => Math.max(m.width, m.height) <= size) ?? top, dds.format);
        // Nothing here can look inside BC7, so its name has to do.
        xy = px ? judgeNormals(px, dds.format === 'bc5') : NORMAL_NAME.test(name) ? 'rg' : null;
        if (!xy) return null;
      }
      t = ddsTexture(dds, this.gpu, size, true);
    } else {
      const bmp = await this.picture(data, size), px = normals && Math.min(bmp.width, bmp.height) >= least ? samplePicture(bmp) : null;
      if (Math.min(bmp.width, bmp.height) < least || (px && !(xy = judgeNormals(px, false)))) { bmp.close(); return null; }
      t = new THREE.Texture(bmp);
    }
    return { map: this.finish(t, name, true), xy };
  }
  private async picture(data: Uint8Array, maxSize: number) {
    const blob = new Blob([data as Uint8Array<ArrayBuffer>]);
    const opts: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
    const bmp = await createImageBitmap(blob, opts), scale = maxSize / Math.max(bmp.width, bmp.height);
    if (scale >= 1) return bmp;
    const small = await createImageBitmap(blob, { ...opts, resizeWidth: Math.max(1, Math.round(bmp.width * scale)), resizeHeight: Math.max(1, Math.round(bmp.height * scale)), resizeQuality: 'medium' });
    bmp.close();
    return small;
  }
  private async decode(name: string, raw: boolean): Promise<THREE.Texture | null> {
    const data = await this.load(name);
    if (!data?.length) return null;
    const { maxSize } = this.limits;
    return this.finish(isDds(data) ? ddsTexture(parseDds(data), this.gpu, maxSize) : new THREE.Texture(await this.picture(data, maxSize)), name, raw);
  }
  private finish(t: THREE.Texture, name: string, raw: boolean) {
    t.name = name;
    t.flipY = false;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = this.limits.anisotropy;
    t.colorSpace = raw ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  }
  async dispose() {
    for (const p of this.cache.values()) (await p)?.dispose();
    for (const p of this.extra.values()) (await p)?.map.dispose();
  }
}

const HIDDEN_SHADERS = /broken|fakeshadow|fakecarshadow/i;
export const isHiddenMaterial = (m: Kn5Material | undefined) => !!m && HIDDEN_SHADERS.test(m.shader);

type Shader = THREE.WebGLProgramParametersWithUniforms;
/** Adds an edit of the shader on top of earlier ones. `key` must tell apart whatever changes its text. */
function extend(mat: THREE.Material, key: string, edit: (shader: Shader) => void) {
  const before = mat.onBeforeCompile, was = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => { before.call(mat, shader, renderer); edit(shader); };
  mat.customProgramCacheKey = () => `${was}|${key}`;
}
const setUniforms = (shader: Shader, uniforms: Record<string, unknown>) => { for (const [k, v] of Object.entries(uniforms)) shader.uniforms[k] = { value: v }; };

/**
 * AC blends its detail layers in gamma space. Layer textures are therefore sampled raw and the
 * combined value is converted once, which matches the original look and costs one pow().
 */
function patch(mat: THREE.Material, uniforms: Record<string, unknown>, decl: string, body: string, key: string) {
  extend(mat, key, (shader) => {
    setUniforms(shader, uniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${decl}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${body}`);
  });
}

/**
 * Normal maps. AC's are drawn for DirectX: green points down the picture, which is where v grows in a KN5 (v = 0 is the top row).
 * three.js takes green as "towards larger v" as well, and without its usual flip on upload the two agree, so nothing is
 * inverted here. Directions come from how the UVs run across the screen, so the tangents in the file are not needed.
 */
export function addRelief(mat: THREE.MeshLambertMaterial | THREE.MeshStandardMaterial, layers: (ReliefLayer & Relief)[]) {
  const [one, two] = layers;
  if (!one) return;
  mat.normalMap = one.map;
  extend(mat, `relief-${one.xy}-${two?.xy}`, (shader) => {
    setUniforms(shader, { relief1: new THREE.Vector2(one.uv, one.strength), relief2: new THREE.Vector2(two?.uv, two?.strength), reliefMap2: two?.map ?? null });
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform vec2 relief1;${two ? ' uniform vec2 relief2; uniform sampler2D reliefMap2;' : ''}`)
      // Depth follows from the slopes, which suits every format, and never drops to where a wall would face away from its own light.
      .replace('#include <normal_fragment_maps>', `vec2 slope = (texture2D(normalMap, vNormalMapUv * relief1.x).${one.xy} * 2.0 - 1.0) * relief1.y;
        ${two ? `slope += (texture2D(reliefMap2, vNormalMapUv * relief2.x).${two.xy} * 2.0 - 1.0) * relief2.y;` : ''}
        slope *= normalScale;
        normal = normalize(tbn * vec3(slope, sqrt(max(1.0 - dot(slope, slope), 0.12))));`);
  });
}

/** txMaps, which only ever takes shine away. `dull` is the roughness that comes with no reflection (x) and no gloss (y). */
function addMaps(mat: THREE.MeshStandardMaterial, maps: THREE.Texture, dull: THREE.Vector2) {
  extend(mat, 'maps', (shader) => {
    setUniforms(shader, { txMaps: maps, mapsDull: dull });
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D txMaps; uniform vec2 mapsDull;')
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        vec3 acMaps = texture2D(txMaps, vMapUv).rgb;
        roughnessFactor = min(roughnessFactor + dot(vec2(1.0) - acMaps.bg, mapsDull), max(roughnessFactor, 0.95));`)
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor *= acMaps.b;')
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
        float acShine = mix(0.2, 1.0, max(acMaps.r, acMaps.b));
        material.specularColor *= acShine; material.specularColorBlended *= acShine; material.specularF90 *= acShine;
        #ifdef USE_CLEARCOAT
        material.clearcoat *= sqrt(acMaps.b);
        #endif`);
  });
}

/** `driven`: driving on it counts as grass, which tells what mods with odd names mean. The colour of grass ends up in `userData.turf`. */
export async function buildMaterial(kn5: Kn5, index: number, bank: TextureBank, use: 'track' | 'car', transparentMesh: boolean, driven = false): Promise<THREE.Material> {
  const src = kn5.materials[index];
  if (!src) return new THREE.MeshLambertMaterial({ color: 0x888888 });
  const p = src.props, s = src.samplers;
  const cutout = src.alphaTested || src.blend === 2 || /tree|grass$/i.test(src.shader);
  const blend = !cutout && (src.blend === 1 || transparentMesh);
  const shading = bank.limits.shading ?? 0;
  const [map, ...found] = await Promise.all([bank.get(s.txDiffuse), ...reliefOf(src, use, shading).map((l) => bank.relief(l.name).then((r) => r && { ...l, ...r }))]);
  const relief = found.filter((l) => l !== null);
  const level = THREE.MathUtils.clamp(((p.ksAmbient ?? 0.4) + (p.ksDiffuse ?? 0.4)) * 1.15, 0.75, 1.15);
  // Mods with dark detail pictures ask for more light to make up for it. In Assetto Corsa that counts before colours turn into light, so it does here.
  const magic = (p.magicMult ?? 1) * THREE.MathUtils.clamp(((p.ksAmbient ?? 0.4) + (p.ksDiffuse ?? 0.4)) / 0.9, 1, 2.5);
  const common = {
    name: src.name, map, color: new THREE.Color().setScalar(map ? level : 0.5 * level),
    alphaTest: cutout ? 0.4 : 0, transparent: blend, depthWrite: !blend,
    side: cutout ? THREE.DoubleSide : THREE.FrontSide,
    polygonOffset: blend, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  };
  let mat: THREE.MeshLambertMaterial | THREE.MeshStandardMaterial;
  const ground = !cutout && !blend && map ? `${src.name} ${s.txDiffuse}` : '';
  const dull = new THREE.Vector2(0.3, 0.3), finish = use === 'track' && shading === 2 && map ? finishOf(src) : null;
  const paved = use === 'track' && PAVED.test(ground) && !GREEN.test(ground) && (!finish || finish.kind === 'paint');
  if (finish && !paved) {
    const f0 = Math.sqrt(finish.facing);
    mat = new THREE.MeshPhysicalMaterial({ ...common, roughness: finish.roughness, metalness: finish.metalness, specularIntensity: finish.shine, ior: (1 + f0) / (1 - f0) });
  } else if (use === 'track' && !(paved && shading)) mat = new THREE.MeshLambertMaterial(common);
  else if (use === 'track') {
    // Asphalt: dull from above, but it catches the sun and the sky at the low angles a driver sees.
    mat = new THREE.MeshStandardMaterial({ ...common, roughness: pavedRoughness(src), metalness: 0 });
    mat.color.multiplyScalar(0.72);
  } else {
    const shiny = THREE.MathUtils.clamp(p.fresnelMaxLevel ?? (/reflection|multimap|windscreen/i.test(src.shader) ? 0.4 : 0), 0, 1);
    const gloss = THREE.MathUtils.clamp((p.ksSpecularEXP ?? 10) / 250, 0, 1);
    dull.set(shiny * 0.6, gloss * 0.25);
    const surface = { ...common, roughness: THREE.MathUtils.clamp(0.85 - shiny * 0.6 - gloss * 0.25, 0.08, 0.95), metalness: shiny > 0.8 ? 0.6 : shiny * 0.25 };
    // Paint is a coloured layer under clear lacquer, which gives it the sharp second reflection.
    const lacquer = shading === 2 && !blend && !cutout && shiny >= 0.2 && shiny <= 0.8;
    mat = lacquer ? new THREE.MeshPhysicalMaterial({ ...surface, roughness: Math.max(0.35, surface.roughness), clearcoat: 0.6, clearcoatRoughness: 0.06 }) : new THREE.MeshStandardMaterial(surface);
  }

  if (/multilayer/i.test(src.shader) && s.txMask) {
    const names = ['R', 'G', 'B', 'A'] as const;
    const [mask, ...layers] = await Promise.all([bank.get(s.txMask, true), ...names.map((n) => bank.get(s[`txDetail${n}`], true))]);
    const on = names.filter((_, i) => layers[i]);
    if (mask && on.length) {
      const uniforms: Record<string, unknown> = { txMask: mask, magicMult: magic };
      names.forEach((n, i) => { if (layers[i]) { uniforms[`txDetail${n}`] = layers[i]; uniforms[`mult${n}`] = p[`mult${n}`] ?? 1; } });
      const swz = { R: 'r', G: 'g', B: 'b', A: 'a' };
      patch(mat, uniforms,
        `uniform sampler2D txMask; uniform float magicMult;${on.map((n) => `uniform sampler2D txDetail${n}; uniform float mult${n};`).join('')}`,
        map ? `{ vec4 k = texture2D(txMask, vMapUv); vec3 d = vec3(0.0); float w = 0.0;
          ${on.map((n) => `d += texture2D(txDetail${n}, vMapUv * mult${n}).rgb * k.${swz[n]}; w += k.${swz[n]};`).join('\n')}
          diffuseColor.rgb *= pow(max(d / max(w, 1.0) * magicMult, 0.0), vec3(2.2)); }` : '',
        `multilayer-${on.join('')}-${!!map}`);
    }
  } else if (p.useDetail && s.txDetail && map) {
    const detail = await bank.get(s.txDetail, true);
    if (detail) patch(mat, { txDetail: detail, detailMult: p.detailUVMultiplier ?? 1 }, 'uniform sampler2D txDetail; uniform float detailMult;',
      // Undo the alpha test/blend side of the diffuse alpha: in AC it masks where the detail (usually paint) shows.
      `{ float a = texture2D(map, vMapUv).a; diffuseColor.rgb *= pow(mix(texture2D(txDetail, vMapUv * detailMult).rgb, vec3(1.0), a), vec3(2.2)); }`, 'detail');
  }
  const layered = Object.hasOwn(mat, 'customProgramCacheKey'); // has detail textures of its own
  addRelief(mat, relief);
  const maps = mat instanceof THREE.MeshStandardMaterial && map ? await bank.data(mapsOf(src, shading)) : null;
  if (maps) addMaps(mat as THREE.MeshStandardMaterial, maps, dull);
  if (use === 'track' && cutout) {
    // Edges of cut-outs get smooth through the several samples each pixel has anyway.
    mat.alphaToCoverage = shading > 0;
    if ((mat.userData.leaf = leafy(src))) extend(mat, `leaf-${shading > 0}`, leafShader(shading > 0));
    else if (shading) extend(mat, 'edge', edgeShader);
  }
  if (shading) extend(mat, 'sky', skyShader);
  if (use === 'track' && !shading && !blend && !cutout) plain(mat, paved ? 'paved' : ground ? groundOf(ground, driven, null) : null);
  const dampen = () => { if (use === 'track' && shading && !blend) extend(mat, 'wet', wetShader); return mat; };
  if (use !== 'track' || !shading || !ground) return dampen();
  const look = paved || driven || GREEN.test(ground) || groundOf(ground, false, null) ? await bank.glance(s.txDiffuse) : null;
  const kind = paved ? 'paved' : groundOf(ground, driven, look && meanOf(look));
  if (kind) {
    // Whoever brought their own detail and relief gets only a hint of ours.
    const colour = (layered ? 0.45 : 1) * (kind === 'loose' ? coarseness(ground) : /concrete|cement|beton/i.test(ground) ? 0.6 : 1);
    extend(mat, `ground-${kind}`, groundShader(kind, { colour, lean: relief.length ? 0.35 : kind === 'loose' ? coarseness(ground) : 1, rubber: look && hasBand(look) ? 0.7 : 1 }));
  }
  else dampen();
  mat.userData.paved = kind === 'paved';
  if (kind === 'grass') {
    const names = layered && /multilayer/i.test(src.shader) ? layersOf(src) : [], [mask = null, ...layers] = await Promise.all((names.length ? [s.txMask, ...names] : []).map((n) => bank.glance(n)));
    mat.userData.turf = new Turf(look, map, level, mask, layers, magic);
  }
  return mat;
}
