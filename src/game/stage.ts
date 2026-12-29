import * as THREE from 'three';
import { gpuSupport, type GpuSupport, type TextureLimits } from '../ac/materials.ts';
import { greens, wind } from '../ac/foliage.ts';
import { wet } from '../ac/wet.ts';
import { FAR_CASTER } from '../ac/track.ts';
import type { Outlook } from '../../shared/protocol.ts';
import { conditionsOf, type Conditions } from './conditions.ts';
import { PostChain } from './post.ts';
import { CarView } from './view.ts';

export type Quality = 'low' | 'medium' | 'high';
interface Preset { pixelRatio: number; shadows: number; /** half the width of the shadowed area, metres */ reach: number; /** the same for the coarse shadows of what stands far away */ beyond: number; texture: number; anisotropy: number; far: number; shading: 0 | 1 | 2 }
const PRESETS: Record<Quality, Preset> = {
  low: { pixelRatio: 1, shadows: 0, reach: 0, beyond: 0, texture: 512, anisotropy: 2, far: 1500, shading: 0 },
  medium: { pixelRatio: 1.5, shadows: 2048, reach: 65, beyond: 0, texture: 1024, anisotropy: 4, far: 3000, shading: 1 },
  high: { pixelRatio: 2, shadows: 4096, reach: 90, beyond: 340, texture: 2048, anisotropy: 8, far: 5000, shading: 2 },
};
/** What is left of rain and spray where frames run long. */
const THIN = 0.35;
/** Where the light that throws shadows comes from. */
const SUN = new THREE.Vector3();
/** The shadow map's own axes. */
const ACROSS = new THREE.Vector3(), UP = new THREE.Vector3();
/** Moves a place to a whole number of texels of a shadow map, `across` and `up` metres each. */
function snap(at: THREE.Vector3, across: number, up: number) { for (const [axis, texel] of [[ACROSS, across], [UP, up]] as const) { const d = at.dot(axis); at.addScaledVector(axis, Math.round(d / texel) * texel - d); } }
/**
 * How tall a shadow map is for its width. Seen from a low sun the ground is foreshortened, so a square map would mostly hold sky,
 * and would reach so far along the ground that its ends lie outside the depth it covers.
 */
export const squash = (sun: THREE.Vector3) => Math.min(1, 2.2 * sun.y);

/** Light scattered around the sun. The sky and the haze share it, so distant hills melt into the right colour. */
const GLOW = `uniform vec3 sunAt, sunGlowing; uniform vec2 sunHalo;
  vec3 sunGlow(vec3 dir) { float s = max(dot(dir, sunAt), 0.0); return sunGlowing * (pow(s, 24.0) * sunHalo.x + pow(s, 4.0) * sunHalo.y); }`;
