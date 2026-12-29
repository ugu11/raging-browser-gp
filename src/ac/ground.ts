import * as THREE from 'three';
import { greens, GREENS } from './foliage.ts';
import type { Ground } from './surface.ts';
import { MIRRORED, wet, WET_ROAD } from './wet.ts';

/**
 * Close-up detail for ground of any mod. It comes from two small tiling pictures rather than from noise worked out per
 * pixel: their mipmaps average the detail away exactly as fast as it gets too small to see, so it cannot shimmer, and a few
 * texture reads cost less than hashing.
 */
const wrap = (i: number, n: number) => ((i % n) + n) % n;
function random(seed: number) { return () => (seed = (seed * 16807) % 2147483647) / 2147483647; }

/** Smooth noise that tiles, `per` bumps across, added to `out`. */
function bumps(out: Float32Array, size: number, per: number, amount: number, seed: number) {
  const r = random(seed), grid = Float32Array.from({ length: per * per }, r), ease = (t: number) => t * t * (3 - 2 * t);
  for (let y = 0; y < size; y++) {
    const v = (y / size) * per, j = Math.floor(v), g = ease(v - j), a = j * per, b = ((j + 1) % per) * per;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * per, i = Math.floor(u), f = ease(u - i), k = (i + 1) % per;
      out[y * size + x]! += amount * ((grid[a + i]! * (1 - f) + grid[a + k]! * f) * (1 - g) + (grid[b + i]! * (1 - f) + grid[b + k]! * f) * g);
    }
  }
}
/** Shifts and scales to an average of exactly 0.5, which is what leaves the mod's own brightness alone, and the given spread. */
function settle(a: Float32Array, spread: number) {
  let sum = 0, sq = 0;
  for (const v of a) sum += v;
  const mean = sum / a.length;
  for (const v of a) sq += (v - mean) ** 2;
  const k = spread / (Math.sqrt(sq / a.length) || 1);
  for (let i = 0; i < a.length; i++) a[i] = 0.5 + Math.min(0.5, Math.max(-0.5, (a[i]! - mean) * k));
  return a;
}
/** Slopes of a height in texels, as the lean of a surface. */
function slopes(h: Float32Array, size: number, steep: number) {
  const x = new Float32Array(h.length), y = new Float32Array(h.length);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const k = j * size + i;
    x[k] = 0.5 + steep * (h[j * size + wrap(i + 1, size)]! - h[j * size + wrap(i - 1, size)]!);
    y[k] = 0.5 + steep * (h[wrap(j + 1, size) * size + i]! - h[wrap(j - 1, size) * size + i]!);
  }
  return [x, y] as const;
}
function picture(size: number, channels: readonly Float32Array[]) {
  const data = new Uint8Array(size * size * 4);
  channels.forEach((c, k) => { for (let i = 0; i < c.length; i++) data[i * 4 + k] = Math.min(255, Math.max(0, Math.round(c[i]! * 255))); });
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}
/** Loose stones, `per` across, that hardly touch: outlines shared by neighbours would read as cracks. Each has a size, a height and a tone of its own. */
function stones(size: number, per: number, seed: number, fill: number, height: Float32Array, tone: Float32Array) {
  const r = random(seed), at = Float32Array.from({ length: per * per * 5 }, r), cell = size / per;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / cell, v = (y + 0.5) / cell, i = Math.floor(u), j = Math.floor(v);
    let one = 81, mine = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const s = (wrap(j + b, per) * per + wrap(i + a, per)) * 5, d = ((i + a + at[s]! - u) ** 2 + (j + b + at[s + 1]! - v) ** 2) / (fill * (0.35 + 0.65 * at[s + 4]!)) ** 2;
      if (d < one) { one = d; mine = s; }
    }
    const top = Math.min(1, Math.max(0, 1 - one) * 1.6), k = y * size + x;
    height[k]! += top * (0.35 + 0.65 * at[mine + 2]!);
    tone[k]! += top * (0.3 + 0.9 * at[mine + 3]! ** 1.6);
  }
}

