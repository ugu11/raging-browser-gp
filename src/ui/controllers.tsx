import { useEffect, useRef, useState } from 'preact/hooks';
import { connected, nameOf, readAll, STEPS, WheelSetup } from '../game/devices.ts';
import type { App } from './app.ts';

/** Calls `f` every frame while the component is shown. */
function useFrames(f: () => void) {
  const latest = useRef(f);
  latest.current = f;
  useEffect(() => { let id = requestAnimationFrame(function go() { latest.current(); id = requestAnimationFrame(go); }); return () => cancelAnimationFrame(id); }, []);
}

export function Controllers({ app }: { app: App }) {
  const [names, setNames] = useState(''), [phase, setPhase] = useState<'list' | 'ready' | WheelSetup>('list'), [step, setStep] = useState(0), bars = useRef<HTMLDivElement>(null);
  const { wheel, wheelRange } = app.saved;
  const finish = (s: WheelSetup) => { if (s.wheel) { app.setWheel(s.wheel); app.say('Wheel set up. Try it below'); } setPhase('list'); };
  useFrames(() => {
    const pads = connected();
    setNames(pads.map(nameOf).join('\n'));
    if (phase instanceof WheelSetup && phase.update(pads, performance.now())) { if (phase.done) finish(phase); else setStep(phase.step); }
    const el = bars.current;
    if (!el) return;
    const all = readAll(pads, wheel, wheelRange), most = (k: 'throttle' | 'brake' | 'handbrake') => Math.max(0, ...all.map((r) => Number(r[k])));
    const steer = all.reduce((s, r) => (Math.abs(r.steer) > Math.abs(s) ? r.steer : s), 0);
    const [a, b, c, d] = el.querySelectorAll('meter');
    a!.value = -steer; b!.value = most('throttle'); c!.value = most('brake'); d!.value = most('handbrake');
  });
  if (phase === 'ready') return <>
    <p>Press a button on the wheel, turn it a little and press each pedal once. The browser only sees a controller after that.</p>
    <p>Then take your feet off the pedals and choose Next.</p>
    <Found names={names} />
    <div class="row"><button class="primary" disabled={!names} onClick={() => { const s = new WheelSetup(connected()); setPhase(s); setStep(0); }}>Next</button><button onClick={() => setPhase('list')}>Cancel</button></div>
  </>;
  if (phase instanceof WheelSetup) {
    const s = STEPS[step]!;
    return <>
      <p class="hint">Step {step + 1} of {STEPS.length}</p>
      <p class="ask" role="status">{s.ask}</p>
      <div class="row">
        {s.optional && <><button onClick={() => { phase.skip(); if (phase.done) finish(phase); else setStep(phase.step); }}>Skip</button><button onClick={() => finish(phase)}>Skip the rest</button></>}
        <button onClick={() => setPhase('ready')}>Start again</button>
      </div>
    </>;
  }
  return <>
    <Found names={names} />
    {names && <div class="meters" ref={bars}><span>Steering</span><meter min={-1} max={1} aria-label="Steering" /><span>Throttle</span><meter aria-label="Throttle" /><span>Brake</span><meter aria-label="Brake" /><span>Handbrake</span><meter aria-label="Handbrake" /></div>}
    <h3>Racing wheel and pedals</h3>
    <p class="hint">Moza, Fanatec, Logitech, Thrustmaster and others, including pedals with their own USB cable. Set yours up once and this browser remembers it. Browsers cannot send force feedback to a wheel, so set a centring spring in the wheel's own software.</p>
    {wheel && <label class="field"><span>Wheel travel for full steering <b>{Math.round(wheelRange * 100)}%</b></span>
      <input type="range" min={0.1} max={1} step={0.05} value={wheelRange} onInput={(e) => app.setWheelRange(Number(e.currentTarget.value))} /></label>}
    <div class="row"><button class={wheel ? '' : 'primary'} onClick={() => setPhase('ready')}>{wheel ? 'Set up again' : 'Set up a wheel'}</button>{wheel && <button class="link" onClick={() => app.setWheel(null)}>Forget this wheel</button>}</div>
    <h3>Xbox, PlayStation and similar</h3>
    <p class="hint">These work as soon as you press a button. Left stick steers, right trigger is the throttle, left trigger the brake, both by how far you press. A or Cross: handbrake. B or Circle: look back. X or Square: reset. Y or Triangle: camera. View or Create: racing line. Menu or Options: menu.</p>
  </>;
}
const Found = ({ names }: { names: string }) => (names ? <ul class="found">{names.split('\n').map((n, i) => <li key={i}>{n}</li>)}</ul> : <p class="hint">No controller found yet. Connect one and press any button on it.</p>);