// three.js gives every material its own copy of these, but passes plain number arrays on as they are. So all share these three.
const air = { sunAt: { value: new Float32Array(3) }, sunGlowing: { value: new Float32Array(3) }, sunHalo: { value: new Float32Array(2) } };
for (const u of [THREE.UniformsLib.fog, ...Object.values(THREE.ShaderLib).map((l) => l.uniforms)]) if ('fogColor' in u) Object.assign(u, air);
Object.assign(THREE.ShaderChunk, {
  fog_pars_vertex: THREE.ShaderChunk.fog_pars_vertex.replace('varying float vFogDepth;', 'varying float vFogDepth; varying vec3 vFogDir;'),
  fog_vertex: THREE.ShaderChunk.fog_vertex.replace('vFogDepth = - mvPosition.z;', 'vFogDepth = - mvPosition.z; vFogDir = (vec4(mvPosition.xyz, 0.0) * viewMatrix).xyz;'),
  fog_pars_fragment: THREE.ShaderChunk.fog_pars_fragment.replace('varying float vFogDepth;', `varying float vFogDepth; varying vec3 vFogDir;\n${GLOW}`),
  fog_fragment: THREE.ShaderChunk.fog_fragment.replace('mix( gl_FragColor.rgb, fogColor, fogFactor )', 'mix( gl_FragColor.rgb, fogColor + sunGlow(normalize(vFogDir)), fogFactor )'),
  // Shadows fade out towards the edge of the area that has them, instead of stopping at a line. Where there is a second, coarser
  // map of what stands far away, they fade into that one, and it into nothing. Only the first light shines.
  lights_fragment_begin: THREE.ShaderChunk.lights_fragment_begin.replace('int i = 0; i < NUM_DIR_LIGHTS; i ++', 'int i = 0; i < 1; i ++')
    .replace('directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;', `directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;
		#if NUM_DIR_LIGHT_SHADOWS > 1
		if ( receiveShadow ) {
			float near = shadowEdge( vDirectionalShadowCoord[ 0 ].xy );
			if ( near < 1.0 ) directLight.color *= mix( getShadow( directionalShadowMap[ 1 ], directionalLightShadows[ 1 ].shadowMapSize, 1.0, directionalLightShadows[ 1 ].shadowBias, directionalLightShadows[ 1 ].shadowRadius, vDirectionalShadowCoord[ 1 ] ), 1.0, near );
		}
		#endif`),
  shadowmap_pars_fragment: THREE.ShaderChunk.shadowmap_pars_fragment.replaceAll('return mix( 1.0, shadow, shadowIntensity );', 'return mix( 1.0, shadow, shadowIntensity * shadowEdge( shadowCoord.xy ) );')
    .replace('float getShadow(', 'float shadowEdge( vec2 at ) { vec2 d = abs( at - 0.5 ) * 2.0; return 1.0 - smoothstep( 0.8, 0.98, max( d.x, d.y ) ); }\nfloat getShadow('),
});

