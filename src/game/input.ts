import type { Controls } from './physics.ts';

const KEYS = {
  throttle: ['ArrowUp', 'KeyW'], brake: ['ArrowDown', 'KeyS'], left: ['ArrowLeft', 'KeyA'], right: ['ArrowRight', 'KeyD'], handbrake: ['Space'],
};
type Action = 'reset' | 'camera' | 'line' | 'menu';
const ACTIONS: Record<string, Action> = { KeyR: 'reset', KeyC: 'camera', KeyL: 'line', Escape: 'menu' };
const DRIVING = new Set([...Object.values(KEYS).flat(), 'KeyB', ...Object.keys(ACTIONS)]);

/** Keyboard first (by key position, so WASD works on any layout), with a gamepad if one is in use. */
export class Input {
  enabled = false;
  lookBack = false;
  private down = new Set<string>();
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
      const a = ACTIONS[e.code];
      if (a && !e.repeat) this.onAction(a);
    }, { signal });
    addEventListener('keyup', (e) => this.down.delete(e.code), { signal });
    addEventListener('blur', () => this.down.clear(), { signal });
  }
  read(): Controls {
    if (!this.enabled) return { throttle: 0, brake: 0, steer: 0, handbrake: false };
    const on = (k: keyof typeof KEYS) => (KEYS[k].some((c) => this.down.has(c)) ? 1 : 0);
    this.lookBack = this.down.has('KeyB');
    const c = { throttle: on('throttle'), brake: on('brake'), steer: on('left') - on('right'), handbrake: on('handbrake') === 1 };
    const pad = navigator.getGamepads?.().find((p) => p?.connected && p.mapping === 'standard');
    if (pad) {
      const x = pad.axes[0] ?? 0;
      c.throttle = Math.max(c.throttle, pad.buttons[7]?.value ?? 0);
      c.brake = Math.max(c.brake, pad.buttons[6]?.value ?? 0);
      if (!c.steer && Math.abs(x) > 0.1) c.steer = -Math.sign(x) * ((Math.abs(x) - 0.1) / 0.9) ** 1.5;
      c.handbrake ||= !!pad.buttons[0]?.pressed;
    }
    return c;
  }
  dispose() { this.abort.abort(); }
}
