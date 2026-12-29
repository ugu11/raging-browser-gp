import * as THREE from 'three';

/** Seconds of wind, and how strong it is: 0 while the system asks for less motion. Moved on by the stage. */
export const wind = { value: new THREE.Vector2(0, 1) };

/** What the light of the day leaves of the colour of leaves and grass: a tint, and how much is not grey. Set by the stage. */
export const greens = { value: new THREE.Vector4(1, 1, 1, 1) };
/** The same for shaders. */
export const GREENS = 'uniform vec4 greens; vec3 inLight(vec3 c) { return mix(vec3(dot(c, vec3(0.3, 0.59, 0.11))), c, greens.w) * greens.rgb; }';

const step = 8;
/**
 * Trees in mods are flat pictures on crossed cards, and light shows it. This turns the normals of every tree outwards from its
 * middle, as on a round crown, and works out how far each part of it can sway. Models that already have such normals keep them.
 */
export function puff(g: THREE.BufferGeometry) {
  const pos = g.getAttribute('position').array, nor = g.getAttribute('normal').array as Int8Array, index = g.index!.array, n = pos.length / 3;
  // Pieces that hang together: a card, or a whole trunk.
  const root = Int32Array.from({ length: n }, (_, i) => i), find = (i: number) => { while (root[i] !== i) i = root[i] = root[root[i]!]!; return i; };
  let flat = 0, seen = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let t = 0; t + 2 < index.length; t += 3) {
    const i = index[t]!, j = index[t + 1]!, k = index[t + 2]!, r = find(i);
    root[find(j)] = r; root[find(k)] = r;
    if (t % (3 * step)) continue;
    a.fromArray(pos, i * 3); b.fromArray(pos, j * 3).sub(a); c.fromArray(pos, k * 3).sub(a); b.cross(c).normalize();
    for (const v of [i, j, k]) { flat += Math.abs(b.x * nor[v * 4]! + b.y * nor[v * 4 + 1]! + b.z * nor[v * 4 + 2]!) / 127; seen++; }
  }
  const own = flat / seen < 0.8;
  interface Piece { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number; tree: Piece | null }
  const pieces = new Map<number, Piece>();
  for (let i = 0; i < n; i++) {
    const r = find(i), x = pos[i * 3]!, y = pos[i * 3 + 1]!, z = pos[i * 3 + 2]!, p = pieces.get(r);
    if (!p) { pieces.set(r, { x0: x, x1: x, y0: y, y1: y, z0: z, z1: z, tree: null }); continue; }
    p.x0 = Math.min(p.x0, x); p.x1 = Math.max(p.x1, x); p.y0 = Math.min(p.y0, y); p.y1 = Math.max(p.y1, y); p.z0 = Math.min(p.z0, z); p.z1 = Math.max(p.z1, z);
  }
  // Those in the same place are one tree, the largest first.
  const CELL = 4, grid = new Map<string, Piece[]>(), mid = (p: Piece) => [(p.x0 + p.x1) / 2, (p.z0 + p.z1) / 2] as const, wide = (p: Piece) => Math.hypot(p.x1 - p.x0, p.z1 - p.z0) / 2;
  const all = [...pieces.values()].sort((p, q) => (q.y1 - q.y0) * wide(q) - (p.y1 - p.y0) * wide(p));
  for (const p of all) { const [x, z] = mid(p), k = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`, l = grid.get(k); if (l) l.push(p); else grid.set(k, [p]); }
  for (const p of all) {
    if (p.tree) continue;
    p.tree = p;
    const [x, z] = mid(p), reach = Math.min(CELL, p.y1 - p.y0 > 2.5 ? wide(p) * 0.6 : 2.2), i = Math.floor(x / CELL), j = Math.floor(z / CELL);
    // A long row of trees on one card has no middle to turn away from.
    if (wide(p) > (p.y1 - p.y0) * 1.1) continue;
    for (let u = i - 1; u <= i + 1; u++) for (let v = j - 1; v <= j + 1; v++) for (const q of grid.get(`${u},${v}`) ?? []) {
      if (q.tree) continue;
      const [qx, qz] = mid(q);
      if (Math.hypot(qx - x, qz - z) < reach && q.y0 < p.y1 + 1 && q.y1 > p.y0 - 1) q.tree = p;
    }
  }
  const whole = new Map<Piece, Piece>();
  for (const p of all) {
    const w = whole.get(p.tree!);
    if (!w) { whole.set(p.tree!, { ...p }); continue; }
    w.x0 = Math.min(w.x0, p.x0); w.x1 = Math.max(w.x1, p.x1); w.y0 = Math.min(w.y0, p.y0); w.y1 = Math.max(w.y1, p.y1); w.z0 = Math.min(w.z0, p.z0); w.z1 = Math.max(w.z1, p.z1);
  }
  for (let i = 0; i < n; i++) {
    const t = whole.get(pieces.get(find(i))!.tree!)!, [x, z] = mid(t), high = Math.max(0.2, t.y1 - t.y0), r = Math.max(0.2, wide(t)), up = (pos[i * 3 + 1]! - t.y0) / high;
    if (!own) {
      const row = r > high * 1.1;
      a.set(row ? (nor[i * 4]! / 127) * 0.6 : (pos[i * 3]! - x) / r, (up - 0.45) * (row ? 0.8 : 1.5) + (row ? 0.6 : 0.35), row ? (nor[i * 4 + 2]! / 127) * 0.6 : (pos[i * 3 + 2]! - z) / r).normalize();
      nor[i * 4] = a.x * 127; nor[i * 4 + 1] = a.y * 127; nor[i * 4 + 2] = a.z * 127;
    }
    nor[i * 4 + 3] = up ** 1.5 * Math.min(1, high / 8) * 127;
  }
  // The fourth number of each normal is free, so swaying takes no memory.
  const both = new THREE.InterleavedBuffer(nor, 4);
  g.setAttribute('normal', new THREE.InterleavedBufferAttribute(both, 3, 0, true)).setAttribute('sway', new THREE.InterleavedBufferAttribute(both, 1, 3, true));
}

type Shader = Pick<THREE.WebGLProgramParametersWithUniforms, 'uniforms' | 'vertexShader' | 'fragmentShader'>;
/**
 * The shader edit for the edges of cut-outs that go by coverage. Smaller copies of the picture average the gaps in, and fewer and
 * fewer points would pass the test, so far away alpha gets a push, but not at the rim of the picture, where the opposite side
 * bleeds in. The edge is as wide as a pixel, with its middle about where the test is.
 */
export function edgeShader(shader: Shader) {
  shader.fragmentShader = shader.fragmentShader.replace('#include <alphatest_fragment>', `float inside = 1.0;
      #ifdef USE_MAP
      { vec2 px = vMapUv * vec2(textureSize(map, 0)), h = dFdx(px), v = dFdy(px); inside = smoothstep(1.0, 3.0, (0.5 - abs(fract(vMapUv.y) - 0.5)) / max(fwidth(vMapUv.y), 1e-6));
        diffuseColor.a *= 1.0 + 0.13 * inside * max(0.0, log2(max(dot(h, h), dot(v, v)))); }
      #endif
      #ifdef USE_ALPHATEST
      diffuseColor.a = saturate((diffuseColor.a - alphaTest) / max(fwidth(diffuseColor.a), 0.001) + 0.35 * inside);
      if (diffuseColor.a == 0.0) discard;
      #endif`);
}

