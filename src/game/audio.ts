import { dice } from './sound/engine.ts';
import { gravelLoop, howlLoop, KERB_LOOP_HZ, kerbLoop, scrapeLoop, squealLoop, tyreMix, type TyreState } from './sound/tyres.ts';
import { aim, filterNode, gainNode, loopOf } from './sound/nodes.ts';
import { burst, decodeSounds, EngineVoice, type Heard, type Ready, type Shared, type SoundCar } from './sound/voice.ts';

interface Vec { x: number; y: number; z: number }
/** The tyre, kerb and wall sounds, made once per page: it takes a quarter of a second. */
let loops: { rate: number; noise: Loop; squeal: Loop; howl: Loop; kerb: Loop; gravel: Loop; scrape: Loop } | undefined;
type Loop = Float32Array<ArrayBuffer>;
function loopsAt(rate: number) {
  if (loops?.rate === rate) return loops;
  const rand = dice(0.37);
  return (loops = { rate, noise: Float32Array.from({ length: rate * 3 }, () => rand() * 2 - 1), squeal: squealLoop(rate, rand), howl: howlLoop(rate, rand), kerb: kerbLoop(rate, rand), gravel: gravelLoop(rate, rand), scrape: scrapeLoop(rate, rand) });
}
const NONE: Ready = { loops: [], bank: null };
const SOUND_SPEED = 343, AUDIBLE = 0.006;
/** How a car at `at` reaches a listener who looks along `look`: loudness, stereo position and pitch. */
export function placeSound(ear: Vec, look: Vec, earSpeed: Vec, at: Vec, speed: Vec) {
  const x = at.x - ear.x, y = at.y - ear.y, z = at.z - ear.z, far = Math.hypot(x, y, z), n = Math.max(1, far);
  const closing = ((earSpeed.x - speed.x) * x + (earSpeed.y - speed.y) * y + (earSpeed.z - speed.z) * z) / n;
  return { far, level: 0.62 / (1 + (far / 14) ** 2), pan: Math.max(-0.9, Math.min(0.9, (z * look.x - x * look.z) / n)), doppler: Math.min(1.35, Math.max(0.7, SOUND_SPEED / (SOUND_SPEED - Math.max(-110, Math.min(110, closing))))) };
}
/** Straight up to 0.75, then bends so that nothing leaves -0.97..0.97. */
export const softClip = (x: number) => { const a = Math.abs(x); return a < 0.75 ? x : Math.sign(x) * (0.75 + 0.22 * Math.tanh((a - 0.75) / 0.22)); };

/** All sound: engines from the mod's recordings if it has any, everything else synthesised in the browser. No AudioWorklet: it does not exist on plain-http addresses such as a LAN game. */
export class Sound {
  private ctx: BaseAudioContext;
  private out: GainNode;
  private shared: Shared;
  private voices = new Map<string, EngineVoice>();
  private decoded = new Map<SoundCar, Ready | null>();
  private axles: { scrub: GainNode; tone: BiquadFilterNode; squeal: GainNode; howl: GainNode; sources: AudioBufferSourceNode[]; pan: StereoPannerNode }[];
  private kerb: { source: AudioBufferSourceNode; gain: GainNode; pan: StereoPannerNode };
  private grass: GainNode; private gravel: GainNode; private road: GainNode; private wind: GainNode; private scraping: GainNode; private drops: GainNode;
  private onHide = () => { if (this.ctx instanceof AudioContext) void (document.hidden ? this.ctx.suspend() : this.ctx.resume()); };

  constructor(volume: number, ctx: BaseAudioContext = new AudioContext()) {
    this.ctx = ctx;
    if (ctx instanceof AudioContext) { void ctx.resume(); document.addEventListener('visibilitychange', this.onHide); }
    const clip = ctx.createWaveShaper(), guard = ctx.createDynamicsCompressor();
    clip.curve = Float32Array.from({ length: 4097 }, (_, i) => softClip(((i - 2048) / 2048) * 2));
    guard.threshold.value = -12; guard.knee.value = 8; guard.ratio.value = 12; guard.attack.value = 0.003; guard.release.value = 0.18;
    this.out = ctx.createGain();
    this.out.gain.value = volume * 0.5;
    // The curve covers -2..2, hence the halving on the way in.
    this.out.connect(guard).connect(gainNode(ctx, clip, 0.5)); clip.connect(ctx.destination);
    const made = loopsAt(ctx.sampleRate), keep = (d: Loop) => { const b = ctx.createBuffer(1, d.length, ctx.sampleRate); b.copyToChannel(d, 0); return b; };
    this.shared = { ctx, out: this.out, noise: keep(made.noise), squeal: keep(made.squeal), howl: keep(made.howl), waves: new Map() };
    const { noise, squeal, howl } = this.shared, hiss = (type: BiquadFilterType, hz: number, q: number) => { const g = gainNode(ctx, this.out); loopOf(ctx, noise, filterNode(ctx, g, type, hz, q)); return g; };
    this.axles = [0, 1].map(() => {
      const pan = ctx.createStereoPanner(), scrub = gainNode(ctx, pan), sq = gainNode(ctx, pan), ho = gainNode(ctx, pan), tone = filterNode(ctx, scrub, 'bandpass', 620, 0.9);
      pan.connect(this.out);
      loopOf(ctx, noise, tone);
      return { scrub, tone, squeal: sq, howl: ho, pan, sources: [loopOf(ctx, squeal, sq), loopOf(ctx, howl, ho)] };
    });
    const pan = ctx.createStereoPanner(), gain = gainNode(ctx, pan);
    pan.connect(this.out);
    this.kerb = { pan, gain, source: loopOf(ctx, keep(made.kerb), filterNode(ctx, gain, 'lowpass', 1100, 0.5)) };
    this.grass = hiss('lowpass', 330, 0.7); this.road = hiss('lowpass', 420, 0.5); this.wind = hiss('bandpass', 1000, 0.35);
    this.gravel = gainNode(ctx, this.out); loopOf(ctx, keep(made.gravel), this.gravel);
    this.drops = hiss('bandpass', 3200, 0.3);
    this.scraping = gainNode(ctx, this.out); loopOf(ctx, keep(made.scrape), this.scraping);
  }
  setVolume(v: number) { this.out.gain.setTargetAtTime(v * 0.5, this.ctx.currentTime, 0.02); }

