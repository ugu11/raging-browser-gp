import { pointsText } from '../game/hud.ts';

/** How it is judged and how it is done, for whoever wants to know. */
export const DriftGuide = () => <details class="guide"><summary>How to drift</summary>
  <p><b>Start a slide.</b> Arrive at 80 to 110 km/h, steer into the corner and hold <kbd>Space</kbd>, the handbrake, for about half a second.</p>
  <p><b>Hold it.</b> Let go of the handbrake, stay on the throttle and keep steering into the corner. The car catches itself. Tap the handbrake again when it starts to straighten.</p>
  <p><b>Score.</b> More angle, up to 40°, and more speed earn more. On the purple stripes outside a corner points count double while the rear wheels are on them.</p>
  <p><b>Link.</b> Slide the other way within a second or so and the multiplier goes up, to ×5 at most.</p>
  <p><b>Bank.</b> Points are safe once the car has been straight for a moment. Spin, stop, hit something, leave the road or reset before that and they are lost.</p>
  <p><b>Car.</b> A sports or road car with rear-wheel drive slides longest. Front-wheel drive only slides while the handbrake helps.</p>
</details>;

/** A driver's line in the results: the best run, then all of them. */
export function RunTimes({ runs }: { runs: number[] }) {
  return <div class="times"><b>{runs.length ? pointsText(Math.max(...runs)) : 'No run'}</b>{runs.length > 1 && <span class="runs">{runs.map(pointsText).join(' / ')}</span>}</div>;
}
