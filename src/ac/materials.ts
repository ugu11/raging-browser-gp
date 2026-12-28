import * as THREE from 'three';
import { decodeBlocks, isDds, parseDds, type Dds } from './dds.ts';
import type { Kn5, Kn5Material } from './kn5.ts';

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

function ddsTexture(dds: Dds, gpu: GpuSupport, maxSize: number): THREE.Texture {
  // Dropping the top mips is a free way to fit big mod textures in memory.
  let mips = dds.mips;
  while (mips.length > 1 && Math.max(mips[0]!.width, mips[0]!.height) > maxSize) mips = mips.slice(1);
  const base = mips[0]!;
  if (dds.format !== 'rgba') {
    const [family, format] = GPU_FORMATS[dds.format];
    if (gpu[family] && base.width % 4 === 0 && base.height % 4 === 0) {
      const t = new THREE.CompressedTexture(mips as never, base.width, base.height, format as THREE.CompressedPixelFormat);
      t.minFilter = mips.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
      return t;
    }
    if (dds.format === 'bc4' || dds.format === 'bc5' || dds.format === 'bc7') throw new Error(`${dds.format} textures are not supported on this device`);
  }
  const data = dds.format === 'rgba' ? base.data : decodeBlocks(base, dds.format);
  const t = new THREE.DataTexture(data as Uint8Array<ArrayBuffer>, base.width, base.height, THREE.RGBAFormat);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  return t;
}

/** Decodes textures on demand; ones no material uses are never touched. */
export class TextureBank {
  private cache = new Map<string, Promise<THREE.Texture | null>>();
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
  private async decode(name: string, raw: boolean): Promise<THREE.Texture | null> {
    const data = await this.load(name);
    if (!data?.length) return null;
    let t: THREE.Texture;
    if (isDds(data)) t = ddsTexture(parseDds(data), this.gpu, this.limits.maxSize);
    else {
      const blob = new Blob([data as Uint8Array<ArrayBuffer>]);
      const opts: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
      let bmp = await createImageBitmap(blob, opts);
      const scale = this.limits.maxSize / Math.max(bmp.width, bmp.height);
      if (scale < 1) {
        const small = await createImageBitmap(blob, { ...opts, resizeWidth: Math.max(1, Math.round(bmp.width * scale)), resizeHeight: Math.max(1, Math.round(bmp.height * scale)), resizeQuality: 'medium' });
        bmp.close();
        bmp = small;
      }
      t = new THREE.Texture(bmp);
    }
    t.name = name;
    t.flipY = false;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = this.limits.anisotropy;
    t.colorSpace = raw ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  }
  async dispose() { for (const p of this.cache.values()) (await p)?.dispose(); }
}

const HIDDEN_SHADERS = /broken|fakeshadow|fakecarshadow/i;
export const isHiddenMaterial = (m: Kn5Material | undefined) => !!m && HIDDEN_SHADERS.test(m.shader);

/**
 * AC blends its detail layers in gamma space. Layer textures are therefore sampled raw and the
 * combined value is converted once, which matches the original look and costs one pow().
 */
function patch(mat: THREE.Material, uniforms: Record<string, unknown>, decl: string, body: string, key: string) {
  mat.onBeforeCompile = (shader) => {
    for (const [k, v] of Object.entries(uniforms)) shader.uniforms[k] = { value: v };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${decl}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${body}`);
  };
  mat.customProgramCacheKey = () => key;
}

/** Runs on top of any earlier patch: broad patches of lighter and darker ground, so tiled textures stop showing their grid. */
function weather(mat: THREE.Material, strength: number) {
  const before = mat.onBeforeCompile, key = mat.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    before.call(mat, shader, renderer);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vGround;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvGround = (modelMatrix * vec4(transformed, 1.0)).xz;');
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
      varying vec2 vGround;
      float gHash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
      float gNoise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(gHash(i), gHash(i + vec2(1, 0)), f.x), mix(gHash(i + vec2(0, 1)), gHash(i + vec2(1, 1)), f.x), f.y); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
      diffuseColor.rgb *= 1.0 + ${strength.toFixed(2)} * (gNoise(vGround * 0.035) + gNoise(vGround * 0.13) * 0.6 + gNoise(vGround * 0.6) * 0.3 - 0.95);`);
  };
  mat.customProgramCacheKey = () => `${key}|weather${strength}`;
}
const PAVED = /asph|tarmac|road|track|concrete|pit_?lane|runoff/i, GREEN = /grass|terrain|ground|field|sand|gravel|dirt/i;

export async function buildMaterial(kn5: Kn5, index: number, bank: TextureBank, use: 'track' | 'car', transparentMesh: boolean): Promise<THREE.Material> {
  const src = kn5.materials[index];
  if (!src) return new THREE.MeshLambertMaterial({ color: 0x888888 });
  const p = src.props, s = src.samplers;
  const cutout = src.alphaTested || src.blend === 2 || /tree|grass$/i.test(src.shader);
  const blend = !cutout && (src.blend === 1 || transparentMesh);
  const map = await bank.get(s.txDiffuse);
  const level = THREE.MathUtils.clamp(((p.ksAmbient ?? 0.4) + (p.ksDiffuse ?? 0.4)) * 1.15, 0.45, 1.15);
  const common = {
    name: src.name, map, color: new THREE.Color().setScalar(map ? level : 0.5 * level),
    alphaTest: cutout ? 0.4 : 0, transparent: blend, depthWrite: !blend,
    side: cutout ? THREE.DoubleSide : THREE.FrontSide,
    polygonOffset: blend, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  };
  let mat: THREE.MeshLambertMaterial | THREE.MeshStandardMaterial;
  const shading = bank.limits.shading ?? 0, ground = !cutout && !blend && map ? `${src.name} ${s.txDiffuse}` : '';
  const paved = use === 'track' && PAVED.test(ground) && !GREEN.test(ground);
  if (use === 'track' && !(paved && shading)) mat = new THREE.MeshLambertMaterial(common);
  else if (use === 'track') {
    // Asphalt: dull from above, but it catches the sun and the sky at the low angles a driver sees.
    mat = new THREE.MeshStandardMaterial({ ...common, roughness: 0.66, metalness: 0, bumpMap: shading === 2 ? map : null, bumpScale: 1.6 });
    mat.color.multiplyScalar(0.72);
  } else {
    const shiny = THREE.MathUtils.clamp(p.fresnelMaxLevel ?? (/reflection|multimap|windscreen/i.test(src.shader) ? 0.4 : 0), 0, 1);
    const gloss = THREE.MathUtils.clamp((p.ksSpecularEXP ?? 10) / 250, 0, 1);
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
      const uniforms: Record<string, unknown> = { txMask: mask, magicMult: p.magicMult ?? 1 };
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
  if (use === 'track' && shading && (paved || GREEN.test(ground))) weather(mat, paved ? 0.16 : 0.34);
  return mat;
}
