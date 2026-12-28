import { characterOf } from '../../ac/class.ts';
import type { Engine } from '../../ac/engine.ts';
import type { CarSpecs } from '../../ac/pack.ts';
import { blend, designOf, engineMix, engineWave, motorWave, seamless, soundRpm, type Design, type EngineState } from './engine.ts';
import { aim, filterNode, gainNode, loopOf, preset } from './nodes.ts';
import { BankVoice, decodeBank, type Bank, type BankFiles } from './recorded.ts';

export interface Recording { /** 0 when the file name does not say */ rpm: number; data: ArrayBuffer }
/** What a car model tells the sound code. */
export interface SoundCar { specs: CarSpecs; engine: Engine; recordings: Recording[]; /** the mod's own sound bank */ bank?: BankFiles }
/** A mod's sounds, ready to play; both empty when the engine has to be synthesised. */
export interface Ready { loops: { rpm: number; buffer: AudioBuffer }[]; bank: Bank | null }
export interface Heard extends EngineState { gear: number; level: number; /** metres to the listener */ far: number; pan: number; /** pitch factor */ doppler: number; sliding: boolean }
/** Buffers every voice shares. */
export interface Shared { ctx: BaseAudioContext; out: AudioNode; noise: AudioBuffer; squeal: AudioBuffer; howl: AudioBuffer; /** engine waves by car: with load, without */ waves: Map<SoundCar, [PeriodicWave, PeriodicWave]> }

/** A short puff of noise: pops, blow-off, knocks. */
export function burst(s: Shared, to: AudioNode, type: BiquadFilterType, from: number, down: number, q: number, seconds: number, level: number, attack = 0.002) {
  const t = s.ctx.currentTime, src = s.ctx.createBufferSource(), g = gainNode(s.ctx, to), f = filterNode(s.ctx, g, type, from, q);
  src.buffer = s.noise;
  f.frequency.setValueAtTime(from, t); f.frequency.exponentialRampToValueAtTime(down, t + seconds);
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(level, t + attack); g.gain.setTargetAtTime(0, t + attack, seconds / 5);
  src.connect(f);
  src.start(t, Math.random()); src.stop(t + seconds * 1.4);
  src.onended = () => g.disconnect();
}

/** Decoded and loopable, lowest rpm first. A file without an rpm in its name counts as recorded at 60% of the limiter. */
async function decodeLoops(ctx: BaseAudioContext, car: SoundCar): Promise<Ready['loops']> {
  const list = await Promise.all(car.recordings.map(async (r) => {
    const raw = await ctx.decodeAudioData(r.data.slice(0)).catch(() => null);
    if (!raw || raw.duration < 0.05 || raw.duration > 60) return null;
    const mono = new Float32Array(raw.length);
    for (let c = 0; c < raw.numberOfChannels; c++) { const d = raw.getChannelData(c); for (let i = 0; i < d.length; i++) mono[i]! += d[i]! / raw.numberOfChannels; }
    // Mods are mastered at any loudness; bring them to that of the synthesised engines.
    let sum = 0;
    for (const v of mono) sum += v * v;
    const loud = Math.sqrt(sum / mono.length);
    if (loud < 1e-4) return null;
    const x = seamless(mono, Math.round(raw.sampleRate * 0.08)), buffer = ctx.createBuffer(1, x.length, raw.sampleRate);
    for (let i = 0; i < x.length; i++) x[i]! *= 0.28 / loud;
    buffer.copyToChannel(x, 0);
    return { rpm: r.rpm || car.specs.maxRpm * 0.6, buffer };
  }));
  return list.filter((r) => r !== null).sort((a, b) => a.rpm - b.rpm);
}

/** Plain files win over the bank: whoever put them there did so for this game. */
export async function decodeSounds(ctx: BaseAudioContext, car: SoundCar): Promise<Ready> {
  const loops = await decodeLoops(ctx, car);
  return { loops, bank: loops.length || !car.bank ? null : await decodeBank(ctx, car.bank, car.specs.maxRpm) };
}

/** One car's engine, and its tyres when it is somebody else's. */
export class EngineVoice {
  /** Time of the last update; a voice nobody updates is a car that left. */
  seen = 0;
  quietSince = -1;
  private s: Shared;
  private car: SoundCar;
  private design: Design;
  private sources: AudioScheduledSourceNode[] = [];
  private oscs: OscillatorNode[] = [];
  private loops: { rpm: number; source: AudioBufferSourceNode; gain: GainNode }[] = [];
  private bank?: BankVoice;
  private on: GainNode; private off: GainNode; private pre: GainNode;
  private breath?: { filter: BiquadFilterNode; gain: GainNode };
  private wobble?: GainNode;
  private extra?: { osc: OscillatorNode; gain: GainNode };
  private low: BiquadFilterNode;
  private shift: GainNode; private chop: GainNode; private level: GainNode;
  private pan: StereoPannerNode;
  private slide?: { gain: GainNode; sources: AudioBufferSourceNode[] };
  private gear: number | null = null;
  private lifted = -9; private blip = -9; private wasOn = false; private boost = 0;

