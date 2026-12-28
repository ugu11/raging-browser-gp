/** Small helpers for building and steering Web Audio graphs. */
const targets = new WeakMap<AudioParam, number>();
/** Sets a parameter that has not been heard yet, so that it does not glide in from its default. */
export function preset(p: AudioParam, value: number) { if (!targets.has(p)) { targets.set(p, value); p.value = value; } }
/** Glides a parameter to a value; skips the call when nothing changed. */
export function aim(p: AudioParam, value: number, t: number, tau: number) {
  const last = targets.get(p);
  if (last !== undefined && Math.abs(value - last) <= Math.abs(last) * 0.001) return;
  targets.set(p, value);
  p.setTargetAtTime(value, t, tau);
}
export function gainNode(ctx: BaseAudioContext, to: AudioNode, value = 0) { const g = ctx.createGain(); g.gain.value = value; g.connect(to); return g; }
export function filterNode(ctx: BaseAudioContext, to: AudioNode, type: BiquadFilterType, hz: number, q: number, db = 0) {
  const f = ctx.createBiquadFilter();
  // Once per block is smooth enough and far cheaper than new coefficients for every sample.
  f.frequency.automationRate = 'k-rate';
  f.type = type; f.frequency.value = Math.min(hz, ctx.sampleRate * 0.45); f.Q.value = q; f.gain.value = db;
  f.connect(to);
  return f;
}
export function loopOf(ctx: BaseAudioContext, buffer: AudioBuffer, to: AudioNode, rate = 1) {
  const s = ctx.createBufferSource();
  s.buffer = buffer; s.loop = true; s.playbackRate.value = rate;
  s.connect(to);
  s.start(0, Math.random() * buffer.duration * 0.9);
  return s;
}