/** Owns the renderer, sky, lights and the frame-rate governor. */
export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(60, 1, 0.3, 5000);
  readonly gpu: GpuSupport;
  quality: Quality;
  private sun = new THREE.DirectionalLight();
  /** Gives no light of its own, only the far shadows of `sun`. Drawn anew when the camera has moved on a good way. */
  private distant = new THREE.DirectionalLight(0x000000, 0);
  /** Light from the open sky, which is what shadows are filled with. */
  private fill = new THREE.HemisphereLight();
  private ahead = new THREE.Vector3();
  private sky: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  /** The sky as reflections see it, which has clouds whatever the graphics setting. */
  private dome = new THREE.Scene();
  private pmrem: THREE.PMREMGenerator;
  private mirror: THREE.WebGLRenderTarget | null = null;
  conditions!: Conditions;
  private lamps: THREE.Object3D | null = null;
  /** The part of the width, from the left, that something covers and need not be drawn. */
  covered = 0;
  private post: PostChain | null = null;
  private postOn = true;
  /** What the governor may thin out. */
  grass: { share: number } | null = null;
  /** Falling rain, and with it the spray behind cars. */
  rain: { share: number } | null = null;
  readonly calm = matchMedia('(prefers-reduced-motion: reduce)');
  private lastEye = new THREE.Vector3();
  private rush = 0;
  private scale = 1;
  private slow = 0;
  private fast = 0;
  private holdUntil = 0;
  private frame = 1 / 60;
  private size = { w: 0, h: 0 };

  constructor(canvas: HTMLCanvasElement, quality: Quality) {
    this.quality = quality;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.gpu = gpuSupport(this.renderer.getContext());
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 12), new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
      defines: { CLOUDS: 5 },
      uniforms: { ...air, time: { value: 0 }, low: { value: new THREE.Color() }, high: { value: new THREE.Color() }, flare: { value: new THREE.Vector3() }, disc: { value: 0 }, cover: { value: new THREE.Vector4() }, lit: { value: new THREE.Vector3() }, dark: { value: new THREE.Vector3() } },
      vertexShader: 'varying vec3 d; void main() { d = position; gl_Position = projectionMatrix * vec4(mat3(modelViewMatrix) * position, 1.0); }',
      fragmentShader: `varying vec3 d; uniform vec3 low, high, lit, dark, flare; uniform vec4 cover; uniform float time, disc;
      ${GLOW}
      float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
      float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
      float clouds(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < CLOUDS; i++) { v += a * noise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p; a *= 0.5; } return v; }
      void main() { vec3 n = normalize(d); float s = max(dot(n, sunAt), 0.0);
        vec3 c = mix(low, high, pow(max(n.y, 0.0), 0.55));
        float clear = 1.0;
        #if CLOUDS
        if (n.y > 0.01) {
          vec2 q = n.xz / (n.y + 0.12) * 1.1 * cover.w + time * vec2(0.004, 0.0025);
          float here = clouds(q), thick = smoothstep(cover.x, cover.y, here), sunward = clouds(q + sunAt.xz * 0.22);
          float shown = thick * smoothstep(0.01, 0.2, n.y);
          // Edges towards the sun are bright, the thick undersides grey.
          // A closed cover has no edges, so there the thickness itself has to show.
          float deep = mix(clamp(thick * sunward * 1.5 - 0.15, 0.0, 1.0), smoothstep(0.28, 0.72, here * 0.6 + sunward * 0.4), cover.z);
          vec3 cloud = mix(lit, dark, deep) + flare * pow(s, 6.0) * 0.35 * (1.0 - cover.z);
          c = mix(c, cloud, shown * 0.85);
          clear = 1.0 - shown * 0.9;
        }
        #endif
        gl_FragColor = vec4(c + sunGlow(n) + flare * pow(s, 900.0) * disc * clear, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    }));
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -10;
    this.scene.add(this.sky, this.fill, this.sun, this.sun.target);
    this.scene.fog = new THREE.Fog(0, 300, 3000);

    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    const { uniforms } = this.sky.material, still = Object.assign(this.sky.material.clone(), { uniforms });
    this.dome.add(new THREE.Mesh(this.sky.geometry, still), new THREE.Mesh(new THREE.CircleGeometry(60, 24).rotateX(-Math.PI / 2).translate(0, -1.5, 0), new THREE.MeshBasicMaterial()));
    this.conditions = conditionsOf({ time: 'day', weather: 'clear' });
    this.light();
    this.setQuality(quality);
  }
  /** Changes the light, the sky and the air. Nothing has to be compiled again for it. */
  setOutlook(o: Outlook) { this.setConditions(conditionsOf(o)); }
  /** `lamps` are reflected along with the sky. */
  setConditions(c: Conditions, lamps: THREE.Object3D | null = null) {
    if (c === this.conditions) return;
    this.lamps?.removeFromParent();
    this.lamps = lamps;
    if (lamps) this.dome.add(lamps);
    this.conditions = c;
    this.light();
    this.haze();
    this.aim();
  }
  private light() {
    const c = this.conditions, u = this.sky.material.uniforms, fog = this.scene.fog as THREE.Fog;
    air.sunAt.value.set(SUN.fromArray(c.sun).normalize().toArray());
    SUN.fromArray(c.rays).normalize();
    ACROSS.set(0, 1, 0).cross(SUN).normalize(); UP.copy(SUN).cross(ACROSS);
    air.sunGlowing.value.set(c.glow); air.sunHalo.value.set(c.halo);
    this.sun.color.set(c.sunColour); this.sun.intensity = c.sunPower; this.sun.shadow.radius = c.soft;
    this.fill.color.set(c.above); this.fill.groundColor.set(c.below); this.fill.intensity = c.fill;
    fog.color.set(c.horizon); u.low!.value.set(c.horizon); u.high!.value.set(c.zenith);
    u.flare!.value.fromArray(c.flare); u.disc!.value = c.disc; u.cover!.value.fromArray(c.cover); u.lit!.value.fromArray(c.cloudLit); u.dark!.value.fromArray(c.cloudDark);
    greens.value.fromArray(c.greens); wet.value.x = c.wet;
    this.renderer.toneMappingExposure = c.exposure;
    // Reflections come from the same sky, rendered once.
    ((this.dome.children[1] as THREE.Mesh).material as THREE.MeshBasicMaterial).color.set(c.floor);
    const was = this.mirror;
    this.mirror = this.pmrem.fromScene(this.dome, 0.01, 0.1, 100);
    this.scene.environment = this.mirror.texture;
    this.scene.environmentIntensity = c.mirror;
    was?.dispose();
  }
  /** How far one can see. */
  private haze() {
    const { far } = PRESETS[this.quality], { sight } = this.conditions, fog = this.scene.fog as THREE.Fog;
    fog.near = Math.min(far * 0.12, sight * 0.03);
    fog.far = Math.min(far * 0.95, sight);
    // On Low the sky is a plain gradient, which a grey one is too dull for.
    const clouds = PRESETS[this.quality].shading ? 5 : this.conditions.cover[2] ? 3 : 0, m = this.sky.material;
    if (m.defines.CLOUDS !== clouds) { m.defines.CLOUDS = clouds; m.needsUpdate = true; }
  }
  /** Fits both shadow maps to where the sun stands. */
  private aim() {
    const { beyond, shadows } = PRESETS[this.quality], { reach } = this, tall = squash(SUN), { shadow } = this.sun;
    if (shadows) {
      // In metres it is little more than a texel, so that shadows start right where things touch the ground.
      const texel = (reach * 2) / shadows;
      shadow.bias = (-1.6 * texel) / 510;
      shadow.normalBias = 1.6 * texel;
    }
    for (const [light, half, far] of [[this.sun, reach, 520], [this.distant, beyond, 1600]] as const) {
      const { camera } = light.shadow;
      Object.assign(camera, { left: -half, right: half, top: half * tall, bottom: -half * tall, near: 10, far });
      camera.updateProjectionMatrix();
    }
    this.distant.target.position.setX(Infinity); // has to be drawn anew
    // With shadows the light goes where the camera does. Without, a high sun shines straight down, which suits their absence. A low one
    // cannot, but comes from a little higher than it stands, or the road would get next to nothing of it.
    if (!reach) { this.sun.target.position.set(0, 0, 0); this.sun.position.copy(SUN.y > 0.5 ? this.sky.up : SUN).setY(Math.max(SUN.y, 0.36)); }
  }
  private get reach() { return Math.min(PRESETS[this.quality].reach, this.conditions.reach ?? Infinity); }
  get limits(): TextureLimits {
    const p = PRESETS[this.quality];
    return { maxSize: p.texture, anisotropy: Math.min(p.anisotropy, this.renderer.capabilities.getMaxAnisotropy()), shading: p.shading };
  }
  setQuality(q: Quality) {
    this.quality = q;
    const p = PRESETS[q], s = this.sun.shadow;
    this.camera.far = p.far;
    this.haze();
    CarView.blobs = !p.shadows;
    this.post?.dispose();
    this.post = p.shading === 2 && this.renderer.extensions.has('EXT_color_buffer_float') ? new PostChain() : null;
    this.postOn = true;
    this.renderer.shadowMap.enabled = this.sun.castShadow = p.shadows > 0;
    this.distant.removeFromParent(); this.distant.target.removeFromParent();
    if (p.beyond) {
      const d = this.distant.shadow;
      this.distant.castShadow = true;
      d.mapSize.set(2048, 2048);
      d.camera.layers.set(FAR_CASTER);
      d.bias = -0.0006; d.normalBias = 0.3; d.radius = 1.3;
      d.autoUpdate = false;
      this.scene.add(this.distant, this.distant.target);
    }
    if (p.shadows) {
      s.mapSize.set(p.shadows, p.shadows);
      s.map?.dispose();
      s.map = null;
    }
    wet.value.z = p.shading === 2 ? 1 : 0;
    this.aim();
    this.scale = 1;
    this.size.w = 0;
    this.scene.traverse((o) => { const m = (o as THREE.Mesh).material; if (m) for (const x of Array.isArray(m) ? m : [m]) x.needsUpdate = true; });
  }

  /** Lowers resolution when frames run long and carefully tries higher again later. */
  private govern(dt: number, now: number) {
    if (dt > 0.2 || document.hidden) return; // tab switch or loading hitch
    this.frame += (dt - this.frame) * 0.05;
    this.slow = this.frame > 1 / 52 ? this.slow + dt : 0;
    this.fast = this.frame < 1 / 57 ? this.fast + dt : 0;
    if (this.slow > 0.8 && this.rain && this.rain.share > THIN) {
      // Rain and spray are the first to go, though never all of it: the others in a lobby have it too.
      this.rain.share = THIN;
      this.slow = 0;
      this.holdUntil = now + 20_000;
    } else if (this.slow > 0.8 && this.grass?.share) {
      // Then grass, in two steps.
      this.grass.share = this.grass.share > 0.5 ? 0.5 : 0;
      this.slow = 0;
      this.holdUntil = now + 20_000;
    } else if (this.slow > 0.8 && this.scale > 0.45) {
      this.scale = Math.max(0.45, this.scale - (this.frame > 1 / 35 ? 0.2 : 0.1));
      this.slow = 0;
      // Effects go before the picture gets really coarse.
      if (this.scale < 0.75) this.postOn = false;
      this.holdUntil = now + 20_000;
    } else if (this.fast > 4 && now > this.holdUntil && this.scale < 1) {
      this.scale = Math.min(1, this.scale + 0.1);
      this.fast = 0;
      if (this.scale === 1) this.postOn = true;
    } else if (this.fast > 4 && now > this.holdUntil && this.grass && this.grass.share < 1) {
      this.grass.share += 0.5;
      this.fast = 0;
    } else if (this.fast > 4 && now > this.holdUntil && this.rain) {
      this.rain.share = 1;
      this.fast = 0;
    }
  }
  get fps() { return Math.round(1 / this.frame); }

  /** Builds the shaders for everything in the scene now, so that the first frames do not stutter. */
  compile() {
    this.distant.target.position.setX(Infinity); // another track
    this.renderer.setRenderTarget(this.post && this.postOn ? this.post.target : null);
    this.renderer.compile(this.scene, this.camera);
    this.renderer.setRenderTarget(null);
  }

  render(dt: number, focus: THREE.Vector3) {
    this.govern(dt, performance.now());
    const canvas = this.renderer.domElement, ratio = Math.min(devicePixelRatio, PRESETS[this.quality].pixelRatio) * this.scale;
    const w = Math.max(1, Math.round(canvas.clientWidth * ratio)), h = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (w !== this.size.w || h !== this.size.h) {
      this.size = { w, h };
      this.renderer.setSize(w, h, false);
      this.post?.setSize(w, h);
      this.camera.aspect = w / h;
    }
    this.camera.updateProjectionMatrix();
    // The shadowed area lies mostly ahead of the camera, and moves in whole texels so that shadow edges do not crawl.
    const { shadows, beyond } = PRESETS[this.quality], { reach } = this, tall = squash(SUN);
    if (shadows) {
      const at = this.sun.target.position;
      this.camera.getWorldDirection(this.ahead).setY(0);
      at.copy(focus).addScaledVector(this.ahead.normalize(), reach * 0.62);
      snap(at, (reach * 2) / shadows, (reach * 2 * tall) / shadows);
      this.sun.position.copy(at).addScaledVector(SUN, 260);
    }
    if (beyond) {
      const at = this.distant.target.position, x = focus.x + this.ahead.x * beyond * 0.7, z = focus.z + this.ahead.z * beyond * 0.7;
      if (!(Math.hypot(at.x - x, at.z - z) < 60)) {
        snap(at.set(x, focus.y, z), (beyond * 2) / 2048, (beyond * 2 * tall) / 2048);
        this.distant.position.copy(at).addScaledVector(SUN, 800);
        this.distant.shadow.needsUpdate = true;
      }
    }
    this.sky.material.uniforms.time!.value += dt;
    if (this.calm.matches) wind.value.y = 0; else wet.value.y += dt;
    if (!this.calm.matches) wind.value.set(wind.value.x + dt, this.conditions.wind);
    // Camera speed, ignoring jumps such as a reset to the track.
    const speed = dt > 0 ? this.lastEye.distanceTo(this.camera.position) / dt : 0;
    this.lastEye.copy(this.camera.position);
    if (speed < 160) this.rush += (THREE.MathUtils.smoothstep(speed, 28, 85) - this.rush) * Math.min(1, dt * 4);
    this.renderer.setScissorTest(this.covered > 0);
    if (this.covered) this.renderer.setScissor(Math.floor(w * this.covered), 0, w, h);
    if (this.post && this.postOn) this.post.render(this.renderer, this.scene, this.camera, this.calm.matches ? 0 : this.rush, this.covered);
    else this.renderer.render(this.scene, this.camera);
    this.renderer.setScissorTest(false);
  }
}
