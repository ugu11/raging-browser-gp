import type { LapTrace } from './lap-trace.ts';

/** How long the difference of a finished lap stays, in seconds. */
const HOLD = 3;

/** Seconds won or lost on the driver's best lap by this point of the lap, minus when faster. */
export class Delta {
  private value: number | null = null;
  private hold = 0;
  /** Call before a faster lap takes the place of `best`. */
  finish(lap: number, best: LapTrace | null) {
    this.value = best && lap - best.time;
    this.hold = HOLD;
  }
  /** `time` into the lap is null while none is being timed. The clock runs on for a car that stands still or goes back. */
  update(best: LapTrace | null, time: number | null, part: number, dt: number): number | null {
    if ((this.hold -= dt) > 0 && this.value !== null) return this.value;
    const then = best && time !== null ? best.timeAt(part) : null;
    return then === null ? null : time! - then;
  }
}
