import { layerGain, type Layer } from '../../ac/bank.ts';
import { aim, gainNode, loopOf, preset } from './nodes.ts';

/** The engine recordings of a mod's sound bank, as stored in the pack. */
export interface BankFiles { layers: (Layer & { clip: number })[]; clips: ArrayBuffer[] }
export interface Bank { layers: (Layer & { clip: number })[]; clips: (AudioBuffer | null)[]; /** brings the bank to the loudness of the synthesised engines */ level: number }

export async function decodeBank(ctx: BaseAudioContext, files: BankFiles, maxRpm: number): Promise<Bank | null> {
  const clips = await Promise.all(files.clips.map((c) => ctx.decodeAudioData(c.slice(0)).catch(() => null)));
  const power = clips.map((b) => { if (!b) return 0; const d = b.getChannelData(0); let e = 0; for (const v of d) e += v * v; return e / d.length; });
  const layers = files.layers.filter((l) => power[l.clip]! > 1e-8);
  // Flat out through the upper half of the revs, where banks are mastered to be loudest.
  let sum = 0;
  for (let i = 0; i < 10; i++) for (const l of layers) sum += (layerGain(l, maxRpm * (0.5 + i * 0.05), 1) ** 2 * power[l.clip]!) / 10;
  return sum > 1e-9 ? { layers, clips, level: 0.28 / Math.sqrt(sum) } : null;
}

/** Plays a bank: every layer is a loop pitched to the revs, faded by revs and throttle. Only audible layers run. */
export class BankVoice {
  private ctx: BaseAudioContext;
  private bank: Bank;
  private out: AudioNode;
  private playing: ({ source: AudioBufferSourceNode; gain: GainNode; quiet: number } | null)[];
  constructor(ctx: BaseAudioContext, bank: Bank, to: AudioNode) { this.ctx = ctx; this.bank = bank; this.out = gainNode(ctx, to, bank.level); this.playing = bank.layers.map(() => null); }
  update(rpm: number, throttle: number, doppler: number, t: number) {
    this.bank.layers.forEach((l, i) => {
      const g = layerGain(l, rpm, throttle);
      let p = this.playing[i]!;
      if (!p) {
        if (g < 0.01) return;
        const gain = gainNode(this.ctx, this.out);
        p = this.playing[i] = { gain, source: loopOf(this.ctx, this.bank.clips[l.clip]!, gain), quiet: 0 };
      }
      if (g >= 0.01) p.quiet = 0;
      else if (!p.quiet) p.quiet = t;
      else if (t - p.quiet > 0.5) { p.source.stop(); p.gain.disconnect(); this.playing[i] = null; return; }
      const rate = Math.min(4, Math.max(0.2, (rpm / l.rpm) * 2 ** (l.tune / 12) * doppler));
      preset(p.source.playbackRate, rate);
      aim(p.source.playbackRate, rate, t, 0.022); aim(p.gain.gain, g, t, 0.03);
    });
  }
  stop(at: number) { for (const p of this.playing) p?.source.stop(at); }
}