const SIZE = 512;
const PAINT: Record<Ground, () => THREE.Texture> = {
  // Chips of stone in black tar, a few of them pale.
  paved() {
    const h = new Float32Array(SIZE * SIZE), tone = new Float32Array(SIZE * SIZE);
    stones(SIZE, 110, 5, 0.75, h, tone); stones(SIZE, 170, 7, 0.7, h, tone);
    bumps(h, SIZE, 60, 0.7, 21); bumps(tone, SIZE, 128, 0.7, 23); bumps(tone, SIZE, 30, 0.45, 24);
    return picture(SIZE, [...slopes(h, SIZE, 0.26), settle(tone, 0.18)]);
  },
  // Stones of two sizes with grit between them.
  loose() {
    const h = new Float32Array(SIZE * SIZE), tone = new Float32Array(SIZE * SIZE), big = new Float32Array(SIZE * SIZE), dye = new Float32Array(SIZE * SIZE);
    stones(SIZE, 90, 9, 0.8, h, tone); stones(SIZE, 34, 13, 0.62, big, dye);
    for (let i = 0; i < h.length; i++) { h[i] = h[i]! * 0.6 + big[i]! * 1.5; tone[i] = tone[i]! * 0.7 + dye[i]! * 0.8; }
    bumps(h, SIZE, 12, 0.8, 27); bumps(tone, SIZE, 16, 0.4, 29);
    return picture(SIZE, [...slopes(h, SIZE, 0.26), settle(tone, 0.2)]);
  },
  // Blades lying over each other, the upper ones lighter.
  grass() {
    const h = new Float32Array(SIZE * SIZE), r = random(17), count = 9000;
    for (let n = 0; n < count; n++) {
      const a = r() * 6.2832, bend = (r() - 0.5) * 0.09, long = 14 + r() * 20, lit = 0.25 + 0.75 * (n / count) * (0.5 + 0.5 * r());
      let x = r() * SIZE, y = r() * SIZE;
      for (let t = 0; t < long; t++) {
        const way = a + bend * t;
        x += Math.cos(way); y += Math.sin(way);
        for (const s of [0, 1]) h[wrap(Math.round(y + Math.cos(way) * s), SIZE) * SIZE + wrap(Math.round(x - Math.sin(way) * s), SIZE)] = lit * (0.55 + 0.45 * (t / long));
      }
    }
    const tone = h.slice();
    bumps(tone, SIZE, 14, 0.3, 31);
    return picture(SIZE, [...slopes(h, SIZE, 0.16), settle(tone, 0.2)]);
  },
};
const made = new Map<string, THREE.Texture>();
const once = (key: string, make: () => THREE.Texture) => { let t = made.get(key); if (!t) made.set(key, (t = make())); return t; };
/** Close-up detail: the lean of the surface in red and green, light and dark in blue. Shared by all materials and kept. */
export const grainOf = (kind: Ground) => once(kind, PAINT[kind]);
/** Soft blotches of every size: two unrelated ones in red and green, the lean of the first in blue and alpha. */
export const patches = () => once('patches', () => {
  const size = 256, [a, b] = [1, 2].map((s) => {
    const f = new Float32Array(size * size);
    [4, 9, 19, 41, 83].forEach((per, i) => bumps(f, size, per, 0.62 ** i, s * 100 + i));
    return settle(f, 0.17);
  }) as [Float32Array, Float32Array];
  return picture(size, [a, b, ...slopes(a, size, 3)]);
});

