import * as THREE from 'three';
import { greens } from './foliage.ts';
import type { Ground } from './surface.ts';

/** How wet everything is, 0 to 1, seconds of rain for the rings on puddles (0 while they stand still), and whether reflections look for what stands beside the road. Set by the stage. */
export const wet = { value: new THREE.Vector3() };

type Shader = Pick<THREE.WebGLProgramParametersWithUniforms, 'uniforms' | 'fragmentShader'>;
/**
 * The shader edit that darkens what gets wet and gives it a dull gloss, for whatever is not ground. What lies flat gets wetter than
 * what stands. It goes on top of the edit in shade.ts, which knows what is under a roof.
 */
export function wetShader(shader: Shader) {
  shader.uniforms.wet = wet;
  shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nuniform vec3 wet;')
    .replace('#include <color_fragment>', `#include <color_fragment>
      float soaked = 0.0;
      if (wet.x > 0.0) {
        vec3 up = (vec4(normalize(vNormal), 0.0) * viewMatrix).xyz;
        soaked = wet.x * rainedOn(cameraPosition - (vec4(vViewPosition, 0.0) * viewMatrix).xyz, up) * (0.72 + 0.28 * smoothstep(0.2, 0.8, up.y));
        diffuseColor.rgb *= 1.0 - 0.55 * soaked;
      }`)
    .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, min(roughnessFactor, 0.34), soaked);')
    // Materials without reflections get at least the pale sheen that water has at low angles.
    .replace('#include <opaque_fragment>', `#if defined(USE_FOG) && !defined(STANDARD) && !defined(USE_ALPHATEST)
      { float low = 1.0 - saturate(dot(normal, normalize(vViewPosition))); outgoingLight += fogColor * soaked * skyOpen * (0.03 + 0.42 * low * low * low * low); }
      #endif
      #include <opaque_fragment>`);
}

/**
 * What water does to asphalt. A film darkens it and smooths it a little; where cars have driven it thinner, less so. Water stands in
 * hollows, along the edges and where the road is level, never on the racing line. `vLow` is how far this lies below the road around
 * it, in metres, see rubber.ts. It runs inside the block of ground.ts and knows its blotches.
 */
export const WET_ROAD = `if (wet.x > 0.0) {
      gWet = wet.x * rainedOn(cameraPosition - (vec4(vViewPosition, 0.0) * viewMatrix).xyz, vec3(0.0, 1.0, 0.0)) * gFlat;
      float gDry = gOn * exp(-vLine.x * vLine.x * 0.2);
      float gLevel = (gBroad.g - 0.5) * 0.8 + (gMid.r - 0.5) * 0.55 + clamp(vLow * 2.2, -0.25, 0.06) + 0.12 * gOn * (1.0 - smoothstep(0.3, 2.2, vLine.w)) - 0.45 * gDry;
      gPool = gWet * smoothstep(0.13, 0.2, gLevel) * smoothstep(0.985, 0.998, vGround.z);
      float gFilm = gWet * (0.75 + 0.25 * smoothstep(-0.15, 0.13, gLevel)) * (1.0 - 0.35 * gDry);
      diffuseColor.rgb *= 1.0 - 0.64 * gFilm - 0.08 * gPool;
      // Dust and tar brown go with the dry look.
      diffuseColor.rgb = mix(diffuseColor.rgb, dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11)) * vec3(0.96, 1.0, 1.06), 0.6 * gFilm);
      gSmooth = mix(0.62 * gFilm, 1.0, gPool);
      gLean *= 1.0 - 0.5 * gFilm;
      gLean = mix(gLean, (texture2D(gPatches, gAt * 0.9 + wet.y * vec2(0.11, 0.07)).ba - 0.5) * 0.05, gPool);
    }`;

/** Reflections of what is beside the road, which the sky in the reflection map knows nothing of: a few steps along the ray through the map in shade.ts. */
export const MIRRORED = `if (gWet > 0.0) {
        vec3 gAtNow = cameraPosition - (vec4(vViewPosition, 0.0) * viewMatrix).xyz, gRay = (vec4(reflect(-normalize(vViewPosition), normal), 0.0) * viewMatrix).xyz;
        float gFree = wet.z > 0.0 ? skyAlong(gAtNow, normalize(vec3(gRay.x, max(gRay.y, 0.02), gRay.z))) : skyOpen;
        // Between the pools every chip of stone hides some of the sky from the next.
        skySeen = mix(skyOpen, gFree, gWet) * (1.0 - 0.45 * gWet * (1.0 - gPool));
      }`;

/** Kinds of ground that Low, which has no shader edits, can still darken by its colour. */
const typical = new THREE.Vector3(0.1, 0.17, 0.05), tint = new THREE.Color();
export function plain(mat: THREE.Material & { color: THREE.Color }, kind: Ground | null) { mat.userData.plain = { kind, dry: mat.color.clone() }; }
/** Does for a track on Low what the shaders do elsewhere. */
export function dress(group: THREE.Object3D) {
  const { x: tr, y: tg, z: tb, w: left } = greens.value, lum = typical.dot(new THREE.Vector3(0.3, 0.59, 0.11)), damp = wet.value.x;
  const green = [tr, tg, tb].map((t, i) => (t * (lum + (typical.getComponent(i) - lum) * left)) / typical.getComponent(i)) as [number, number, number];
  for (const { material: m } of group.children as THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>[]) {
    const p = m.userData.plain as { kind: Ground | null; dry: THREE.Color } | undefined;
    if (!p) continue;
    m.color.copy(p.dry).multiplyScalar(1 - damp * (p.kind === 'paved' ? 0.34 : 0.25));
    if (p.kind === 'grass') m.color.multiply(tint.setRGB(...green));
  }
}
