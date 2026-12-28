import type { Action, Reading } from './devices.ts';

export type TouchMode = 'auto' | 'on' | 'off';
type Pedal = 'throttle' | 'brake' | 'handbrake';
/** Play in the middle of the joystick, as a share of its travel. */
const PLAY = 0.06;

/** Joystick and pedals on the screen, for phones and tablets. Lives inside the HUD. */
export class TouchControls {
  readonly el = document.createElement('div');
  private hud: HTMLElement;
  private mode: TouchMode = 'auto';
  /** In auto mode: the last thing used was the screen, not a key or controller. */
  private touched = matchMedia('(pointer: coarse)').matches;
  private shown = false;
  private thumb: number | null = null;
  private x = 0;
  /** Which pedal each finger is on. */
  private fingers = new Map<number, Pedal>();
  private abort = new AbortController();

  constructor(hud: HTMLElement, onAction: (a: Action) => void) {
    this.hud = hud;
    const { el } = this, { signal } = this.abort;
    el.className = 'touch';
    el.innerHTML = `
      <div class="taps"><button data-tap="reset" tabindex="-1">Reset</button><button data-tap="camera" tabindex="-1">Camera</button><button data-tap="menu" tabindex="-1">Menu</button></div>
      <div class="stick" aria-label="Steering"><i></i></div>
      <div class="pedals"><button data-pedal="handbrake" tabindex="-1">Handbrake</button><button data-pedal="brake" tabindex="-1">Brake</button><button data-pedal="throttle" tabindex="-1">Throttle</button></div>`;
    const stick = el.querySelector<HTMLElement>('.stick')!, pedals = el.querySelector<HTMLElement>('.pedals')!;
    const on = (target: HTMLElement, types: string[], f: (e: PointerEvent) => void) => { for (const t of types) target.addEventListener(t, f as EventListener, { signal }); };
    const steer = (e: PointerEvent) => {
      const r = stick.getBoundingClientRect(), reach = r.width * 0.36;
      this.x = Math.min(1, Math.max(-1, (e.clientX - r.left - r.width / 2) / reach));
      this.draw();
    };
    on(stick, ['pointerdown'], (e) => { e.preventDefault(); if (this.thumb !== null) return; this.thumb = e.pointerId; stick.setPointerCapture(e.pointerId); steer(e); });
    on(stick, ['pointermove'], (e) => { if (e.pointerId === this.thumb) steer(e); });
    on(stick, ['pointerup', 'pointercancel', 'lostpointercapture'], (e) => { if (e.pointerId === this.thumb) { this.thumb = null; this.x = 0; this.draw(); } });

    // A thumb may roll from one pedal to the other without being lifted, and one that slips off keeps pressing.
    const under = (e: PointerEvent) => (document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-pedal]')?.dataset.pedal as Pedal | undefined);
    on(pedals, ['pointerdown'], (e) => { e.preventDefault(); const p = under(e); if (!p) return; this.fingers.set(e.pointerId, p); pedals.setPointerCapture(e.pointerId); this.draw(); });
    on(pedals, ['pointermove'], (e) => { const p = this.fingers.has(e.pointerId) && under(e); if (p) { this.fingers.set(e.pointerId, p); this.draw(); } });
    on(pedals, ['pointerup', 'pointercancel', 'lostpointercapture'], (e) => { if (this.fingers.delete(e.pointerId)) this.draw(); });
    on(el, ['pointerdown'], (e) => { const a = (e.target as HTMLElement).dataset.tap as Action | undefined; if (a) { e.preventDefault(); onAction(a); } });
    on(el, ['contextmenu'], (e) => e.preventDefault()); // a long press is just a long press
    addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') this.using(true); }, { signal, capture: true });
    addEventListener('blur', () => this.release(), { signal });
    hud.append(el);
    this.refresh();
  }
  configure(mode: TouchMode, joystick: 'left' | 'right') {
    this.mode = mode;
    this.hud.classList.toggle('swapped', joystick === 'right');
    this.refresh();
  }
  /** Tells whether the driver is on the screen or on something else. */
  using(screen: boolean) { if (this.touched !== screen) { this.touched = screen; this.refresh(); } }
  get visible() { return this.shown; }
  private refresh() {
    const on = this.mode === 'on' || (this.mode === 'auto' && this.touched);
    if (!on) this.release();
    this.shown = on;
    this.el.hidden = !on;
    this.hud.classList.toggle('touching', on);
  }
  release() { this.thumb = null; this.x = 0; this.fingers.clear(); this.draw(); }
  private pressed(p: Pedal) { return [...this.fingers.values()].includes(p); }
  private draw() {
    this.el.querySelector<HTMLElement>('.stick i')!.style.translate = `${this.x * 100}% 0`;
    for (const b of this.el.querySelectorAll<HTMLElement>('[data-pedal]')) b.classList.toggle('down', this.pressed(b.dataset.pedal as Pedal));
  }
  read(): Reading {
    const { x } = this;
    return {
      // Finer around the middle, like the stick of a gamepad.
      steer: -Math.sign(x) * (Math.max(0, Math.abs(x) - PLAY) / (1 - PLAY)) ** 1.4 || 0,
      throttle: this.pressed('throttle') ? 1 : 0, brake: this.pressed('brake') ? 1 : 0, handbrake: this.pressed('handbrake'), look: false, pressed: new Set(), device: 'stick',
    };
  }
  dispose() { this.abort.abort(); this.el.remove(); }
}