/** Natural colour of grass: less like paint, with drier patches. The blades use it too, or they would stand out from the ground they grow on. */
export const TURF_TINT = `uniform sampler2D gPatches; ${GREENS}
  vec3 turfTint(vec3 c, vec2 at) {
    float big = texture2D(gPatches, at * 0.0093).r, mid = texture2D(gPatches, at.yx * 0.071).g;
    float lum = dot(c, vec3(0.3, 0.59, 0.11)), most = max(c.r, max(c.g, c.b)), pure = 1.0 - min(c.r, min(c.g, c.b)) / max(most, 0.001);
    c = mix(c, lum * vec3(1.03, 1.05, 0.66), 0.1 + 0.36 * smoothstep(0.5, 0.85, pure));
    float dry = smoothstep(0.55, 0.82, big * 0.62 + mid * 0.38);
    return inLight(mix(c * vec3(0.88, 0.96, 0.9), lum * vec3(1.5, 1.22, 0.64), dry * 0.55) * (0.8 + 0.4 * mid));
  }`;

/** What each kind does to the colour. `gGrain` is its close-up detail, `gMuch` how much of it is wanted. */
const BODY: Record<Ground, string> = {
  grass: `vec4 gGrain = texture2D(gDetail, gAt * 0.63);
    float gClump = texture2D(gPatches, gTurn * gAt * 0.41).g;
    diffuseColor.rgb = turfTint(diffuseColor.rgb, gAt) * (1.0 + ((gGrain.b - 0.5) * 1.5 + (gClump - 0.5) * 0.45) * gMuch.x);
    // Under the blades it is dark.
    diffuseColor.rgb *= 1.0 - gBlades.x * (1.0 - smoothstep(0.15, 0.8, length(vViewPosition) / gBlades.y));
    gLean = (gGrain.rg - 0.5) * 1.1 * gMuch.y;`,
  loose: `vec4 gGrain = texture2D(gDetail, gAt * 0.55), gLump = texture2D(gPatches, gTurn * gAt * 0.23);
    float gBig = texture2D(gPatches, gAt * 0.013).g, gFar = texture2D(gDetail, gTurn * gAt * 0.13).b;
    diffuseColor.rgb *= (1.0 + (gBig - 0.5) * 0.4 + (gLump.r - 0.5) * 0.36) * (1.0 + ((gGrain.b - 0.5) * 1.1 + (gFar - 0.5) * 0.45) * gMuch.x);
    gLean = ((gGrain.rg - 0.5) * 1.5 + (gLump.ba - 0.5) * 0.7) * gMuch.y;`,
  // vLine is where this is on the racing line, see rubber.ts: metres beside it, metres along it, how rubbered, metres to the edge.
  paved: `vec4 gGrain = texture2D(gDetail, gAt * 0.83);
    vec2 gBroad = texture2D(gPatches, gAt * 0.014).rg, gMid = texture2D(gPatches, gTurn * gAt * 0.108).rg;
    float gFar = texture2D(gDetail, gTurn * gAt * 0.17).b, gOn = smoothstep(0.0, 0.15, vLine.z);
    // Tyres draw everything on a road out along it.
    float gStreak = texture2D(gPatches, vec2(vLine.x * 0.23, vLine.y * 0.011)).r;
    float gBand = exp(-vLine.x * vLine.x * 0.3), gTracks = exp(-pow(abs(abs(vLine.x) - 0.8) * 2.4, 2.0));
    gRubber = clamp(gOn * vLine.z * gRub * (0.62 * gBand + 0.38 * gTracks) * (0.45 + 1.1 * gStreak), 0.0, 1.0);
    diffuseColor.rgb *= (1.0 + (gBroad.r - 0.5) * 0.34 + (gMid.g - 0.5) * 0.2 + (gStreak - 0.5) * 0.22 * gOn - 0.09 * smoothstep(0.5, 0.66, gBroad.g))
      * (1.0 + ((gGrain.b - 0.5) * 0.95 + (gFar - 0.5) * 0.34) * gMuch.x * (1.0 - 0.45 * gRubber));
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.36, 0.37, 0.4), gRubber);
    // Dirt gathers where nobody drives.
    float gDirt = gOn * smoothstep(-5.0, -1.5, vLine.w) * (1.0 - smoothstep(0.1, 1.5, vLine.w + (gMid.r - 0.5) * 2.4)) * (1.0 - gRubber);
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.22, 1.12, 0.92) + vec3(0.014, 0.011, 0.006), gDirt * 0.7);
    gLean = (gGrain.rg - 0.5) * 0.6 * gMuch.y * (1.0 - 0.5 * gRubber);
    // Little of it follows the blotches: towards a low sun they would look like puddles.
    gGloss = (gBroad.r - 0.5) * 0.07 - (gGrain.b - 0.5) * 0.25 * gMuch.x - 0.02 * gRubber + 0.05 * gDirt;
    ${WET_ROAD}`,
};

