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

const LOOK = `uniform highp sampler2DArray skyMap; uniform vec4 skyGrid;
  float skyLeft(vec3 at, vec3 n) {
    if (skyGrid.z == 0.0) return 1.0;
    // An upright thing asks for the ground in front of it, not for what is inside.
    vec2 c = (at.xz + n.xz * 0.7 - skyGrid.xy) * skyGrid.z;
    ivec2 cell = ivec2(floor(c));
    if (cell != clamp(cell, ivec2(0), ivec2(${LAYER - 1}))) return 1.0;
    vec4 a = texelFetch(skyMap, ivec3(cell, 0), 0) * 255.0;
    if (a.z < 0.5) return 1.0;
    vec4 b = texelFetch(skyMap, ivec3(cell, 1), 0) * 255.0;
    float slot = floor(a.x + a.y * 256.0 + 0.5), row = floor(mod(slot, 4.0) / 2.0);
    vec4 t = textureLod(skyMap, vec3((vec2(mod(slot, 2.0), row) * ${PX}.0 + 1.0 + fract(c) * ${INNER}.0) / ${LAYER}.0, ${TABLE}.0 + floor(slot / 4.0)), 0.0);
    float h = max(at.y - skyGrid.w - (b.x + b.y * 256.0) * 0.125 - t.a * a.w, 0.0) * step(-0.6, n.y); // the underside of a bridge gets what comes up from the ground
    // Under a roof it stays dark all the way up, beside a wall or a tree it gets lighter.
    float top = max(6.0, t.b * ${TALL}.0), v = mix(mix(t.r, t.g, smoothstep(0.0, 3.0, h)), 1.0, smoothstep(mix(top - 1.0, 3.0, smoothstep(0.15, 0.5, t.g)), top, h));
    // A wall hides half of the sky from the ground at its foot, but not from itself.
    // And light that bounces off the ground reaches into every corner, more of it on what stands up.
    float level = smoothstep(0.2, 0.8, n.y);
    v = mix(0.42 + 0.58 * min(1.0, v * 1.25), 0.32 + 0.68 * v * v, level);
    return mix(1.0, v, a.z / 255.0);
  }`;

/** The shader edit that dims light from the sky, for materials that are lit. */
export function skyShader(shader: Pick<THREE.WebGLProgramParametersWithUniforms, 'uniforms' | 'fragmentShader'>) {
  Object.assign(shader.uniforms, { skyMap: sky.map, skyGrid: sky.grid });
  shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\n${LOOK}`)
    .replace('#include <aomap_fragment>', `#include <aomap_fragment>
      float skyOpen = skyLeft(cameraPosition - (vec4(vViewPosition, 0.0) * viewMatrix).xyz, (vec4(normal, 0.0) * viewMatrix).xyz);
      reflectedLight.indirectDiffuse *= skyOpen; reflectedLight.indirectSpecular *= skyOpen;
      #ifdef USE_CLEARCOAT
      clearcoatSpecularIndirect *= skyOpen;
      #endif`);
}