/** The shader edit for leaves. With `full`, light comes through them, they move, and they do not thin out in the distance. */
export const leafShader = (full: boolean) => (shader: Shader) => {
  // One normal for both sides, and in the middle of what is seen the crown bulges towards the viewer.
  shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_begin>', 'float faceDirection = 1.0; vec3 normal = normalize(normalize(vNormal) + vec3(0.0, 0.0, 0.55)), nonPerturbedNormal = normal;');
  // Less like paint, and as green as the grass is. Without shadows nothing darkens the inside of a crown, so all of it is a little darker.
  shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
      { vec3 c = diffuseColor.rgb; float lum = dot(c, vec3(0.3, 0.59, 0.11)), pure = 1.0 - min(c.r, min(c.g, c.b)) / max(max(c.r, max(c.g, c.b)), 0.001);
        diffuseColor.rgb = mix(c, lum * vec3(0.72, 1.12, 0.6), 0.3 * smoothstep(0.5, 0.85, pure))${full ? '' : ' * 0.6'};
        diffuseColor.rgb = inLight(diffuseColor.rgb); }`).replace('#include <common>', `#include <common>\n${GREENS}`);
  shader.uniforms.greens = greens;
  if (!full) return;
  shader.uniforms.wind = wind;
  shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nattribute float sway; uniform vec2 wind;')
    .replace('#include <begin_vertex>', `#include <begin_vertex>
      { vec2 at = transformed.xz; float gust = 0.6 + 0.4 * sin(wind.x * 0.5 + at.x * 0.02 + at.y * 0.013);
        transformed.xz += sway * wind.y * gust * (vec2(0.07, 0.05) * sin(wind.x * 1.3 + at.x * 0.13 + at.y * 0.09) + vec2(0.02, -0.025) * sin(wind.x * 3.7 + at.x * 0.9 + at.y * 1.1)); }`)
    // A crown is not a wall to itself: what is just inside it stays lit.
    .replace('#include <shadowmap_vertex>', `#include <shadowmap_vertex>
      #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
      #pragma unroll_loop_start
      for ( int i = 0; i < NUM_DIR_LIGHT_SHADOWS; i ++ ) {
        vDirectionalShadowCoord[ i ].z -= 3.0 * length(vec3(directionalShadowMatrix[ i ][0].z, directionalShadowMatrix[ i ][1].z, directionalShadowMatrix[ i ][2].z));
      }
      #pragma unroll_loop_end
      #endif`);
  shader.fragmentShader = shader.fragmentShader.replace('#include <lights_lambert_pars_fragment>', `#include <lights_lambert_pars_fragment>
      void RE_Direct_Leaf(const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in LambertMaterial material, inout ReflectedLight reflectedLight) {
        float facing = dot(geometryNormal, directLight.direction), against = saturate(-dot(geometryViewDir, directLight.direction));
        // Leaves glow where the crown is thin, which is towards its outline. Trunks do not.
        vec3 c = material.diffuseColor;
        float thin = 1.0 - 0.6 * saturate(dot(geometryNormal, geometryViewDir)), green = smoothstep(0.0, 0.3, 1.0 - max(c.r, c.b) / max(c.g, 0.001));
        float front = saturate((facing + 0.2) / 1.2), through = green * thin * (0.06 * saturate(0.6 - facing) + 0.32 * pow(against, 10.0));
        reflectedLight.directDiffuse += directLight.color * BRDF_Lambert(c) * (front * 0.8 + through * vec3(0.75, 1.2, 0.5));
      }
      #undef RE_Direct
      #define RE_Direct RE_Direct_Leaf`);
  edgeShader(shader);
};
