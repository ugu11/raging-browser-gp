import * as THREE from 'three';
import type { CarShape } from '../ac/car.ts';
import type { Collider, GroundHit, Surface } from '../ac/collider.ts';
import { isLoose, looseRoad, type CarPhysics } from './physics.ts';
import type { Quality } from './stage.ts';

/** `rate` scales how many puffs a wheel gives, `range` is how far from the camera rivals still raise any, `most` caps a puff's radius as a share of its distance. */
interface Level { max: number; rate: number; range: number; most: number }
export const LEVELS: Record<Quality, Level> = {
  low: { max: 120, rate: 0.4, range: 50, most: 0.22 },
  medium: { max: 450, rate: 0.8, range: 100, most: 0.3 },
  high: { max: 900, rate: 1.2, range: 150, most: 0.36 },
};
const MAX = LEVELS.high.max;

/** Puffs per second from a rear wheel at full tilt, radius in metres when new and old, seconds, opacity when new, m/s upwards. */
interface Look { color: THREE.Color; rate: number; from: number; to: number; life: number; strength: number; rise: number }
const look = (color: number, rate: number, from: number, to: number, life: number, strength: number, rise: number): Look => ({ color: new THREE.Color(color), rate, from, to, life, strength, rise });
// The collider knows the kind of ground but not its colour, so these are what such ground mostly looks like.
export const LOOKS = {
  smoke: look(0xcdd3dc, 30, 0.3, 2, 2.4, 0.75, 0.6),
  stage: look(0xd9ccb6, 22, 0.45, 2.5, 3.6, 0.8, 0.35),
  trap: look(0xdbd4c4, 22, 0.45, 2.1, 2.8, 0.8, 0.3),
  grass: look(0x857b58, 9, 0.16, 0.8, 1.1, 0.3, 0.1),
  spray: look(0xd5dce2, 32, 0.34, 2.1, 1.35, 0.42, 0.6),
};
export const lookOf = (s: Surface) => (s.kind === 'grass' ? LOOKS.grass : s.kind !== 'sand' ? LOOKS.smoke : looseRoad(s) ? LOOKS.stage : LOOKS.trap);

const ramp = THREE.MathUtils.smoothstep, clamp = THREE.MathUtils.clamp;
const NOMINAL = 9.81 / 4;
/**
 * How much a wheel throws up, 0 to 1. `slip` is how far the tyre is past its peak, or locked, and `spin` how much power it wastes, both 0 to 1.
 * `wet`, 0 to 1: water keeps dust and smoke down, and on hard ground it flies up itself.
 * Full lock from a keyboard already has `slip` at 0.15 to 0.35 on tarmac, so smoke starts beyond that. Braking never shows in it, as the ABS holds.
 * On full throttle powerful cars waste some power out of every corner, so spinning tyres only smoke at a start.
 */
export function stirred(s: Surface, slip: number, spin: number, speed: number, load: number, wet = 0) {
  if (wet > 0.3) return isLoose(s) ? 0 : ramp(speed, 9, 58) * wet * (load > 0 ? 1 : 0);
  if (!isLoose(s)) return Math.max(ramp(slip, 0.42, 0.95) * ramp(speed, 5, 14), ramp(spin, 0.6, 1) * 0.5 * (1 - ramp(speed, 6, 14))) * Math.min(1, load / NOMINAL);
  slip = Math.max(slip, spin);
  const rolls = Math.max(ramp(speed, 2, 26), spin * 0.6);
  if (s.kind === 'grass') return rolls * (0.12 + 0.6 * ramp(slip, 0.3, 1));
  return rolls * (0.4 + 0.6 * Math.min(1, slip * 1.3)) * (load > 0 ? 1 : 0);
}
/**
 * The same `slip` for a rival, of whom only the way it moves is known, in radians off its nose, and whether it slides on hard ground.
 * Wasted power counts as sliding there too, so on the throttle it has to be sideways as well. Off it, the handbrake is on.
 */
