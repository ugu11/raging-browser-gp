import * as THREE from 'three';
import type { Collider, GroundHit } from '../ac/collider.ts';
import type { Spline } from '../ac/spline.ts';
import type { Track } from '../ac/track.ts';
import { bandOf, DriftScore, FULL_ANGLE, type Zone } from './drift.ts';
import { pointsText, type Hud } from './hud.ts';
import type { TrackLimits } from './limits.ts';
import type { CarPhysics } from './physics.ts';
import type { LapTracker } from './tracker.ts';

/** Points across a zone, so that it follows a cambered road and the kerb. */
const ACROSS = 5;
/** Seconds that a banked or lost chain stays on the screen, and for how many of them the next slide cannot push it off. */
const SHOWN = 2.2, READ = 1.2;

/** The zones painted on the road. */
export function paintZones(zones: Zone[], spline: Spline, collider: Collider): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
  const pos: number[] = [], info: number[] = [], idx: number[] = [], from = new THREE.Vector3(), down = new THREE.Vector3(0, -1, 0);
  const hit: GroundHit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: { kind: 'road', grip: 1, drag: 0 } };
  for (const z of zones) {
    const length = z.to >= z.from ? z.to - z.from : z.to + spline.length - z.from, rows = Math.max(2, Math.round(length / 2)), first = pos.length / 3;
    for (let r = 0; r <= rows; r++) {
      const at = (r / rows) * length, p = spline.sample(z.from + at), [lo, hi] = bandOf(z, p);
      for (let c = 0; c < ACROSS; c++) {
        const f = c / (ACROSS - 1), side = lo + (hi - lo) * f, x = p.x + Math.cos(p.heading) * side, y = p.z - Math.sin(p.heading) * side;
        const ground = collider.cast(from.set(x, p.y + 1.5, y), down, 4, hit) ? hit.point.y : p.y;
        pos.push(x, ground + 0.03, y);
        // Metres along and across, and how far from either end. The inner edge is the one to stay beyond.
        info.push(at, side, Math.min(at, length - at), z.outer > 0 ? f : 1 - f);
        if (r && c) { const i = first + r * ACROSS + c; idx.push(i - ACROSS - 1, i - 1, i - ACROSS, i - ACROSS, i - 1, i); }
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('info', new THREE.Float32BufferAttribute(info, 4));
  g.setIndex(idx);
  const mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5,
    uniforms: { lit: { value: 0 } },
    vertexShader: 'attribute vec4 info; varying vec4 v; void main() { v = info; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec4 v; uniform float lit;
    void main() {
      float d = (v.x + v.y) / 3.0, soft = fwidth(d), mark = abs(fract(d) - 0.5) * 2.0;
      float stripe = mix(smoothstep(0.5 - soft, 0.5 + soft, mark), 0.5, smoothstep(0.3, 0.8, soft));
      float line = 1.0 - smoothstep(0.03, 0.05, v.w);
      float a = max(0.16 + 0.24 * stripe, line * 0.85) * smoothstep(0.0, 2.0, v.z);
      gl_FragColor = vec4(mix(vec3(0.34, 0.08, 0.9), vec3(0.75, 0.55, 1.0), lit * 0.6 + line * 0.4), a * (1.0 + 0.5 * lit));
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`,
  }));
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  return mesh;
}

/** What a drift event adds to a session: the judge, the zones on the road and the score on the screen. */
export class Drift {
  readonly score: DriftScore;
  readonly zones: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null;
  /** The run to beat from earlier, when driving alone. */
  record: number | null = null;
  private el = document.createElement('div');
  private $: Record<string, HTMLElement> = {};
  private text = new Map<string, string>();
  private shown = 0;

  constructor(track: Track, tracker: LapTracker, limits: TrackLimits, hud: Hud) {
    this.score = new DriftScore(track, tracker, limits);
    this.zones = this.score.zones.length ? paintZones(this.score.zones, track.spline!, track.collider) : null;
    this.el.className = 'drift';
    this.el.hidden = true;
    this.el.innerHTML = '<p class="chain"><b data-id="points"></b><i data-id="times"></i></p><div class="angle" data-id="gauge"><i data-id="bar"></i></div><p class="say" data-id="say"></p>';
    for (const e of this.el.querySelectorAll<HTMLElement>('[data-id]')) this.$[e.dataset.id!] = e;
    hud.el.append(this.el);
  }
  get best() { const { best } = this.score; return best === null ? this.record : Math.max(best, this.record ?? 0); }
  step(car: CarPhysics, hit: number, dt: number) { this.score.step(car, hit, dt); }
  private set(id: string, v: string) { if (this.text.get(id) !== v) { this.text.set(id, v); this.$[id]!.textContent = v; } }

  frame(dt: number) {
    const { score, el } = this, { outcome, pending, sliding, chance } = score;
    if (this.zones) this.zones.material.uniforms.lit!.value = score.inZone ? 1 : 0;
    if (outcome) {
      score.outcome = null;
      this.shown = SHOWN;
      el.dataset.state = outcome.kind;
      this.set('points', `${outcome.kind === 'banked' ? '+' : '−'}${pointsText(outcome.points)}`);
      this.set('times', '');
      this.set('say', outcome.kind === 'banked' ? 'Banked' : `Lost. ${outcome.why}`);
    }
    this.shown -= dt;
    if (pending >= 20 && this.shown <= SHOWN - READ) {
      this.shown = 0;
      el.dataset.state = score.inZone ? 'zone' : sliding ? 'live' : 'link';
      this.set('points', pointsText(pending));
      this.set('times', score.multiplier > 1 ? `×${score.multiplier}` : '');
      this.set('say', !sliding ? 'Link the other way, or go straight to bank' : `${Math.round(score.angle)}°${score.inZone ? '  Zone, double points' : ''}`);
      this.$.bar!.style.transform = `scaleX(${(sliding ? Math.min(1, score.angle / FULL_ANGLE) : chance).toFixed(3)})`;
    }
    el.hidden = pending < 20 && this.shown <= 0;
  }
  dispose() { this.zones?.removeFromParent(); this.zones?.geometry.dispose(); this.zones?.material.dispose(); }
}
