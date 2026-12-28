interface Voice { oscs: OscillatorNode[]; filter: BiquadFilterNode; gain: GainNode; pan: StereoPannerNode }

/** Synthesised sound: AC sound banks are FMOD files the browser cannot play. */
export class Sound {
  private ctx: AudioContext;
  private out: GainNode;
  private voices = new Map<string, Voice>();
  private skid: GainNode;
  private wind: GainNode;
  private noise: AudioBuffer;
  constructor(volume: number) {
    this.ctx = new AudioContext();
    void this.ctx.resume();
    this.out = this.ctx.createGain();
    this.out.gain.value = volume * 0.5;
    const limiter = this.ctx.createDynamicsCompressor();
    this.out.connect(limiter).connect(this.ctx.destination);
    this.noise = this.ctx.createBuffer(1, this.ctx.sampleRate * 2, this.ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    this.skid = this.hiss('bandpass', 1100, 3);
    this.wind = this.hiss('lowpass', 500, 0.5);
  }
  private hiss(type: BiquadFilterType, freq: number, q: number) {
    const s = this.ctx.createBufferSource(), f = this.ctx.createBiquadFilter(), g = this.ctx.createGain();
    s.buffer = this.noise; s.loop = true; f.type = type; f.frequency.value = freq; f.Q.value = q; g.gain.value = 0;
    s.connect(f).connect(g).connect(this.out);
    s.start();
    return g;
  }
  setVolume(v: number) { this.out.gain.value = v * 0.5; }
  engine(id: string, rpm: number, throttle: boolean, loudness: number, pan = 0) {
    let v = this.voices.get(id);
    if (!v) {
      const filter = this.ctx.createBiquadFilter(), gain = this.ctx.createGain(), panner = this.ctx.createStereoPanner();
      filter.type = 'lowpass'; gain.gain.value = 0;
      const oscs = (['sawtooth', 'square', 'sawtooth'] as const).map((type, i) => {
        const o = this.ctx.createOscillator(), g = this.ctx.createGain();
        o.type = type; o.detune.value = [0, -9, 11][i]!; g.gain.value = [0.5, 0.35, 0.25][i]!;
        o.connect(g).connect(filter); o.start();
        return o;
      });
      filter.connect(gain).connect(panner).connect(this.out);
      this.voices.set(id, (v = { oscs, filter, gain, pan: panner }));
    }
    const t = this.ctx.currentTime, f = rpm / 60; // crank frequency
    v.oscs[0]!.frequency.setTargetAtTime(f * 3, t, 0.02);
    v.oscs[1]!.frequency.setTargetAtTime(f * 1.5, t, 0.02);
    v.oscs[2]!.frequency.setTargetAtTime(f * 4.5, t, 0.02);
    v.filter.frequency.setTargetAtTime(300 + rpm * (throttle ? 0.42 : 0.16), t, 0.05);
    v.gain.gain.setTargetAtTime(loudness * (throttle ? 0.3 : 0.17), t, 0.04);
    v.pan.pan.setTargetAtTime(pan, t, 0.05);
  }
  surface(sliding: number, speed: number, loose: boolean) {
    const t = this.ctx.currentTime;
    this.skid.gain.setTargetAtTime(sliding * Math.min(1, speed / 12) * (loose ? 0.15 : 0.4), t, 0.05);
    this.wind.gain.setTargetAtTime(Math.min(0.35, speed / 220) + (loose ? Math.min(0.3, speed / 60) : 0), t, 0.1);
  }
  private burst(freq: number, seconds: number, level: number) {
    const s = this.ctx.createBufferSource(), f = this.ctx.createBiquadFilter(), g = this.ctx.createGain(), t = this.ctx.currentTime;
    s.buffer = this.noise; f.type = 'lowpass'; f.frequency.value = freq;
    g.gain.setValueAtTime(level, t); g.gain.exponentialRampToValueAtTime(0.001, t + seconds);
    s.connect(f).connect(g).connect(this.out); s.start(t, Math.random()); s.stop(t + seconds);
  }
  hit(strength: number) { this.burst(420, 0.35, Math.min(1.4, strength / 9)); }
  beep(high: boolean) {
    const o = this.ctx.createOscillator(), g = this.ctx.createGain(), t = this.ctx.currentTime;
    o.frequency.value = high ? 1040 : 520;
    g.gain.setValueAtTime(0.35, t); g.gain.exponentialRampToValueAtTime(0.001, t + (high ? 0.6 : 0.2));
    o.connect(g).connect(this.out); o.start(t); o.stop(t + 0.7);
  }
  dispose() { void this.ctx.close(); }
}
