import type { Controls } from './physics.ts';

/** The parts of a browser's Gamepad that matter here. */
export interface Pad { readonly id: string; readonly connected: boolean; readonly mapping: string; readonly axes: readonly number[]; readonly buttons: readonly { readonly value: number }[] }
/** One axis or button of one device, with its readings at rest and fully pressed. `nth` tells two of the same model apart. */
export interface Source { id: string; nth: number; kind: 'axis' | 'button'; i: number; from: number; to: number }
export type Action = 'reset' | 'camera' | 'line' | 'ghost' | 'menu';
export type Role = 'steer' | 'throttle' | 'brake' | 'handbrake' | 'look' | Action;
/** What the driver showed us during setup. `steer` runs from straight ahead to full left. */
export type Wheel = Partial<Record<Role, Source>> & Record<'steer' | 'throttle' | 'brake', Source>;
/** All positive to the left, pedals 0 to 1. */
export interface Reading { steer: number; throttle: number; brake: number; handbrake: Controls['handbrake']; look: boolean; pressed: Set<Action>; device: NonNullable<Controls['device']> }

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const ACTIONS: Action[] = ['reset', 'camera', 'line', 'menu'];
const present = (pads: readonly (Pad | null)[]) => pads.filter((p): p is Pad => !!p?.connected);

/** Every controller the browser shows us. It keeps them hidden until a button is pressed. */
export function connected(): Pad[] {
  try { return present([...(navigator.getGamepads?.() ?? [])]); } catch { return []; } // blocked by the page around us
}
/** "Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e ...)" or "045e-0b12-Xbox..." without the extras. */
export const nameOf = (p: Pick<Pad, 'id'>) => p.id.replace(/\s*\((?:[^()]*(?:Vendor|STANDARD)[^()]*)\)\s*$/i, '').replace(/^[0-9a-f]{1,4}-[0-9a-f]{1,4}-/i, '').trim() || 'Controller';

const find = (pads: Pad[], s: Pick<Source, 'id' | 'nth'>) => pads.filter((p) => p.id === s.id)[s.nth];
/** Axes that have reported something. Until then they read 0, which on many pedals means half pressed. */
const awake = new Set<string>();
/** 0 at rest and 1 when fully pressed; may go beyond either. */
function value(pads: Pad[], s: Source | undefined) {
  const p = s && find(pads, s), raw = s && (s.kind === 'axis' ? p?.axes[s.i] : p?.buttons[s.i]?.value);
  if (!s || raw === undefined) return 0;
  if (s.kind === 'axis' && Math.abs(s.from) > 0.2) {
    const key = `${s.id}|${s.nth}|${s.i}`;
    if (raw !== 0) awake.add(key);
    else if (!awake.has(key)) return 0;
  }
  return (raw - s.from) / (s.to - s.from);
}

export function readWheel(pads: Pad[], w: Wheel, range: number): Reading | null {
  if (!find(pads, w.steer)) return null;
  const on = (r: Role) => value(pads, w[r]) > 0.5;
  return {
    steer: clamp(value(pads, w.steer) / range, -1, 1), throttle: clamp(value(pads, w.throttle), 0, 1), brake: clamp(value(pads, w.brake), 0, 1),
    // A lever passes on how far it is pulled, a button only that it is.
    handbrake: w.handbrake?.kind === 'axis' ? clamp(value(pads, w.handbrake), 0, 1) : on('handbrake'), look: on('look'), pressed: new Set(ACTIONS.filter(on)), device: 'wheel',
  };
}

/** Play in the stick, and at both ends of the triggers. */
const STICK = 0.1, TRIGGER = 0.03;
const STANDARD: [Action, number][] = [['reset', 2], ['camera', 3], ['line', 8], ['menu', 9]];
/** Xbox, PlayStation and other pads with the usual layout. */
export function readPad(p: Pad): Reading {
  const x = p.axes[0] ?? 0, at = (i: number) => p.buttons[i]?.value ?? 0, trigger = (i: number) => clamp((at(i) - TRIGGER) / (1 - 2 * TRIGGER), 0, 1);
  // Finer around the middle, where a thumb needs it.
  const steer = -Math.sign(x) * clamp((Math.abs(x) - STICK) / (0.97 - STICK), 0, 1) ** 1.5 || 0;
  return { steer, throttle: trigger(7), brake: trigger(6), handbrake: at(0) > 0.5, look: at(1) > 0.5, pressed: new Set(STANDARD.filter(([, i]) => at(i) > 0.5).map(([a]) => a)), device: 'stick' };
}