  constructor(s: Shared, car: SoundCar, sounds: Ready) {
    this.s = s; this.car = car;
    const { ctx } = s, { engine } = car, recorded = sounds.loops.length > 0 || !!sounds.bank, d = (this.design = designOf(engine, car.specs)), electric = engine.layout === 'electric';
    this.pan = ctx.createStereoPanner();
    this.pan.connect(s.out);
    this.level = gainNode(ctx, this.pan);
    this.shift = gainNode(ctx, this.level, 1);
    this.chop = gainNode(ctx, this.shift, 1);
    this.low = filterNode(ctx, this.chop, 'lowpass', 900, 0.6);
    let into: AudioNode = this.low;
    if (!recorded && !electric) for (const [hz, q, db] of [...d.formants].reverse()) into = filterNode(ctx, into, 'peaking', hz, q, db);
    if (!electric) into = filterNode(ctx, into, 'highpass', 32, 0.6);
    this.pre = gainNode(ctx, into, 1);
    this.on = gainNode(ctx, this.pre); this.off = gainNode(ctx, this.pre);
    const t = ctx.currentTime + 0.005;
    if (recorded) {
      if (sounds.bank) this.bank = new BankVoice(ctx, sounds.bank, this.pre);
      for (const r of sounds.loops) { const gain = gainNode(ctx, this.pre), source = loopOf(ctx, r.buffer, gain); this.loops.push({ rpm: r.rpm, source, gain }); this.sources.push(source); }
      return;
    }
    const drift = ctx.createBufferSource();
    this.wobble = ctx.createGain(); this.wobble.gain.value = 0;
    // Noise played very slowly wanders at a few Hz.
    drift.buffer = s.noise; drift.loop = true; drift.playbackRate.value = 0.0005; drift.connect(this.wobble); drift.start(t, Math.random());
    this.sources.push(drift);
    let waves = s.waves.get(car);
    if (!waves) s.waves.set(car, (waves = [true, false].map((load) => { const w = electric ? motorWave(engine, load) : engineWave(engine, d, load); return ctx.createPeriodicWave(w.real, w.imag, { disableNormalization: true }); }) as [PeriodicWave, PeriodicWave]));
    for (const i of [0, 1]) {
      const o = ctx.createOscillator();
      o.setPeriodicWave(waves[i]!);
      o.connect(i ? this.off : this.on);
      this.wobble.connect(o.detune);
      o.start(t); // together, so that both waves stay on the same crank angle
      this.oscs.push(o); this.sources.push(o);
    }
    // Rushing gas: noise that swells with every firing.
    const gain = gainNode(ctx, this.pre), filter = filterNode(ctx, gain, 'bandpass', 900, 0.7), gate = gainNode(ctx, filter, 0.25), pulse = ctx.createGain();
    pulse.gain.value = electric ? 0 : 1.6;
    this.oscs[0]!.connect(pulse).connect(gate.gain);
    this.sources.push(loopOf(ctx, s.noise, gate));
    this.breath = { filter, gain };
    if (engine.aspiration !== 'na') {
      const osc = ctx.createOscillator(), g = gainNode(ctx, this.shift);
      osc.type = engine.aspiration === 'turbo' ? 'sine' : 'triangle';
      osc.connect(g); osc.start(t);
      this.extra = { osc, gain: g }; this.sources.push(osc);
    }
  }

  private get recorded() { return !!this.bank || this.loops.length > 0; }

