import '@fontsource/saira-condensed/latin-500.css';
import '@fontsource/saira-condensed/latin-600.css';
import '@fontsource/saira-condensed/latin-700.css';
import './style.css';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CarRecord, Records, TrackRecord } from '../shared/accounts.ts';
import { clock } from './game/hud.ts';
import * as account from './net/account.ts';
import { Leaderboard, Waiting } from './ui/account.tsx';

/** What is asked for lives in the address, so that it can be shared and Back works. */
interface Filter { track: { key: string; layout: string } | null; car: string }
const fromAddress = (): Filter => { const q = new URLSearchParams(location.search), key = q.get('track'); return { track: key ? { key, layout: q.get('layout') ?? '' } : null, car: q.get('car') ?? '' }; };
const idOf = (t: { track: string; layout: string }) => JSON.stringify([t.track, t.layout]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Names come from the mods, and two versions of one mod have the same name but not the same board. */
function labels(tracks: TrackRecord[]) {
  return new Map(tracks.map((t) => {
    const twins = tracks.filter((o) => o !== t && o.name === t.name), told = twins.every((o) => o.layout !== t.layout);
    return [idOf(t), `${t.name || 'Unnamed track'}${!twins.length ? '' : told ? ` (${t.layout || 'main layout'})` : ` (version ${t.track.slice(0, 6)}${t.layout && `, ${t.layout}`})`}`];
  }));
}

function useLoad<T>(load: () => Promise<T>, on: unknown[]) {
  const [data, setData] = useState<T>(), [error, setError] = useState(''), [tries, setTries] = useState(0);
  useEffect(() => { let live = true; setData(undefined); setError(''); load().then((d) => live && setData(() => d), (e: Error) => live && setError(e.message)); return () => { live = false; }; }, [...on, tries]);
  return { data, wait: error ? <p class="problem" role="alert">{error}. <button class="link" onClick={() => setTries(tries + 1)}>Try again</button></p> : data === undefined ? <Waiting /> : null };
}

function Page() {
  const [filter, setFilter] = useState(fromAddress), { data, wait } = useLoad(account.records, []), heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { const back = () => setFilter(fromAddress()); addEventListener('popstate', back); return () => removeEventListener('popstate', back); }, []);
  const go = (f: Filter) => { history.pushState(null, '', account.recordsPage(f.track, f.car)); setFilter(f); };
  const names = labels(data?.tracks ?? []), { track, car } = filter, at = track && data?.tracks.find((t) => t.track === track.key && t.layout === track.layout);
  const trackName = track && (at ? names.get(idOf(at))! : 'Track without times'), carName = data?.cars.find((c) => same(c, car)) ?? car;
  const title = [trackName, carName].filter(Boolean).join(', ');
  useEffect(() => { document.title = `${data && title ? `${title}, records` : 'Records'}, Raging Browser GP`; }, [title, !data]);
  /** The link that was pressed is gone afterwards, so the keyboard goes on from the heading. */
  const open = (e: MouseEvent, f: Filter) => { if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(f); document.body.scrollTo(0, 0); heading.current?.focus(); };

  return <main class="desk records">
    <header><h1>Records</h1><a href="/">Open the game</a></header>
    {wait ?? (data ? <>
      <div class="filters">
        <label class="field">Track<select onChange={(e) => { const v = e.currentTarget.value, [key, layout] = v ? JSON.parse(v) as [string, string] : ['', '']; go({ track: key ? { key, layout } : null, car }); }}>
          <option value="" selected={!track}>All tracks</option>
          {track && !at && <option value={JSON.stringify([track.key, track.layout])} selected>{trackName}</option>}
          {data.tracks.map((t) => <option key={idOf(t)} value={idOf(t)} selected={t === at}>{names.get(idOf(t))}</option>)}</select></label>
        <CarFilter data={data} at={track ? at : null} car={carName} pick={(c) => go({ track, car: c })} />
        {(track || car) && <button class="link" onClick={() => { go({ track: null, car: '' }); heading.current?.focus(); }}>Show all</button>}
      </div>
      <section>
        <h2 ref={heading} tabIndex={-1}>{title || 'All tracks'}</h2>
        {track ? <Leaderboard track={track} car={car || undefined} />
          : car ? <OfCar car={car} names={names} open={open} />
          : data.tracks.length ? <List rows={data.tracks} names={names} open={open} car="" /> : <p class="hint">Nobody has set a time yet.</p>}
        {!track && data.more && <p class="hint">Only the first {data.tracks.length} tracks by name are listed.</p>}
      </section>
      {!account.me && <p class="hint">Sign in to the game and your best valid lap on each track is listed here.</p>}
    </> : <p>This server keeps no lap times.</p>)}
  </main>;
}

/** With a track chosen, only the cars that were driven there. */
function CarFilter({ data, at, car, pick }: { data: Records; at: TrackRecord | null | undefined; car: string; pick: (car: string) => void }) {
  const cars = at ? at.cars.map((i) => data.cars[i]!) : data.cars;
  return <label class="field">Car<select onChange={(e) => pick(e.currentTarget.value)}>
    <option value="" selected={!car}>All cars</option>
    {car && !cars.includes(car) && <option value={car} selected>{car}</option>}
    {cars.map((c) => <option key={c} value={c} selected={c === car}>{c}</option>)}</select></label>;
}

type Open = (e: MouseEvent, f: Filter) => void;
function OfCar({ car, names, open }: { car: string; names: Map<string, string>; open: Open }) {
  const { data, wait } = useLoad(() => account.carRecords(car), [car]);
  return wait ?? (data!.length ? <List rows={data!} names={names} open={open} car={car} /> : <p class="hint">Nobody has set a time with this car yet.</p>);
}

function List({ rows, names, open, car }: { rows: (CarRecord & { drivers?: number })[]; names: Map<string, string>; open: Open; car: string }) {
  const me = account.me?.name;
  return <ul class="results tracks">{rows.map((r) => {
    const track = { key: r.track, layout: r.layout }, { best } = r;
    return <li key={idOf(r)}>
      <div class="where"><a href={account.recordsPage(track, car)} onClick={(e) => open(e, { track, car })}>{names.get(idOf(r)) ?? (r.name || 'Unnamed track')}</a>{r.drivers && <span>{r.drivers} {r.drivers === 1 ? 'driver' : 'drivers'}</span>}</div>
      <div class={best.name === me ? 'who me' : 'who'}><b>{best.name}</b><span>{best.car}</span></div>
      <div class="times"><b>{clock(best.time / 1000)}</b><span>{new Date(best.at).toLocaleDateString()}</span></div></li>;
  })}</ul>;
}

render(<Page />, document.getElementById('app')!);