  /** Call every frame for each car that can be heard. Cars out of earshot, or no longer updated, cost nothing. */
  engine(id: string, car: SoundCar, h: Heard) {
    const t = this.ctx.currentTime;
    for (const [k, v] of this.voices) if (t - v.seen > 1) { v.stop(); this.voices.delete(k); }
    let v = this.voices.get(id);
    if (h.level < AUDIBLE) {
      if (v && t - (v.quietSince < 0 ? (v.quietSince = t) : v.quietSince) > 0.4) { v.stop(); this.voices.delete(id); }
      else v?.update(h);
      return;
    }
    if (!v) {
      const ready = this.recordings(car);
      if (!ready) return;
      this.voices.set(id, (v = new EngineVoice(this.shared, car, ready)));
    }
    v.quietSince = -1;
    v.update(h);
  }
  /** Decodes a mod's own engine recordings once; null until that is done, empty if none of them could be read. */
  private recordings(car: SoundCar) {
    if (!car.recordings.length && !car.bank) return NONE;
    const known = this.decoded.get(car);
    if (known !== undefined) return known;
    this.decoded.set(car, null);
    void decodeSounds(this.ctx, car).catch(() => NONE).then((r) => this.decoded.set(car, r));
    return null;
  }
  get playing() { return this.voices.size; }

  /** Tyres, kerbs and wind of the player's own car. */
  tyres(s: TyreState, speed: number) {
    const t = this.ctx.currentTime, m = tyreMix(s, speed);
    m.axles.forEach((a, i) => {
      const n = this.axles[i]!;
      aim(n.scrub.gain, a.scrub * 0.85, t, 0.05); aim(n.tone.frequency, 480 + 500 * Math.min(1, Math.abs(speed) / 60), t, 0.1);
      aim(n.squeal.gain, a.squeal * 0.55, t, 0.045); aim(n.howl.gain, a.howl * 0.95, t, 0.06);
      for (const src of n.sources) aim(src.playbackRate, a.pitch, t, 0.09);
      aim(n.pan.pan, a.pan, t, 0.1);
    });
    aim(this.kerb.gain.gain, m.kerb * 0.9, t, 0.025); aim(this.kerb.source.playbackRate, Math.min(4, m.kerbHz / KERB_LOOP_HZ), t, 0.05); aim(this.kerb.pan.pan, m.kerbPan, t, 0.05);
    aim(this.grass.gain, m.grass * 1.1, t, 0.06); aim(this.gravel.gain, m.gravel * 0.8, t, 0.06);
    aim(this.road.gain, m.road * 0.2, t, 0.1); aim(this.wind.gain, 0.13 * Math.min(1.3, speed / 75) ** 2, t, 0.15);
  }
  /** Rain around the listener, 0..1. Call every frame. */
  rain(amount: number) { aim(this.drops.gain, 0.045 * amount, this.ctx.currentTime, 0.25); }
  /** Body against a wall or another car, 0..1. Call every frame. */
  scrape(amount: number) { aim(this.scraping.gain, 0.8 * Math.min(1, Math.max(0, amount)) ** 0.7, this.ctx.currentTime, 0.03); }
  hit(strength: number) {
    const size = Math.min(1.4, strength / 9);
    burst(this.shared, this.out, 'lowpass', 420, 90, 0.7, 0.4, size * 1.3);
    burst(this.shared, this.out, 'bandpass', 2300, 700, 0.8, 0.16, size * 0.5);
  }
  beep(high: boolean) {
    const o = this.ctx.createOscillator(), g = gainNode(this.ctx, this.out), t = this.ctx.currentTime;
    o.frequency.value = high ? 1040 : 520;
    g.gain.setValueAtTime(0.35, t); g.gain.exponentialRampToValueAtTime(0.001, t + (high ? 0.6 : 0.2));
    o.connect(g); o.start(t); o.stop(t + 0.7);
  }
  dispose() {
    document.removeEventListener('visibilitychange', this.onHide);
    if (this.ctx instanceof AudioContext) void this.ctx.close();
  }
}
