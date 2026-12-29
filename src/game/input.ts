import { connected, readAll, type Action, type Reading, type Wheel } from './devices.ts';
import type { Controls } from './physics.ts';
import type { TouchControls } from './touch.ts';

const KEYS = {
  throttle: ['ArrowUp', 'KeyW'], brake: ['ArrowDown', 'KeyS'], left: ['ArrowLeft', 'KeyA'], right: ['ArrowRight', 'KeyD'], handbrake: ['Space'],
};
const ACTIONS: Record<string, Action> = { KeyR: 'reset', KeyC: 'camera', KeyL: 'line', KeyG: 'ghost', Escape: 'menu' };
const DRIVING = new Set([...Object.values(KEYS).flat(), 'KeyB', ...Object.keys(ACTIONS)]);

/** Keyboard (by key position, so WASD works on any layout), gamepads, wheels and the screen, all at once. */
export class Input {
  enabled = false;
  lookBack = false;
  wheel: Wheel | null = null;
  /** Part of the wheel's travel that gives full steering. */
  range = 1;
  touch: TouchControls | null = null;
  private down = new Set<string>();
  private held: Reading[] = [];
  /** Buttons that were already down; null before the first look. */
  private pressed: Set<Action> | null = null;
  private device: Controls['device'];
  private onAction: (a: Action) => void;
  private abort = new AbortController();
  constructor(onAction: (a: Action) => void) {
    this.onAction = onAction;
    const { signal } = this.abort;
    addEventListener('keydown', (e) => {
      if (!this.enabled || !DRIVING.has(e.code) || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as HTMLElement).closest?.('input, select, dialog')) return;
      e.preventDefault();
      this.down.add(e.code);
      this.touch?.using(false);
      const a = ACTIONS[e.code];
      if (a && !e.repeat) this.onAction(a);
    }, { signal });
    addEventListener('keyup', (e) => this.down.delete(e.code), { signal });
    addEventListener('blur', () => this.down.clear(), { signal });
  }
  /** For whatever is not a key: does it if the driver is driving. */
  act(a: Action) { if (this.enabled) this.onAction(a); }
  /** Looks at the controllers. Call once a frame, also while paused, so that the menu button can close the menu. */
  poll() {
    this.held = readAll(connected(), this.wheel, this.range);
    if (this.held.some((r) => Math.max(r.throttle, r.brake) > 0.2)) this.touch?.using(false);
    const now = new Set(this.held.flatMap((r) => [...r.pressed])), before = this.pressed ?? now;
    this.pressed = now;
    if (this.touch?.visible) this.held.push(this.touch.read());
    this.lookBack = this.enabled && (this.down.has('KeyB') || this.held.some((r) => r.look));
    for (const a of now) if (!before.has(a) && (this.enabled || a === 'menu')) this.onAction(a);
  }
  read(): Controls {
    if (!this.enabled) return { throttle: 0, brake: 0, steer: 0, handbrake: false };
    const on = (k: keyof typeof KEYS) => (KEYS[k].some((c) => this.down.has(c)) ? 1 : 0);
    const c: Controls = { throttle: on('throttle'), brake: on('brake'), steer: on('left') - on('right'), handbrake: on('handbrake') === 1 };
    if (c.steer) this.device = undefined;
    for (const r of this.held) {
      c.throttle = Math.max(c.throttle, r.throttle);
      c.brake = Math.max(c.brake, r.brake);
      if (Number(r.handbrake) > Number(c.handbrake)) c.handbrake = r.handbrake;
      // Whichever is turned furthest steers, so a wheel lying idle does not get in the way.
      if (Math.abs(r.steer) > Math.abs(c.steer)) { c.steer = r.steer; this.device = r.device; }
    }
    c.device = this.device;
    return c;
  }
  dispose() { this.abort.abort(); }
}