export const rivalSlip = (s: Surface, sliding: boolean, throttle: boolean, drift: number) => (isLoose(s) ? clamp((drift - 0.15) / 0.35, 0, 1) : !sliding ? 0 : Math.max(clamp((drift - 0.04) / 0.26, 0, 1), throttle ? 0 : 0.8));
/** The part of a driven tyre's `slip` that its angle does not explain is wasted power, if the car wastes any. Otherwise the tyre is locked. */
export const spinOf = (slip: number, angle: number, peak: number, wheelspin: number) => (wheelspin > 0.05 ? Math.max(0, slip - clamp((angle / peak - 0.79) / 1.15, 0, 1)) : 0);

/** What a wheel was doing in the last frame. */
class Trace { at = new THREE.Vector3(); under: Surface | null = null; known = false; due = 0; heat = 0; air = 0; fall = new THREE.Vector3() }
/** The four wheels of one car. */
export class Trail {
  readonly wheels = [0, 1, 2, 3].map(() => new Trace());
  /** For rivals: the wheel to look at the ground under next, and what the last looks found. */
  turn = 0;
  readonly ground: (Surface | null)[] = [null, null, null, null];
  readonly depth = [0, 0, 0, 0];
  readonly normals = [0, 1, 2, 3].map(() => new THREE.Vector3(0, 1, 0));
  clear() { for (const w of this.wheels) { w.known = false; w.under = null; w.due = w.heat = w.air = 0; } this.ground.fill(null); }
}
interface Rival { position: THREE.Vector3; rotation: THREE.Quaternion; velocity: THREE.Vector3; ahead: { shape: CarShape }; state: { sliding: boolean; throttle: boolean } | null; trail: Trail }

const STRIDE = 20;
const point = new THREE.Vector3(), at = new THREE.Vector3(), up = new THREE.Vector3(), down = new THREE.Vector3(), local = new THREE.Vector3(), q = new THREE.Quaternion();
const hit: GroundHit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: { kind: 'road', grip: 1, drag: 0 } };

/** Four different lumpy puffs, so that neither circles nor repeats show. */
function lumps() {
  const N = 64, S = N * 2, out = new Uint8Array(S * S), grid = new Float32Array(17 * 17 * 4);
  let seed = 11;
  for (let i = 0; i < grid.length; i++) grid[i] = (seed = (seed * 16807) % 2147483647) / 2147483647;
  const noise = (x: number, y: number, k: number) => {
    const i = Math.floor(x), j = Math.floor(y), u = ramp(x - i, 0, 1), v = ramp(y - j, 0, 1), g = (a: number, b: number) => grid[((j + b) * 17 + i + a) * 4 + k]!;
    return (g(0, 0) * (1 - u) + g(1, 0) * u) * (1 - v) + (g(0, 1) * (1 - u) + g(1, 1) * u) * v;
  };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const k = (x < N ? 0 : 1) + (y < N ? 0 : 2), u = (x % N) / N, v = (y % N) / N;
    const n = noise(u * 4, v * 4, k) * 0.55 + noise(u * 8, v * 8, k) * 0.3 + noise(u * 16, v * 16, k) * 0.15;
    out[y * S + x] = Math.round(255 * ramp(n, 0.2, 0.72));
  }
  const t = new THREE.DataTexture(out, S, S, THREE.RedFormat);
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true; t.unpackAlignment = 1; t.needsUpdate = true;
  return t;
}

/**
 * Smoke from tyres and dust from loose ground, in one draw of one fixed-size buffer; the oldest puffs are overwritten.
 * A puff is written once, when it is born, and the vertex shader works out where it has got to since.
 *
 * Puffs are not sorted. Laid over each other in any order, puffs of one colour give the same picture, and in a trail nearly
 * all have the same. Light and haze come from the scene's own lights and fog.
 */