  update(h: Heard) {
    const { ctx } = this.s, { specs, engine } = this.car, d = this.design, t = ctx.currentTime, dt = Math.min(0.1, Math.max(0, t - this.seen)), electric = engine.layout === 'electric';
    this.seen = t;
    const pressed = h.throttle > 0.1, revs = h.rpm / specs.maxRpm;
    if (!electric) {
      if (this.gear !== null && h.gear !== this.gear && h.gear > 0 && this.gear > 0) this.change(h.gear > this.gear, pressed && h.level > 0.05, t);
      if (this.wasOn && !pressed) {
        this.lifted = t;
        if (engine.aspiration === 'turbo' && this.boost > 0.45 && h.level > 0.03 && !this.recorded) burst(this.s, this.shift, 'bandpass', 3000, 1100, 1.1, 0.34, 0.34 * this.boost, 0.02);
      }
      if (!pressed && !this.recorded && h.level > 0.03 && revs > 0.38 && t - this.lifted < 1.3 && Math.random() < d.crackle * 15 * dt * (1 - (t - this.lifted) / 1.5)) this.pop(0.5 + Math.random());
    }
    this.gear = h.gear; this.wasOn = pressed;
    const want = pressed ? Math.min(1, Math.max(0, revs * 1.8 - 0.5)) : 0;
    this.boost += (want - this.boost) * (1 - Math.exp(-dt / (want > this.boost ? 0.35 : 0.12)));

    // Downshifts get a blip of throttle.
    const throttle = t - this.blip < 0.11 ? Math.max(h.throttle, 0.75) : h.throttle;
    const m = engineMix(engine, d, specs, { rpm: h.rpm, throttle, speed: h.speed }, h.far);
    // A bank has the throttle and the pipes in it already; only distance and the car's own loudness are left.
    if (this.bank) { m.cut = 16000 / (1 + (h.far / 55) ** 1.3); m.level = d.level * (0.55 + 0.45 * Math.min(1, revs)); }
    // Same call at the same moment for both waves, or they would drift apart.
    for (const o of this.oscs) preset(o.frequency, m.hz * h.doppler);
    preset(this.low.frequency, Math.min(m.cut, ctx.sampleRate * 0.45)); preset(this.pan.pan, h.pan);
    for (const o of this.oscs) aim(o.frequency, m.hz * h.doppler, t, 0.022);
    if (this.bank) this.bank.update(soundRpm(engine, specs.maxRpm, h.rpm), throttle, h.doppler, t);
    else if (this.loops.length) {
      const rpm = soundRpm(engine, specs.maxRpm, h.rpm), shares = blend(this.loops.map((l) => l.rpm), rpm);
      this.loops.forEach((l, i) => { preset(l.source.playbackRate, Math.min(4, Math.max(0.2, (rpm / l.rpm) * h.doppler))); aim(l.gain.gain, shares[i]!, t, 0.03); aim(l.source.playbackRate, Math.min(4, Math.max(0.2, (rpm / l.rpm) * h.doppler)), t, 0.022); });
    } else {
      aim(this.on.gain, Math.sin((m.on * Math.PI) / 2), t, 0.035); aim(this.off.gain, Math.cos((m.on * Math.PI) / 2), t, 0.05);
      aim(this.wobble!.gain, m.wobble * 3, t, 0.2);
      aim(this.breath!.gain.gain, m.noise, t, 0.05); aim(this.breath!.filter.frequency, m.breath, t, 0.05);
      if (this.extra) {
        const turbo = engine.aspiration === 'turbo';
        aim(this.extra.osc.frequency, (turbo ? m.whistleHz * (0.45 + 0.55 * this.boost) : m.whineHz) * h.doppler, t, 0.05);
        aim(this.extra.gain.gain, (turbo ? 0.055 * this.boost ** 1.5 * (0.4 + 0.6 * m.on) : m.whine) / (1 + h.far / 40), t, 0.06);
      }
    }
    aim(this.low.frequency, Math.min(m.cut, ctx.sampleRate * 0.45), t, 0.04);
    // Ignition cut on the limiter.
    aim(this.chop.gain, !electric && pressed && revs > 0.992 && (t * 13) % 1 < 0.45 ? 0.3 : 1, t, 0.007);
    aim(this.level.gain, m.level * h.level, t, 0.05);
    aim(this.pan.pan, h.pan, t, 0.05);

    if (h.sliding && !this.slide && Math.abs(h.speed) > 2) {
      const gain = gainNode(ctx, this.pan), low = filterNode(ctx, gain, 'lowpass', 6000, 0.5);
      this.slide = { gain, sources: [loopOf(ctx, this.s.squeal, low, 0.92 + engine.seed * 0.14), loopOf(ctx, this.s.howl, low)] };
      this.sources.push(...this.slide.sources);
    }
    if (this.slide) aim(this.slide.gain.gain, h.sliding ? h.level * 0.5 * Math.min(1, Math.abs(h.speed) / 10) : 0, t, h.sliding ? 0.06 : 0.12);
  }

  private change(up: boolean, driving: boolean, t: number) {
    const g = this.shift.gain;
    if (up) {
      const { race } = characterOf(this.car.specs), gap = race ? 0.045 : 0.11;
      g.setTargetAtTime(race ? 0.3 : 0.2, t, 0.009); g.setTargetAtTime(1, t + gap, 0.018);
      if (driving && !this.recorded && this.design.crackle > 0.45) this.pop(1.1);
    } else this.blip = t;
  }
  private pop(size: number) { burst(this.s, this.pre, 'lowpass', 1900, 350, 0.8, 0.05 + Math.random() * 0.06, size * 2.4); }

  /** Fades out and frees everything. */
  stop(tau = 0.05) {
    const t = this.s.ctx.currentTime;
    this.pan.disconnect();
    const last = gainNode(this.s.ctx, this.s.out, 1);
    this.pan.connect(last);
    last.gain.setTargetAtTime(0, t, tau);
    for (const s of this.sources) s.stop(t + tau * 8);
    this.bank?.stop(t + tau * 8);
    setTimeout(() => last.disconnect(), tau * 8000 + 200);
  }
}