/** Everything the driver holds, the wheel first. Parts of the wheel are not read again as gamepads. */
export function readAll(pads: Pad[], wheel: Wheel | null, range: number): Reading[] {
  const own = wheel && readWheel(pads, wheel, range), parts = new Set(own ? Object.values(wheel!).map((s) => find(pads, s)) : []);
  return [...(own ? [own] : []), ...pads.filter((p) => p.mapping === 'standard' && !parts.has(p)).map(readPad)];
}

export const STEPS: { role: Role; ask: string; optional?: boolean }[] = [
  { role: 'steer', ask: 'Turn the wheel a quarter turn to the left and hold it' },
  { role: 'throttle', ask: 'Press the throttle all the way, then let go' },
  { role: 'brake', ask: 'Press the brake as hard as you ever will, then let go' },
  { role: 'handbrake', ask: 'Pull the handbrake all the way and let go, or press a button for it', optional: true },
  { role: 'reset', ask: 'Press a button to put the car back on the track', optional: true },
  { role: 'camera', ask: 'Press a button to change camera', optional: true },
  { role: 'look', ask: 'Press a button to look back', optional: true },
  { role: 'line', ask: 'Press a button to switch the racing line', optional: true },
  { role: 'menu', ask: 'Press a button for the menu', optional: true },
];
/** How far an axis has to move to be the one meant, and how long the wheel has to be held, in ms. */
const TURNED = 0.15, PRESSED = 0.4, HOLD = 400;

/** Finds out which axis or button does what by asking for one after the other. */
export class WheelSetup {
  step = 0;
  private found: Partial<Record<Role, Source>> = {};
  private rest = new Map<string, number>();
  private peak = new Map<string, Source>();
  private held = 0;
  /** Everything should be at rest now. */
  constructor(pads: Pad[]) { this.all(pads); }
  get done() { return this.step >= STEPS.length; }
  get wheel(): Wheel | null { const { steer, throttle, brake } = this.found; return steer && throttle && brake ? { ...this.found, steer, throttle, brake } : null; }
  skip() { if (STEPS[this.step]?.optional) this.next(); }

  private all(pads: Pad[]): Source[] {
    return pads.flatMap((p) => {
      const nth = pads.filter((x) => x.id === p.id).indexOf(p);
      const of = (kind: Source['kind'], to: number, i: number): Source => {
        const key = `${p.id}|${nth}|${kind}|${i}`;
        if (!this.rest.has(key)) this.rest.set(key, to);
        return { id: p.id, nth, kind, i, from: this.rest.get(key)!, to };
      };
      return [...p.axes.map((v, i) => of('axis', v, i)), ...p.buttons.map((b, i) => of('button', b.value, i))];
    });
  }
  /** Call often. Returns true when it moved on to the next step. */
  update(pads: Pad[], now: number): boolean {
    const role = STEPS[this.step]?.role;
    if (!role) return false;
    const moved = (s: Source) => Math.abs(s.to - s.from), key = (s: Source) => `${s.id}|${s.nth}|${s.kind}|${s.i}`;
    // Both pedals may share an axis, one each way. Otherwise nothing gets two jobs.
    const taken = (s: Source) => Object.entries(this.found).some(([r, f]) => key(f) === key(s) && (r === 'steer' || Math.sign(f.to - f.from) === Math.sign(s.to - s.from)));
    const live = this.all(pads).filter((s) => !taken(s)), most = (kind: Source['kind'], list: Source[]) => list.filter((s) => s.kind === kind).sort((a, b) => moved(b) - moved(a))[0];
    if (role === 'steer') {
      const s = most('axis', live);
      if (!s || moved(s) < TURNED) { this.held = 0; return false; }
      this.held ||= now;
      if (now - this.held < HOLD) return false;
      // Straight ahead is the middle of the axis, wherever the wheel was when setup began.
      return this.take(role, { ...s, from: 0, to: Math.sign(s.to - s.from) });
    }
    for (const s of live) if (moved(s) > (this.peak.has(key(s)) ? moved(this.peak.get(key(s))!) : PRESSED)) this.peak.set(key(s), s);
    // Some pedals and levers press a button as well; the axis is the one that knows how far.
    const peaks = [...this.peak.values()], pedal = role === 'throttle' || role === 'brake' || role === 'handbrake';
    const best = pedal ? most('axis', peaks) ?? most('button', peaks) : most('button', peaks) ?? most('axis', peaks);
    const back = best && live.find((s) => key(s) === key(best));
    if (!best || (back && moved(back) > moved(best) * 0.3)) return false;
    // A little play at both ends, so that it is truly off when released and on when pressed.
    const span = best.to - best.from;
    return this.take(role, { ...best, from: best.from + span * 0.03, to: best.to - span * 0.03 });
  }
  private take(role: Role, s: Source) { this.found[role] = s; this.next(); return true; }
  private next() { this.step++; this.peak.clear(); this.held = 0; }
}
