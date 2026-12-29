import { useState } from 'preact/hooks';
import { isTuned, SETUP_LIMITS, type Setup } from '../../shared/setup.ts';
import { handlingOf } from '../ac/class.ts';
import type { CarSpecs } from '../ac/pack.ts';
import { canTune, chassisOf, slideOf } from '../game/slide.ts';
import type { App } from './app.ts';

const PRESETS: [string, Setup][] = [['Original', {}], ['Easy drift', { diff: 0.9, lock: 50 }], ['Aggressive drift', { rear: 0.92, diff: 1, camber: -5, toe: -0.1, lock: 58, power: 1.3 }]];
const percent = (v: number) => `${Math.round(v * 100)}%`, degrees = (v: number) => `${Number(v.toFixed(2))}°`;
const FIGURES: [keyof Setup, string, step: number, show: (v: number) => string, hint: string][] = [
  ['rear', 'Rear tyre grip', 0.01, percent, 'Less lets the tail out sooner.'],
  ['diff', 'Differential lock', 0.05, percent, 'More keeps both rear wheels spinning, which holds a slide.'],
  ['lock', 'Steering angle', 1, degrees, 'More lets you hold a wider slide.'],
  ['power', 'Engine power', 0.05, percent, 'More keeps up your speed sideways.'],
  ['camber', 'Front camber', 0.5, degrees, 'Further below zero gives the front more bite in a slide.'],
  ['toe', 'Rear toe', 0.05, degrees, 'Above zero is steadier, below zero is looser.'],
];
const same = (a: Setup, b: Setup) => FIGURES.every(([k]) => a[k] === b[k]);
const holds = (car: CarSpecs, setup: Setup) => slideOf(car, handlingOf(car, 2.6).grip, chassisOf(car, setup));

/** Which physics a car drives with and, for the new one, how it is set up. */
export function CarSetup({ app }: { app: App }) {
  const car = app.specs, { on, setup } = app.setup, [more, setMore] = useState(false);
  if (!car) return <p class="hint">Loading the car</p>;
  const tunable = canTune(car), now = chassisOf(car, setup), slide = holds(car, setup);
  return <div class="settings">
    <div class="options"><span>New sliding physics</span><button class="switch" role="switch" aria-label="New sliding physics" aria-checked={on} onClick={() => app.setSetup({ on: !on })}>{on ? 'On' : 'Off'}</button></div>
    <p class="hint">On trial, for this car only. Whether it holds a slide on the throttle follows from its power, tyres, differential and steering. Off drives as before. Laps with it on do not go on the leaderboards.</p>
    {on && <label class="field"><span>Holds a slide <b>{slide < 0.1 ? 'Hardly' : slide < 0.6 ? 'With effort' : 'Well'}</b></span><progress value={slide} max={1} /></label>}
    {on && !tunable && <p class="hint">Racing cars cannot be set up, which keeps races fair.</p>}
    {on && tunable && <>
      <div class="row" role="group" aria-label="Setup">{PRESETS.map(([name, p]) => <button key={name} aria-pressed={same(p, setup)} onClick={() => app.setSetup({ setup: p })}>{name}</button>)}</div>
      <button class="link" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Hide details' : 'Adjust it yourself'}</button>
      {more && FIGURES.map(([k, name, step, show, hint]) => <label class="field" key={k}><span>{name} <b>{show(now[k])}</b></span>
        <input type="range" min={SETUP_LIMITS[k][0]} max={SETUP_LIMITS[k][1]} step={step} value={now[k]} onInput={(e) => app.setSetup({ setup: { ...setup, [k]: Number(e.currentTarget.value) } })} /><small>{hint}</small></label>)}
    </>}
  </div>;
}
/** For a list of drivers: what is different about someone's car. */
export const setupName = (s?: Setup) => (!s ? '' : isTuned(s) ? 'Own setup' : 'New physics');