export class Dust {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  /** Puffs laid since the start, for tests. */
  laid = 0;
  private data = new THREE.InstancedInterleavedBuffer(new Float32Array(MAX * STRIDE), STRIDE);
  private range = { start: 0, count: 0 };
  private next = 0;
  private fresh = 0;
  private clock = 0;
  private until = 0;
  private level = LEVELS.high;
  private calm = 1;
  private dt = 0;
  private share = 1;
  private wet = 0;
  /** How wet the ground is at a place, if that is not the same everywhere: under a bridge it stays dry. */
  wetness: ((at: THREE.Vector3) => number) | null = null;
  /** What rivals would like to lay per second, and the share of it there is room for. The own car always gets all it asks for. */
  private mine = 0;
  private wanted = 0;
  private room = 1;
  private seed = 1;
  private trail = new Trail();

  constructor() {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    ['start', 'motion', 'tone', 'form', 'ground'].forEach((n, i) => g.setAttribute(n, new THREE.InterleavedBufferAttribute(this.data, 4, i * 4)));
    this.data.setUsage(THREE.DynamicDrawUsage);
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, fog: true, lights: true,
      uniforms: { ...THREE.UniformsUtils.merge([THREE.UniformsLib.lights, THREE.UniformsLib.fog]), clock: { value: 0 }, most: { value: 1 }, lumps: { value: lumps() } },
      vertexShader: `
      attribute vec4 start; // where it was born, and when
      attribute vec4 motion; // the push it got, and how long it lasts
      attribute vec4 tone; // colour, opacity
      attribute vec4 form; // radius when new and old, m/s upwards, a random number
      attribute vec4 ground; // x and z of the ground's normal, height above it
      uniform float clock, most;
      varying vec4 tint; varying vec3 spot; varying vec2 cell; varying float soft;
      #include <common>
      // three's own chunk for these only compiles in fragment shaders.
      uniform vec3 ambientLightColor;
      #if NUM_HEMI_LIGHTS > 0
        struct HemisphereLight { vec3 direction; vec3 skyColor; vec3 groundColor; };
        uniform HemisphereLight hemisphereLights[NUM_HEMI_LIGHTS];
      #endif
      #if NUM_DIR_LIGHTS > 0
        struct DirectionalLight { vec3 direction; vec3 color; };
        uniform DirectionalLight directionalLights[NUM_DIR_LIGHTS];
      #endif
      #include <fog_pars_vertex>
      #if defined(USE_SHADOWMAP) && defined(SHADOWMAP_TYPE_PCF) && NUM_DIR_LIGHT_SHADOWS > 0
        uniform mat4 directionalShadowMatrix[NUM_DIR_LIGHT_SHADOWS];
        uniform highp sampler2DShadow directionalShadowMap[NUM_DIR_LIGHT_SHADOWS];
        #define SHADED
      #endif
      void main() {
        float age = clock - start.w, t = age / motion.w;
        vec3 at = start.xyz + motion.xyz * (1.0 - exp(-2.4 * age)) / 2.4 + vec3(0.0, form.z * age, 0.0);
        vec4 mvPosition = viewMatrix * vec4(at, 1.0);
        float away = -mvPosition.z, size = mix(form.x, form.y, 1.0 - exp(-3.0 * t));
        // Thick at the wheel and soon thin, so that a trail can hang about without hiding the car that made it.
        // The puffs the camera drives through are gone before they fill the screen.
        float left = 1.0 - t;
        float a = tone.a * smoothstep(0.0, 0.06, age) * left * (0.16 + 0.84 * exp(-3.0 * age)) * sqrt(form.x / size) * smoothstep(0.7, 3.4, away - size * 0.4);
        if (age < 0.0 || !(t < 1.0) || a < 0.004) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
        size = min(size, away * most);
        mvPosition.xy += position.xy * size;
        vec3 world = (vec4(mvPosition.xyz - viewMatrix[3].xyz, 0.0) * viewMatrix).xyz;
        gl_Position = projectionMatrix * mvPosition;
        float turn = form.w * 6.2832 + (form.w - 0.5) * age * 0.7, c = cos(turn), s = sin(turn);
        spot = vec3(position.xy, dot(vec3(ground.x, sqrt(max(0.0, 1.0 - ground.x * ground.x - ground.y * ground.y)), ground.y), world - start.xyz) + ground.z);
        soft = min(0.45, size * 0.7);
        cell = (vec2(c * position.x - s * position.y, s * position.x + c * position.y) * 0.5 + 0.5 + floor(fract(form.w * vec2(7.0, 13.0)) * 2.0)) * 0.5;
        // Lit like a soft ball: brighter on the side of the sun, but never black on the other.
        vec3 n = normalize(vec3(position.xy, 0.8)), light = ambientLightColor;
        #if NUM_HEMI_LIGHTS > 0
          light += mix(hemisphereLights[0].groundColor, hemisphereLights[0].skyColor, 0.5 + 0.5 * dot(n, hemisphereLights[0].direction));
        #endif
        #if NUM_DIR_LIGHTS > 0
          float sun = 0.7 + 0.3 * dot(n, directionalLights[0].direction);
          #ifdef SHADED
            vec4 seen = directionalShadowMatrix[0] * vec4(mix(at, world, 0.5), 1.0);
            if (all(greaterThan(seen.xyz, vec3(0.0))) && all(lessThan(seen.xyz, vec3(1.0)))) sun *= mix(0.25, 1.0, texture(directionalShadowMap[0], seen.xyz));
          #endif
          light += directionalLights[0].color * sun;
        #endif
        light *= tone.rgb * RECIPROCAL_PI;
        tint = vec4(light / max(1.0, max(light.r, max(light.g, light.b)) / 0.95), a); // kept below what glows
        #include <fog_vertex>
      }`,
      fragmentShader: `
      uniform sampler2D lumps;
      varying vec4 tint; varying vec3 spot; varying vec2 cell; varying float soft;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        float round = max(0.0, 1.0 - dot(spot.xy, spot.xy));
        // Fades out towards the ground instead of being cut by it.
        gl_FragColor = vec4(tint.rgb, tint.a * round * (0.35 + 0.95 * texture2D(lumps, cell).r) * smoothstep(0.0, soft, spot.z));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
    }));
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2; // over the racing line
    this.mesh.visible = false;
  }

  /** Starts a frame. `calm` halves the number of puffs, for people who asked for less motion, and `share` is the part of spray that the frame rate leaves. */
  begin(quality: Quality, dt: number, calm = false, share = 1) {
    this.level = LEVELS[quality]; this.calm = calm ? 0.5 : 1; this.share = share;
    this.dt = dt;
    this.clock += dt;
    this.room = clamp(((this.level.max * share) / 3.5 - this.mine) / Math.max(1, this.wanted), 0, 1);
    this.mine = this.wanted = 0;
    this.fresh = 0;
    if (this.next >= this.level.max) this.next = 0;
  }
  /** The car driven here, drawn at `position`. */
  own(car: CarPhysics, position: THREE.Vector3, rotation: THREE.Quaternion) {
    up.set(0, 1, 0).applyQuaternion(rotation);
    this.wet = this.wetness?.(position) ?? 0;
    for (let i = 0; i < 4; i++) {
      point.copy(car.shape.contacts[i]!).applyQuaternion(rotation).add(position).addScaledVector(up, -car.gaps[i]!);
      const driven = car.specs.drive !== (i < 2 ? 'RWD' : 'FWD'), spin = driven ? spinOf(car.slips[i]!, car.angles[i]!, car.peak, car.wheelspin) : 0;
      this.mine += this.wheel(this.trail.wheels[i]!, i < 2, point, up, car.under[i]!, car.slips[i]! - spin, spin, car.loads[i]!, car.velocity, 1);
    }
  }
  /** Another car. What is under it is looked up here, one wheel per frame. */
  rival(r: Rival, collider: Collider, eye: THREE.Vector3) {
    const { trail, velocity, rotation, position } = r, { contacts } = r.ahead.shape, { range } = this.level, d = position.distanceTo(eye);
    if (!r.state || d > range) { trail.clear(); return; }
    this.wet = this.wetness?.(position) ?? 0;
    up.set(0, 1, 0).applyQuaternion(rotation);
    const i = (trail.turn = (trail.turn + 1) % 4);
    at.copy(contacts[i]!).applyQuaternion(rotation).add(position).addScaledVector(up, 0.9);
    // Rivals are drawn from guesses, so their wheels may hang a little higher than they are.
    if (collider.cast(at, down.copy(up).negate(), 0.9 + 0.3, hit) && hit.normal.y > 0.35) { trail.ground[i] = hit.surface; trail.depth[i] = hit.distance - 0.9; trail.normals[i]!.copy(hit.normal); }
    else trail.ground[i] = null;
    local.copy(velocity).applyQuaternion(q.copy(rotation).invert());
    const drift = velocity.lengthSq() > 9 ? Math.atan2(Math.abs(local.x), Math.abs(local.z)) : 0;
    for (let k = 0; k < 4; k++) {
      const s = trail.ground[k]!;
      point.copy(contacts[k]!).applyQuaternion(rotation).add(position).addScaledVector(up, -trail.depth[k]!);
      // A slide smokes from the rear tyres; the front ones only join in when the car is well sideways.
      const slip = s ? rivalSlip(s, r.state.sliding, r.state.throttle, drift) * (k < 2 && !isLoose(s) ? ramp(drift, 0.3, 0.6) : 1) : 0;
      this.wanted += this.wheel(trail.wheels[k]!, k < 2, point, trail.normals[k]!, s, slip, r.state.sliding && r.state.throttle && k > 1 ? 0.85 : 0, NOMINAL, velocity, this.room * 0.8 * (1 - ramp(d, range * 0.6, range)));
    }
  }
  /** Ends a frame: what was laid goes to the graphics card. */
  end() {
    const { data, range, fresh, next, clock, level } = this, u = this.mesh.material.uniforms;
    if (fresh) {
      // Round the end of the buffer, or something before this has not been sent yet.
      const whole = fresh > next || data.updateRanges.length > 0;
      range.start = whole ? 0 : (next - fresh) * STRIDE; range.count = (whole ? MAX : fresh) * STRIDE;
      if (clock > 1000) { // a float keeps no milliseconds over a race of many hours
        for (let i = 0; i < MAX; i++) data.array[i * STRIDE + 3]! -= clock;
        this.clock = 0; this.until -= clock;
        range.start = 0; range.count = MAX * STRIDE;
      }
      data.updateRanges[0] = range;
      data.needsUpdate = true;
    }
    this.mesh.visible = this.until > this.clock;
    this.mesh.geometry.instanceCount = level.max;
    u.clock!.value = this.clock; u.most!.value = level.most;
  }
  /** Puffs still in the air. */
  get alive() {
    let n = 0;
    for (let i = 0; i < this.level.max; i++) if (this.data.array[i * STRIDE + 3]! + this.data.array[i * STRIDE + 7]! > this.clock) n++;
    return n;
  }
  /** Everything gone at once, and wheels start afresh: for a car that is put somewhere else. */
  clear() {
    (this.data.array as Float32Array).fill(0);
    this.data.updateRanges[0] = this.range; // the card still has the old ones
    this.next = this.fresh = this.clock = this.until = 0;
    this.mesh.visible = false;
    this.trail.clear();
  }
  dispose() { this.mesh.removeFromParent(); this.mesh.geometry.dispose(); this.mesh.material.uniforms.lumps!.value.dispose(); this.mesh.material.dispose(); }

  /** Lays what one wheel throws up between the last frame and this one. Returns the puffs per second it asked for. */
  private wheel(w: Trace, front: boolean, to: THREE.Vector3, normal: THREE.Vector3, under: Surface | null, slip: number, spin: number, load: number, velocity: THREE.Vector3, share: number) {
    const { dt, level, wet } = this, speed = velocity.length(), was = w.under;
    // Further than it can have driven: it was put there.
    if (w.known && w.at.distanceTo(to) > speed * dt * 2 + 2) { w.known = false; w.heat = w.due = w.air = 0; }
    const from = w.known;
    let asked = 0;
    w.under = under;
    if (!under) { w.air += dt; w.due = 0; w.heat = 0; w.fall.copy(velocity); }
    else {
      const l = wet > 0.3 && !isLoose(under) ? LOOKS.spray : lookOf(under), amount = stirred(under, slip, spin, speed, load, wet), many = level.rate * this.calm * (l === LOOKS.spray ? this.share : 1);
      // Rubber takes a moment to get hot enough, so a twitch does not smoke.
      w.heat += (amount - w.heat) * (1 - Math.exp(-dt * (amount > w.heat ? 5 : 9)));
      const much = l === LOOKS.smoke ? Math.min(amount, w.heat) : amount;
      if (from) {
        const into = w.air > 0.12 ? -w.fall.dot(normal) : 0, drops = isLoose(under) && was && !isLoose(was) ? ramp(speed, 6, 25) * 0.6 : 0;
        const thump = wet > 0.3 && isLoose(under) ? 0 : Math.max(ramp(into, 1.6, 6) * (isLoose(under) ? 1 : 0.45), drops);
        if (thump > 0.03) for (let k = Math.ceil(5 * many * share * thump); k > 0; k--) this.puff(l, to, normal, velocity, 0.5 + thump, 2.5, 0);
        if (much > 0.02) {
          asked = l.rate * (front ? 0.45 : 1) * (0.35 + 0.65 * much) * many;
          const n = asked * share * dt;
          w.due += n;
          // Spread along the way driven, or a low frame rate would lay them in heaps.
          for (let left = Math.min(12, Math.floor(w.due)); left > 0; left--) {
            const back = clamp((w.due - 1) / n, 0, 1);
            this.puff(l, at.lerpVectors(to, w.at, back), normal, velocity, Math.sqrt(much) * (front ? 0.8 : 1), 0.5 + spin * 1.5, back * dt);
            w.due--;
          }
          w.due %= 1;
        }
      }
      w.air = 0;
    }
    w.at.copy(to);
    w.known = true;
    return asked;
  }
  private random() { return (this.seed = (this.seed * 16807) % 2147483647) / 2147483647; }
  private puff(l: Look, from: THREE.Vector3, normal: THREE.Vector3, velocity: THREE.Vector3, strength: number, wild: number, ago: number) {
    const a = this.data.array, o = this.next * STRIDE, size = l.from * (0.8 + 0.5 * this.random()), lift = size * 0.5;
    // The air behind a car drags the puff along for a moment.
    const carried = 0.25 + 0.3 * this.random(), life = l.life * (0.7 + 0.5 * this.random()), shade = 0.92 + 0.16 * this.random();
    a[o] = from.x + normal.x * lift; a[o + 1] = from.y + normal.y * lift; a[o + 2] = from.z + normal.z * lift; a[o + 3] = this.clock - ago;
    a[o + 4] = velocity.x * carried + (this.random() - 0.5) * 2 * wild; a[o + 5] = velocity.y * carried + this.random() * wild; a[o + 6] = velocity.z * carried + (this.random() - 0.5) * 2 * wild; a[o + 7] = life;
    a[o + 8] = l.color.r * shade; a[o + 9] = l.color.g * shade; a[o + 10] = l.color.b * shade; a[o + 11] = Math.min(0.9, l.strength * strength);
    a[o + 12] = size; a[o + 13] = l.to * (0.75 + 0.5 * this.random()); a[o + 14] = l.rise * (0.5 + this.random()); a[o + 15] = this.random();
    a[o + 16] = normal.x; a[o + 17] = normal.z; a[o + 18] = lift; a[o + 19] = 0;
    this.next = (this.next + 1) % this.level.max;
    this.fresh = Math.min(this.fresh + 1, this.level.max);
    this.until = Math.max(this.until, this.clock + life);
    this.laid++;
  }
}