/** How much darker the ground is among blades, 0 where there are none, and how far they reach. Shared by all grass. */
export const blades = { value: new THREE.Vector2(0, 1) };
/** `colour` and `lean` scale the close-up detail, for materials that bring their own; `rubber` the band along the racing line. */
export interface GroundAmount { colour: number; lean: number; rubber: number }
/** The shader edit that adds the detail. Its text depends on `kind` alone. */
export const groundShader = (kind: Ground, much: GroundAmount) => (shader: THREE.WebGLProgramParametersWithUniforms) => {
  Object.assign(shader.uniforms, { gPatches: { value: patches() }, gDetail: { value: grainOf(kind) }, gMuch: { value: new THREE.Vector2(much.colour, much.lean) }, gRub: { value: much.rubber }, gBlades: blades, greens, wet });
  const paved = kind === 'paved', declare = `varying vec3 vGround;${paved ? ' varying vec4 vLine; varying float vLow;' : ''}`;
  shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\n${paved ? 'attribute vec4 line; attribute float low; ' : ''}${declare}`)
    .replace('#include <project_vertex>', `#include <project_vertex>
      vGround = vec3((modelMatrix * vec4(transformed, 1.0)).xz, abs(normalize(mat3(modelMatrix) * normal).y));${paved ? ' vLine = line; vLow = low;' : ''}`);
  shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
      ${declare} uniform sampler2D gDetail; uniform vec2 gMuch; uniform float gRub; uniform vec3 wet;
      ${kind === 'grass' ? `uniform vec2 gBlades; ${TURF_TINT}` : 'uniform sampler2D gPatches;'}`)
    .replace('#include <color_fragment>', `#include <color_fragment>
      vec2 gAt = vGround.xy, gLean = vec2(0.0); float gRubber = 0.0, gGloss = 0.0, gWet = 0.0, gPool = 0.0, gSmooth = 0.0;
      // Seen from above, all of this would be drawn out into stripes on a wall.
      float gFlat = smoothstep(0.55, 0.8, vGround.z); vec3 gWas = diffuseColor.rgb;
      const mat2 gTurn = mat2(0.8, 0.6, -0.6, 0.8);
      { ${BODY[kind].replace(/^\s*\/\/.*\n/gm, '')} }
      ${paved ? '' : `diffuseColor.rgb *= 1.0 - ${kind === 'loose' ? 0.42 : 0.24} * wet.x;`}
      diffuseColor.rgb = mix(gWas, diffuseColor.rgb, gFlat); gLean *= gFlat;`)
    .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + gGloss * gFlat, 0.3, 1.0);\nroughnessFactor = mix(roughnessFactor, 0.13, gSmooth * gFlat);')
    .replace('reflectedLight.indirectSpecular *= skySeen;', (all) => (paved ? `${MIRRORED}\n${all}` : all))
    // After any normal map, whose own bumps stay.
    .replace(/#include <lights_(physical|lambert)_fragment>/, (all) => `normal = mix(normal, nonPerturbedNormal, gPool);
normal = normalize(normal - mat3(viewMatrix) * vec3(gLean.x, 0.0, gLean.y));\n${all}`);
};
