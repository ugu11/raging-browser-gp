import * as THREE from 'three';

/**
 * How much of the sky the things around a place hide. It is worked out once for the ground beside the track, see skylight.ts, and
 * dims only light that comes from all around: the sun has its own shadows, so the result holds wherever the sun stands.
 *
 * One picture with layers holds it all. The first two layers are a table of the squares of ground, from the third on each layer
 * has four squares. Per point: the light left on the ground (red), the same three metres up (green), how high the things around it
 * reach (blue) and the height of the ground (alpha), so that walls and trees can be darker towards the ground they stand on.
 */
export const PX = 128, INNER = PX - 2, LAYER = PX * 2, TABLE = 2;
/** What a full blue stands for, metres. */
export const TALL = 24;

const blank = new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1);
blank.needsUpdate = true;
/** Shared by everything that is lit: x and z of the first square, squares per metre (0 while there is no map), and the lowest height in the table. */
export const sky = { map: { value: blank }, grid: { value: new THREE.Vector4() } };
export const noSky = () => { sky.map.value = blank; sky.grid.value.set(0, 0, 0, 0); };

/** What shaders need to ask the map. */
export const LOOK = `uniform highp sampler2DArray skyMap; uniform vec4 skyGrid;
  // What the map says about a place, with the height of the ground in alpha. Returns how much it counts there, 0 if nothing is known.
  float skyAt(vec2 at, out vec4 t) {
    t = vec4(1.0, 1.0, 0.0, 0.0);
    if (skyGrid.z == 0.0) return 0.0;
    vec2 c = (at - skyGrid.xy) * skyGrid.z;
    ivec2 cell = ivec2(floor(c));
    if (cell != clamp(cell, ivec2(0), ivec2(${LAYER - 1}))) return 0.0;
    vec4 a = texelFetch(skyMap, ivec3(cell, 0), 0) * 255.0;
    if (a.z < 0.5) return 0.0;
    vec4 b = texelFetch(skyMap, ivec3(cell, 1), 0) * 255.0;
    float slot = floor(a.x + a.y * 256.0 + 0.5), row = floor(mod(slot, 4.0) / 2.0);
    t = textureLod(skyMap, vec3((vec2(mod(slot, 2.0), row) * ${PX}.0 + 1.0 + fract(c) * ${INNER}.0) / ${LAYER}.0, ${TABLE}.0 + floor(slot / 4.0)), 0.0);
    t.a = skyGrid.w + (b.x + b.y * 256.0) * 0.125 + t.a * a.w;
    return a.z / 255.0;
  }
  float skyLeft(vec3 at, vec3 n) {
    vec4 t;
    // An upright thing asks for the ground in front of it, not for what is inside.
    float known = skyAt(at.xz + n.xz * 0.7, t);
    if (known == 0.0) return 1.0;
    float h = max(at.y - t.a, 0.0) * step(-0.6, n.y); // the underside of a bridge gets what comes up from the ground
    // Under a roof it stays dark all the way up, beside a wall or a tree it gets lighter.
    float top = max(6.0, t.b * ${TALL}.0), v = mix(mix(t.r, t.g, smoothstep(0.0, 3.0, h)), 1.0, smoothstep(mix(top - 1.0, 3.0, smoothstep(0.15, 0.5, t.g)), top, h));
    // A wall hides half of the sky from the ground at its foot, but not from itself.
    // And light that bounces off the ground reaches into every corner, more of it on what stands up.
    float level = smoothstep(0.2, 0.8, n.y);
    v = mix(0.42 + 0.58 * min(1.0, v * 1.25), 0.32 + 0.68 * v * v, level);
    return mix(1.0, v, known);
  }
  // Whether rain gets there, 0..1: not under a bridge or a roof, less of it under trees.
  float rainedOn(vec3 at, vec3 n) {
    vec4 t;
    float known = skyAt(at.xz + n.xz * 0.7, t);
    return mix(1.0, max(smoothstep(0.35, 0.65, t.g), smoothstep(-2.0, -1.0, at.y - t.a - t.b * ${TALL}.0)), known);
  }
  // How much of the sky is seen along a ray from the ground, and not what stands in its way.
  float skyAlong(vec3 at, vec3 ray) {
    float open = 1.0, flat_ = max(length(ray.xz), 0.05);
    for (int i = 0; i < 4; i++) {
      vec4 t; vec3 p = at + ray * (4.0 * pow(2.0, float(i)) / flat_);
      float known = skyAt(p.xz, t);
      open = min(open, 1.0 - known * (1.0 - smoothstep(0.45, 0.9, t.g)) * smoothstep(-1.0, 2.0, t.a + t.b * ${TALL}.0 - p.y));
    }
    return 0.3 + 0.7 * open;
  }`;

/** The shader edit that dims light from the sky, for materials that are lit. */
export function skyShader(shader: Pick<THREE.WebGLProgramParametersWithUniforms, 'uniforms' | 'fragmentShader'>) {
  Object.assign(shader.uniforms, { skyMap: sky.map, skyGrid: sky.grid });
  shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\n${LOOK}`)
    .replace('#include <aomap_fragment>', `#include <aomap_fragment>
      float skyOpen = skyLeft(cameraPosition - (vec4(vViewPosition, 0.0) * viewMatrix).xyz, (vec4(normal, 0.0) * viewMatrix).xyz);
      float skySeen = skyOpen;
      reflectedLight.indirectDiffuse *= skyOpen; reflectedLight.indirectSpecular *= skySeen;
      #ifdef USE_CLEARCOAT
      clearcoatSpecularIndirect *= skyOpen;
      #endif`);
}
