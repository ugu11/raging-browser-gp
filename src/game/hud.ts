import type { Spline } from '../ac/spline.ts';
import { WARNINGS } from './limits.ts';

export const clock = (s: number | null | undefined) => {
  if (s == null || !Number.isFinite(s)) return '–:––.–––';
  const ms = Math.round(s * 1000);
  return `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
};
/** Time left in a long race, rounded up so that it reads 0:00 only once time is up. */
export const countdown = (s: number) => {
  const n = Math.max(0, Math.ceil(s)), h = Math.floor(n / 3600), two = (v: number) => String(v).padStart(2, '0');
  return h ? `${h}:${two(Math.floor(n / 60) % 60)}:${two(n % 60)}` : `${Math.floor(n / 60)}:${two(n % 60)}`;
};
export const pointsText = (p: number | null | undefined) => (p == null ? '–' : p.toLocaleString('en'));
/** A record: whose, and in how many ms. */
export interface Mark { name: string; time: number }
export interface Standing { name: string; me: boolean; /** The highest is first. */ rank: number; x: number; z: number; done: boolean; offline: boolean; /** Seconds or laps to the player, minus when ahead. */ gap: string }

/** Driving overlay. Plain DOM writes, throttled, so it never competes with the renderer. */
export class Hud {
  readonly el = document.createElement('div');
  private $: Record<string, HTMLElement> = {};
  private map: { canvas: HTMLCanvasElement; base: HTMLCanvasElement; at: (x: number, z: number) => [number, number] } | null = null;
  private last = 0;
  private cache = new Map<string, string>();
  private noteTimer = 0;

  constructor(spline: Spline | null, startS: number) {
    this.el.className = 'hud';
    this.el.innerHTML = `
      <ol class="board" data-id="board"></ol>
      <div class="timing"><div data-id="leftRow" hidden><span>Time left</span><b data-id="left"></b></div><div><span data-id="lapLabel">Lap</span><b data-id="lap"></b></div><div><span data-id="nowLabel"></span><b data-id="now"></b></div><div data-id="lastRow"><span data-id="lastLabel"></span><b data-id="last"></b></div><div data-id="bestRow"><span data-id="bestLabel">Best</span><b data-id="best"></b></div><div data-id="limitsRow" hidden><span>Track limits</span><b data-id="limits"></b></div><div data-id="penaltyRow" hidden><span>Penalty</span><b data-id="penalty"></b></div>
        <div data-id="worldRow" class="record" hidden><span>World record <i data-id="worldBy"></i></span><b data-id="world"></b></div><div data-id="carRow" class="record" hidden><span>With this car <i data-id="carBy"></i></span><b data-id="car"></b></div></div>
      <div class="timing"><div data-id="leftRow" hidden><span>Time left</span><b data-id="left"></b></div><div><span data-id="lapLabel">Lap</span><b data-id="lap"></b></div><div><span data-id="nowLabel"></span><b data-id="now"></b></div><div data-id="lastRow"><span data-id="lastLabel"></span><b data-id="last"></b></div><div data-id="bestRow"><span data-id="bestLabel">Best</span><b data-id="best"></b></div><div data-id="limitsRow" hidden><span>Track limits</span><b data-id="limits"></b></div><div data-id="penaltyRow" hidden><span>Penalty</span><b data-id="penalty"></b></div></div>
      <p class="delta" data-id="delta" hidden></p>
      <div class="lights" data-id="lights" hidden><i></i><i></i><i></i><i></i><i></i></div>
      <p class="note" data-id="note" role="status"></p>
      <canvas class="map" data-id="map"></canvas>
      <div class="dash"><b class="gear" data-id="gear"></b><div><p><b data-id="speed"></b> km/h <span data-id="tow" hidden>Slipstream</span></p><div class="revs"><i data-id="revs"></i></div></div></div>
      <p class="net" data-id="net"></p>`;
    for (const e of this.el.querySelectorAll<HTMLElement>('[data-id]')) this.$[e.dataset.id!] = e;
    if (spline) this.drawMap(spline, startS);
    else this.$.map!.remove();
  }
  private set(id: string, v: string) {
    if (this.cache.get(id) === v) return;
    this.cache.set(id, v);
    this.$[id]!.textContent = v;
  }
  private drawMap(s: Spline, startS: number) {
    const canvas = this.$.map as HTMLCanvasElement, size = 190, dpr = Math.min(2, devicePixelRatio);
    const { x, z } = s.line, lim = [Infinity, -Infinity, Infinity, -Infinity];
    for (let i = 0; i < s.n; i++) { lim[0] = Math.min(lim[0]!, x[i]!); lim[1] = Math.max(lim[1]!, x[i]!); lim[2] = Math.min(lim[2]!, z[i]!); lim[3] = Math.max(lim[3]!, z[i]!); }
    const k = (size - 24) / Math.max(lim[1]! - lim[0]!, lim[3]! - lim[2]!, 1), cx = (lim[0]! + lim[1]!) / 2, cz = (lim[2]! + lim[3]!) / 2;
    // +X is the driver's left when facing +Z, so mirror X to get a map seen from above.
    const at = (px: number, pz: number): [number, number] => [size / 2 - (px - cx) * k, size / 2 - (pz - cz) * k];
    const base = document.createElement('canvas');
    for (const c of [canvas, base]) c.width = c.height = size * dpr;
    const g = base.getContext('2d')!;
    g.scale(dpr, dpr);
    for (const [w, c] of [[7, 'rgba(20,24,27,.75)'], [3.5, '#fff']] as const) {
      g.beginPath();
      for (let i = 0; i < s.n; i += Math.max(1, s.n >> 9)) g.lineTo(...at(x[i]!, z[i]!));
      if (s.closed) g.closePath();
      g.lineWidth = w; g.strokeStyle = c; g.lineJoin = 'round'; g.stroke();
    }
    const p = s.sample(startS), [mx, my] = at(p.x, p.z);
    g.save(); g.translate(mx, my); g.rotate(p.heading); g.fillStyle = '#ffce1f'; g.fillRect(-6, -1.5, 12, 3); g.restore();
    canvas.getContext('2d')!.scale(dpr, dpr);
    this.map = { canvas, base, at };
  }
  /** 0-5 red lamps; 'go' clears them; null hides. */
  lights(n: number | 'go' | null) {
    const e = this.$.lights!, key = String(n);
    if (e.dataset.n === key) return false;
    e.dataset.n = key;
    e.hidden = n === null;
    [...e.children].forEach((c, i) => c.className = n === 'go' ? 'go' : i < Number(n) ? 'on' : '');
    return true;
  }
  note(text: string, seconds = 0) {
    this.set('note', text);
    clearTimeout(this.noteTimer);
    if (seconds) this.noteTimer = window.setTimeout(() => this.set('note', ''), seconds * 1000);
  }
  /** The best laps anyone drove here, and with this car. Null where nobody has yet. */
  records(world: Mark | null, car: Mark | null) {
    for (const [id, m] of [['world', world], ['car', car]] as const) {
      this.$[`${id}Row`]!.hidden = false;
      this.set(id, m ? clock(m.time / 1000) : 'None yet');
      this.set(`${id}By`, m?.name ?? '');
    }
  }
  /** Seconds won or lost on the best lap, minus when faster. Null hides it. */
  delta(d: number | null, digits = 2) {
    const e = this.$.delta!;
    if (e.hidden !== (d === null)) e.hidden = d === null;
    if (d === null || performance.now() - this.deltaAt < 80) return;
    this.deltaAt = performance.now();
    const text = Math.abs(d).toFixed(digits), even = Number(text) === 0;
    this.set('delta', `${even ? '±' : d < 0 ? '−' : '+'}${text}`);
    const state = even ? '' : d < 0 ? 'ahead' : 'behind';
    if (e.dataset.state !== state) e.dataset.state = state;
  }
  private deltaAt = 0;
  frame(speed: number, rpm: number, maxRpm: number, gear: number, tow: number) {
    this.$.tow!.hidden = tow < (this.$.tow!.hidden ? 0.25 : 0.15);
    this.set('speed', String(Math.round(Math.abs(speed) * 3.6)));
    this.set('gear', gear < 0 ? 'R' : String(gear));
    const f = Math.min(1, rpm / maxRpm);
    this.$.revs!.style.transform = `scaleX(${f.toFixed(3)})`;
    this.$.revs!.classList.toggle('red', f > 0.92);
  }
  slow(now: number, d: { lap: number; total: number; /** Seconds left in a timed race. */ left: number | null; qualifying: boolean; /** How far along a rally stage, 0 to 1. */ stage: number | null; /** Points instead of times. */ drift: { now: number; last?: number; best: number | null } | null; current: number | null; last?: number; best?: number; valid: boolean; lastValid: boolean; warnings: number; penalty: number; standings: Standing[]; online: boolean; net: string }) {
    if (now - this.last < 80) return;
    this.last = now;
    this.$.leftRow!.hidden = d.left === null;
    if (d.left !== null) this.set('left', countdown(d.left));
    this.$.lastRow!.hidden = this.$.bestRow!.hidden = d.stage !== null;
    this.set('lapLabel', d.drift ? 'Run' : d.stage !== null ? 'Stage' : d.qualifying ? 'Qualifying lap' : 'Lap');
    this.set('lap', d.stage !== null ? `${Math.floor(Math.min(1, Math.max(0, d.stage)) * 100)}%` : d.total ? `${Math.min(d.lap, d.total)} / ${d.total}` : String(d.lap));
    this.set('now', d.drift ? pointsText(d.drift.now) : clock(d.current).slice(0, -2));
    this.set('last', d.drift ? pointsText(d.drift.last) : clock(d.last));
    this.set('best', d.drift ? pointsText(d.drift.best) : clock(d.best));
    this.set('bestLabel', d.drift ? 'Best run' : 'Best');
    this.set('nowLabel', d.drift ? 'This run' : d.valid ? 'Current' : 'Current, invalid');
    this.set('lastLabel', d.drift ? 'Last run' : d.lastValid ? 'Last' : 'Last, invalid');
    this.$.limitsRow!.hidden = !d.warnings;
    this.$.penaltyRow!.hidden = !d.penalty;
    this.set('limits', `${d.warnings} / ${WARNINGS}`);
    this.set('penalty', `+${d.penalty} s`);
    this.set('net', d.net);
    const order = [...d.standings].sort((a, b) => b.rank - a.rank);
    const key = d.online ? order.map((s) => `${s.name}|${s.me}|${s.done}|${s.offline}`).join() : '';
    if (this.cache.get('board') !== key) {
      this.cache.set('board', key);
      this.$.board!.replaceChildren(...(d.online ? order : []).map((s) => {
        const li = document.createElement('li');
        const name = document.createElement('span'), gap = document.createElement('b');
        name.textContent = s.name;
        li.append(name, gap);
        li.className = [s.me && 'me', s.done && 'done', s.offline && 'offline'].filter(Boolean).join(' ');
        return li;
      }));
    }
    if (d.online) order.forEach((s, i) => { const b = this.$.board!.children[i]?.lastElementChild; if (b && b.textContent !== s.gap) b.textContent = s.gap; });
    if (this.map) {
      const g = this.map.canvas.getContext('2d')!, w = 190;
      g.clearRect(0, 0, w, w);
      g.drawImage(this.map.base, 0, 0, w, w);
      for (const s of [...order].sort((a, b) => Number(a.me) - Number(b.me))) {
        g.beginPath();
        g.arc(...this.map.at(s.x, s.z), s.me ? 5.5 : 4.5, 0, 7);
        g.fillStyle = s.me ? '#ffce1f' : '#e4402a';
        g.fill();
        g.lineWidth = 1.5; g.strokeStyle = '#14181b'; g.stroke();
      }
    }
  }
}
