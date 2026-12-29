import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { MAX_PLAYERS, MAX_QUALIFYING, outlookOf, RALLY_GAP, type Mode, type Outlook, type Result, type Time, type Weather } from '../../shared/protocol.ts';
import { isBuiltin } from '../builtin.ts';
import { GHOST_NAMES, GHOSTS, type GhostKind } from '../game/ghost.ts';
import { clock } from '../game/hud.ts';
import type { Quality } from '../game/stage.ts';
import type { TouchMode } from '../game/touch.ts';
import { recordsPage } from '../net/account.ts';
import { Account, Leaderboard } from './account.tsx';
import type { App } from './app.ts';
import { Controllers } from './controllers.tsx';
import { DriftGuide, RunTimes } from './drift.tsx';
import { CarSetup, setupName } from './setup.tsx';
import { Outline } from './outline.tsx';

type P = { app: App };

export function Root({ app }: P) {
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    let depth = 0;
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const on: [string, (e: DragEvent) => void][] = [
      ['dragenter', (e) => { if (files(e)) { depth++; setDragging(true); } }],
      ['dragleave', () => { if (--depth <= 0) { depth = 0; setDragging(false); } }],
      ['dragover', (e) => { if (files(e)) e.preventDefault(); }],
      ['drop', (e) => { if (!files(e)) return; e.preventDefault(); depth = 0; setDragging(false); if (!app.session) void app.importDrop(e.dataTransfer!); }],
    ];
    for (const [t, f] of on) addEventListener(t, f as EventListener);
    return () => { for (const [t, f] of on) removeEventListener(t, f as EventListener); };
  }, []);
  return <>
    {app.session ? <HudMount app={app} /> : <main class="menu">
      <section class="panel">
        <h1>Raging <br />Browser GP</h1>
        {app.lobby ? <Lobby app={app} /> : <Home app={app} />}
        <footer><div class="row"><button class="link" onClick={() => app.open('settings')}>Settings</button>{app.accounts && <a class="link" href={recordsPage()} target="_blank">Track records</a>}</div><Keys /></footer>
      </section>
      <CarBar app={app} />
    </main>}
    {app.dialog === 'cars' && <Garage app={app} kind="car" />}
    {app.dialog === 'tracks' && <Garage app={app} kind="track" />}
    {app.dialog === 'settings' && <Modal app={app} title="Settings"><Settings app={app} /></Modal>}
    {app.dialog === 'controllers' && <Modal app={app} title="Controllers"><Controllers app={app} /></Modal>}
    {app.dialog === 'setup' && <Modal app={app} title="Setup" note={app.saved.car.name}><CarSetup app={app} /></Modal>}
    {app.dialog === 'account' && <Modal app={app} title="Your account"><Account app={app} /></Modal>}
    {app.dialog === 'board' && <Modal app={app} title="Best laps" note={app.boardTrack.name}><Leaderboard app={app} track={app.boardTrack} /></Modal>}
    {app.dialog === 'menu' && <Modal app={app} title="Paused" note={app.lobby ? 'The race carries on while this is open.' : undefined}>
      <Settings app={app} />
      <div class="row">
        <button class="primary" onClick={() => app.open(null)}>Keep driving</button>
        {!app.lobby && <button onClick={() => void app.practice()}>Restart</button>}
        <button onClick={() => app.leaveSession()}>{app.lobby ? 'Leave race and lobby' : 'Back to menu'}</button>
      </div>
    </Modal>}
    {app.busy && !app.dialog && <div class="busy" role="status"><p>{app.busy.text}</p><progress value={app.busy.f || undefined} max={1} /></div>}
    {app.reconnecting && <p class="banner">Connection lost. Reconnecting…</p>}
    {dragging && !app.session && <div class="drop"><p>Drop cars or tracks to add them</p></div>}
    {app.toast && !app.dialog && <p class="toast" role="status">{app.toast}</p>}
  </>;
}

const Keys = () => <p class="keys"><kbd>↑↓←→</kbd> or <kbd>WASD</kbd> drive, <kbd>Space</kbd> handbrake, <kbd>R</kbd> reset, <kbd>C</kbd> camera, <kbd>B</kbd> look back, <kbd>L</kbd> racing line, <kbd>G</kbd> ghost. Gamepads and wheels work too.</p>;

function HudMount({ app }: P) {
  const ref = useRef<HTMLDivElement>(null), hud = app.session!.hud;
  useEffect(() => { ref.current!.replaceChildren(hud.el); }, [hud]);
  return <div ref={ref} />;
}

function Home({ app }: P) {
  const [code, setCode] = useState(app.inviteCode), [password, setPassword] = useState(''), [mode, setMode] = useState<'join' | 'create'>(app.inviteCode ? 'join' : 'create');
  return <>
    {app.driver ? <div class="driver"><div><span>Driver</span><b>{app.driver}</b></div><button onClick={() => app.open('account')}>Account</button></div>
      : <><label class="field">Driver name<input value={app.saved.name} maxLength={20} placeholder="Driver" autocomplete="nickname" onInput={(e) => app.setName(e.currentTarget.value)} /></label>
        {app.accounts && <p class="hint"><button class="link" onClick={() => app.open('account')}>Sign in or create an account</button> to put your laps on the leaderboards.</p>}</>}
    <RaceType app={app} />
    <div class="tabs" role="tablist">
      <button role="tab" aria-selected={mode === 'create'} onClick={() => setMode('create')}>New lobby</button>
      <button role="tab" aria-selected={mode === 'join'} onClick={() => setMode('join')}>Join a friend</button>
    </div>
    <form onSubmit={(e) => { e.preventDefault(); mode === 'create' ? app.createLobby(password) : app.joinLobby(code, password); }}>
      {mode === 'join' && <label class="field">Lobby code<input class="code" value={code} maxLength={6} required minLength={6} autocomplete="off" spellcheck={false}
        onInput={(e) => setCode(e.currentTarget.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} /></label>}
      {(mode === 'create' || app.needsPassword) && <label class="field">Password{mode === 'create' && ' (optional)'}<input value={password} maxLength={64} autocomplete="off" onInput={(e) => setPassword(e.currentTarget.value)} /></label>}
      <button class="primary wide" disabled={app.connecting}>{app.connecting ? 'Connecting…' : mode === 'create' ? 'Create private lobby' : 'Join lobby'}</button>
    </form>
    <div class="solo">
      <h2>Practice alone</h2>
      <TrackRow app={app} choice={app.saved.track} onPick={() => app.open('tracks')} />
      <Times app={app} track={app.saved.track} />
      <Outside outlook={app.saved} host set={(o) => app.setOutlook(o)} />
      <button class="wide" onClick={() => void app.practice(app.mode === 'drift')}>Drive</button>
      {app.mode === 'drift' && <DriftGuide />}
    </div>
  </>;
}

const Times = ({ app, track }: P & { track: App['saved']['track'] }) => (app.accounts ? <button class="link times-link" onClick={() => app.showBoard(track)}>Best laps on this track</button> : null);

function TrackRow({ app, choice, onPick }: P & { choice: App['saved']['track']; onPick?: () => void }) {
  const known = app.tracks.find((t) => t.key === choice.key);
  return <div class="trackrow">
    <Outline key={choice.key + choice.layout} id={choice.key} layout={choice.layout} known={known?.outlines?.[choice.layout]} />
    <div><b>{choice.name}</b><span>{known?.manifest.layouts?.find((l) => l.id === choice.layout)?.length}</span></div>
    {onPick && <button onClick={onPick}>Change</button>}
  </div>;
}

const RACES: [Mode, string, string][] = [
  ['laps', 'Laps', 'Everyone starts together. The first to finish the laps wins.'],
  ['endurance', 'Endurance', 'Whoever goes furthest before time runs out wins. When it does, everyone finishes the lap they are on. Needs a circuit.'],
  ['rally', 'Rally stage', `One run from start to finish against the clock. Drivers set off ${RALLY_GAP} seconds apart and cannot touch each other. On a circuit the stage is one lap.`],
  ['drift', 'Drift', 'Points for sliding, not for speed. Your best run counts and the highest score wins. Everyone drives at once and cannot touch each other. A run is one lap, or the whole stage on an open road.'],
];
const RaceType = ({ app }: P) => <div class="pair" role="group" aria-label="Race type">{RACES.map(([m, name]) => <button type="button" key={m} aria-pressed={m === app.mode} onClick={() => app.setMode(m)}>{name}</button>)}</div>;
const TIMES = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440];
const duration = (m: number) => [m >= 60 && `${Math.floor(m / 60)} h`, m % 60 && `${m % 60} min`].filter(Boolean).join(' ');

function Stepper({ host, value, less, more, names, set }: { host: boolean; value: string; less?: number; more?: number; names: [string, string]; set: (v: number) => void }) {
  if (!host) return <b>{value}</b>;
  return <div class="stepper"><button aria-label={names[0]} disabled={less === undefined} onClick={() => set(less!)}>−</button><b>{value}</b><button aria-label={names[1]} disabled={more === undefined} onClick={() => set(more!)}>+</button></div>;
}

const DAYTIMES: [Time, string][] = [['day', 'Day'], ['sunset', 'Sunset']], SKIES: [Weather, string][] = [['clear', 'Clear'], ['overcast', 'Overcast'], ['rain', 'Rain']];
/** Time of day and weather. Only the host can change them in a lobby. */
function Outside({ outlook, host, set }: { outlook: Outlook; host: boolean; set: (o: Partial<Outlook>) => void }) {
  const { time, weather } = outlookOf(outlook);
  if (!host) return <div class="options"><span>Time of day</span><b>{DAYTIMES.find(([t]) => t === time)![1]}</b><span>Weather</span><b>{SKIES.find(([w]) => w === weather)![1]}</b></div>;
  return <>
    <div class="outside"><span>Time of day</span><div class="row" role="group" aria-label="Time of day">{DAYTIMES.map(([t, name]) => <button type="button" key={t} aria-pressed={t === time} onClick={() => set({ time: t })}>{name}</button>)}</div>
      <span>Weather</span><div class="row" role="group" aria-label="Weather">{SKIES.map(([w, name]) => <button type="button" key={w} aria-pressed={w === weather} onClick={() => set({ weather: w })}>{name}</button>)}</div></div>
    <p class="hint">This only changes how things look. Grip and lap times stay the same, also in the rain.</p>
  </>;
}

function Lobby({ app }: P) {
  const l = app.lobby!, me = app.self, host = app.isHost, sync = app.sync!, limits = l.settings.limits !== false;
  const { laps, minutes, qualifying = 0 } = l.settings, race = RACES.find(([m]) => m === l.settings.mode) ?? RACES[0]!, [mode] = race;
  const [copied, setCopied] = useState(false);
  const link = `${location.origin}/#${l.code}`;
  const waiting = l.players.filter((p) => p.id !== l.hostId && !p.ready && p.connected).length;
  const copy = async () => {
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { app.say(`Share this link: ${link}`); } // clipboard needs https
  };
  if (l.phase === 'results') return <Results app={app} />;
  if (l.phase === 'grid') return <Grid app={app} />;
  return <>
    <div class="invite"><div><span>Lobby code</span><b>{l.code}</b></div><button onClick={copy}>{copied ? 'Link copied' : 'Copy invite link'}</button></div>
    <h2>Drivers <span>{l.players.length} of {MAX_PLAYERS}</span></h2>
    <ul class="drivers">{l.players.map((p) => <li key={p.id} class={p.id === me?.id ? 'me' : ''}>
      <div><b>{p.name}</b><span>{[p.car.name, setupName(p.car.setup)].filter(Boolean).join(', ')}</span></div>
      <em class={p.ready ? 'ok' : ''}>{!p.connected ? 'Offline' : p.loading < 1 ? `Getting mods ${Math.round(p.loading * 100)}%` : p.id === l.hostId ? 'Host' : p.ready ? 'Ready' : 'Not ready'}</em>
      {host && p.id !== me?.id && <button class="link" aria-label={`Remove ${p.name}`} onClick={() => app.net!.send({ t: 'kick', id: p.id })}>Remove</button>}
    </li>)}</ul>
    <h2>Race</h2>
    <TrackRow app={app} choice={l.settings.track} onPick={host ? () => app.open('tracks') : undefined} />
    <Times app={app} track={l.settings.track} />
    {host ? <RaceType app={app} /> : <b>{race[1]}</b>}
    <p class="hint">{race[2]}</p>
    {mode === 'drift' && <DriftGuide />}
    <div class="options">
      {mode === 'drift' && <><span>Runs</span><Stepper host={host} value={String(laps)} names={['Fewer runs', 'More runs']} less={laps > 1 ? laps - 1 : undefined} more={laps < 99 ? laps + 1 : undefined} set={(laps) => app.setLobby({ laps })} /></>}
      {mode === 'laps' && <><span>Laps</span><Stepper host={host} value={String(laps)} names={['Fewer laps', 'More laps']} less={laps > 1 ? laps - 1 : undefined} more={laps < 99 ? laps + 1 : undefined} set={(laps) => app.setLobby({ laps })} /></>}
      {mode === 'endurance' && <><span>Length</span><Stepper host={host} value={duration(minutes)} names={['Shorter race', 'Longer race']} less={TIMES.findLast((t) => t < minutes)} more={TIMES.find((t) => t > minutes)} set={(minutes) => app.setLobby({ minutes })} /></>}
      {mode !== 'rally' && mode !== 'drift' && <><span>Qualifying</span><Stepper host={host} value={qualifying ? `${qualifying} ${qualifying === 1 ? 'lap' : 'laps'}` : 'Off'} names={['Fewer qualifying laps', 'More qualifying laps']} less={qualifying > 0 ? qualifying - 1 : undefined} more={qualifying < MAX_QUALIFYING ? qualifying + 1 : undefined} set={(qualifying) => app.setLobby({ qualifying })} /></>}
      {mode !== 'rally' && mode !== 'drift' && <><span>Car contact</span>
      {host ? <button class="switch" role="switch" aria-checked={l.settings.collisions} onClick={() => app.setLobby({ collisions: !l.settings.collisions })}>{l.settings.collisions ? 'On' : 'Off'}</button> : <b>{l.settings.collisions ? 'On' : 'Off'}</b>}</>}
      {mode !== 'drift' && <><span>Track limits</span>
      {host ? <button class="switch" role="switch" aria-label="Track limits" aria-checked={limits} onClick={() => app.setLobby({ limits: !limits })}>{limits ? 'On' : 'Off'}</button> : <b>{limits ? 'On' : 'Off'}</b>}</>}
    </div>
    <Outside outlook={l.settings} host={host} set={(o) => app.setOutlook(o)} />
    {sync.uploading && <p class="hint">Sending your mod to the lobby</p>}
    {l.phase === 'race' ? <p class="hint">A race is under way. You can join the next one.</p> : host
      ? <button class="primary wide" disabled={waiting > 0 || !sync.ready} onClick={() => app.net!.send({ t: 'start' })}>{waiting ? `Waiting for ${waiting} driver${waiting > 1 ? 's' : ''}` : qualifying && mode !== 'rally' && mode !== 'drift' ? 'Start qualifying' : 'Start race'}</button>
      : <button class={`wide ${me?.ready ? '' : 'primary'}`} disabled={!sync.ready} onClick={() => app.net!.send({ t: 'ready', ready: !me?.ready })}>{!sync.ready ? `Getting mods ${Math.round(sync.progress * 100)}%` : me?.ready ? 'Not ready after all' : 'Ready'}</button>}
    <button class="link" onClick={() => app.leaveLobby()}>Leave lobby</button>
  </>;
}

/** Between qualifying and the race: who starts where. */
function Grid({ app }: P) {
  const l = app.lobby!, pole = l.results[0]?.bestLap, waiting = l.players.some((p) => p.connected && p.loading < 1);
  return <>
    <h2>Starting grid <span>{l.settings.track.name}</span></h2>
    <ol class="results">{l.grid.map((id, i) => {
      const p = l.players.find((x) => x.id === id)!, best = l.results.find((r) => r.id === id)?.bestLap ?? null;
      return <li key={id} class={id === app.net?.id ? 'me' : ''}><i>{i + 1}</i><div><b>{p.name}</b><span>{[p.car.name, setupName(p.car.setup)].filter(Boolean).join(', ')}</span></div>
        <div class="times"><b>{best === null ? 'No time' : clock(best)}</b>{best !== null && pole && best > pole && <span>+{(best - pole).toFixed(3)}</span>}</div></li>;
    })}</ol>
    <p class="hint">Changing your car now puts you at the back.</p>
    {app.isHost ? <><button class="primary wide" disabled={waiting} onClick={() => app.net!.send({ t: 'start' })}>{waiting ? 'Waiting for mods' : 'Start race'}</button>
      <button class="wide" onClick={() => app.net!.send({ t: 'back' })}>Back to lobby</button></> : <p class="hint">Waiting for the host to start the race</p>}
    <button class="link" onClick={() => app.leaveLobby()}>Leave lobby</button>
  </>;
}

function Results({ app }: P) {
  const l = app.lobby!, best = Math.min(...l.results.map((r) => r.bestLap ?? Infinity)), first = l.results[0]?.time, long = l.settings.mode === 'endurance', drift = l.settings.mode === 'drift', most = l.results[0]?.laps ?? 0;
  const laps = (n: number) => `${n} ${n === 1 ? 'lap' : 'laps'}`;
  const outcome = (r: Result, i: number) => (long && i && r.laps < most ? `−${laps(most - r.laps)}` : r.time === null ? 'Not finished' : i && first ? `+${(r.time - first).toFixed(3)}` : long ? laps(r.laps) : clock(r.time));
  return <>
    <h2>Results <span>{l.settings.track.name}</span></h2>
    <ol class="results">{l.results.map((r, i) => <li key={r.id} class={r.id === app.net?.id ? 'me' : ''}>
      <i>{i + 1}</i><div><b>{r.name}</b><span>{r.car}</span></div>
      {drift ? <RunTimes runs={r.runs ?? []} /> : <div class="times"><b>{outcome(r, i)}</b>{r.time !== null && r.penalty > 0 && <span>Includes +{r.penalty} s penalty</span>}<span class={r.bestLap === best ? 'fastest' : ''}>{r.bestLap === null ? 'No valid lap' : `Best ${clock(r.bestLap)}`}</span></div>}
    </li>)}</ol>
    {app.isHost ? <button class="primary wide" onClick={() => app.net!.send({ t: 'back' })}>Back to lobby</button> : <p class="hint">Waiting for the host to open the next race</p>}
    {!drift && <Times app={app} track={l.settings.track} />}
    <button class="link" onClick={() => app.leaveLobby()}>Leave lobby</button>
  </>;
}

function CarBar({ app }: P) {
  const { car } = app.saved, e = app.cars.find((c) => c.key === car.key), s = e?.manifest.specs, skins = e?.manifest.skins ?? [];
  return <section class="carbar" aria-label="Your car">
    <div class="carname"><h2>{car.name}</h2>{s && <p>{Math.round(s.power / 745.7)} hp, {Math.round(s.mass)} kg, {s.drive}, {Math.round(s.topSpeed * 3.6)} km/h</p>}</div>
    {skins.length > 1 && <label class="field">Livery<select value={car.skin} onChange={(ev) => app.chooseCar(e!, ev.currentTarget.value)}>{skins.map((k) => <option key={k} value={k}>{k.replace(/_/g, ' ')}</option>)}</select></label>}
    <button onClick={() => app.open('setup')}>Setup</button>
    <button onClick={() => app.open('cars')}>Change car</button>
  </section>;
}

function Garage({ app, kind }: P & { kind: 'car' | 'track' }) {
  const list = kind === 'car' ? app.cars : app.tracks, files = useRef<HTMLInputElement>(null), folder = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState('');
  useEffect(() => { folder.current!.webkitdirectory = true; }, []);
  const picked = (e: Event & { currentTarget: HTMLInputElement }) => { const f = [...(e.currentTarget.files ?? [])]; e.currentTarget.value = ''; if (f.length) void app.importFiles(f); };
  return <Modal app={app} title={kind === 'car' ? 'Cars' : 'Tracks'} wide>
    <div class="import">
      <div><b>Add Assetto Corsa mods</b><p>Drop a .zip, .7z or .rar here, or the unpacked mod folder. Mods stay in this browser, and only go to a lobby when you race them there.</p></div>
      <button class="primary" onClick={() => files.current!.click()}>Choose files</button><button onClick={() => folder.current!.click()}>Choose folder</button>
      <input ref={files} type="file" hidden multiple accept=".zip,.7z,.rar,.kn5" onChange={picked} /><input ref={folder} type="file" hidden onChange={picked} />
    </div>
    <ul class="mods">{list.map((e) => {
      const layouts = e.manifest.layouts ?? [];
      return <li key={e.key}>
        {kind === 'track' && <Outline id={e.key} layout={layouts[0]?.id ?? ''} known={e.outlines?.[layouts[0]?.id ?? '']} />}
        <div class="modname"><b>{e.manifest.name}</b><span>{[e.manifest.author, e.shared && 'From this server', e.size ? `${Math.max(1, Math.round(e.size / 1048576))} MB` : 'Included'].filter(Boolean).join(', ')}</span></div>
        <div class="row">
          {kind === 'car' ? <button aria-pressed={app.saved.car.key === e.key} onClick={() => { app.chooseCar(e); app.open(null); }}>{app.saved.car.key === e.key ? 'Selected' : 'Select'}</button>
            : layouts.map((l) => { const on = app.saved.track.key === e.key && app.saved.track.layout === l.id; return <button key={l.id} aria-pressed={on} onClick={() => app.chooseTrack(e, l.id)}>{layouts.length > 1 ? l.name : on ? 'Selected' : 'Select'}</button>; })}
          {!isBuiltin(e.key) && !e.shared && <button class="link" onClick={() => (removing === e.key ? void app.removeMod(e) : setRemoving(e.key))}>{removing === e.key ? 'Really remove?' : 'Remove'}</button>}
        </div>
      </li>;
    })}</ul>
  </Modal>;
}

function Settings({ app }: P) {
  return <div class="settings">
    <div class="options"><span>Gamepad or wheel</span><button onClick={() => app.open('controllers')}>Controllers</button></div>
    <label class="field">On-screen controls<select value={app.saved.touch} onChange={(e) => app.setTouch({ touch: e.currentTarget.value as TouchMode })}><option value="auto">Automatic, on touch screens</option><option value="on">Always on</option><option value="off">Off</option></select></label>
    {app.saved.touch !== 'off' && <label class="field">On-screen layout<select value={app.saved.joystick} onChange={(e) => app.setTouch({ joystick: e.currentTarget.value as 'left' | 'right' })}><option value="left">Joystick left, pedals right</option><option value="right">Joystick right, pedals left</option></select></label>}
    <label class="field"><span>Steering sensitivity <b>{Math.round(app.saved.sensitivity * 100)}%</b></span>
      <input type="range" min={0.4} max={1.8} step={0.1} value={app.saved.sensitivity} onInput={(e) => app.setSensitivity(Number(e.currentTarget.value))} /></label>
    <p class="hint">Lower turns the wheel more gently when you press a key or move the stick. Higher reacts faster. A racing wheel is not affected.</p>
    <div class="options"><span>Racing line</span><button class="switch" role="switch" aria-label="Racing line" aria-checked={app.saved.racingLine} onClick={() => app.setRacingLine(!app.saved.racingLine)}>{app.saved.racingLine ? 'On' : 'Off'}</button></div>
    <p class="hint">Shows the way round on the road, red where you should brake. Press L while driving to switch it.</p>
    <label class="field">Ghost<select value={app.saved.ghost} onChange={(e) => app.setGhost(e.currentTarget.value as GhostKind)}>{GHOSTS.map((g) => <option value={g}>{GHOST_NAMES[g]}</option>)}</select></label>
    <p class="hint">A see-through car that drives the lap again, in practice and qualifying. Press G while driving for the next one.</p>
    <label class="field">Graphics<select value={app.saved.quality} onChange={(e) => app.setQuality(e.currentTarget.value as Quality)}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
    <div class="options"><span>3D grass</span><button class="switch" role="switch" aria-label="3D grass" aria-checked={app.saved.grass && app.saved.quality !== 'low'} disabled={app.saved.quality === 'low'} onClick={() => app.setGrass(!app.saved.grass)}>{app.saved.grass && app.saved.quality !== 'low' ? 'On' : 'Off'}</button></div>
    <p class="hint">Blades of grass beside the road. {app.saved.quality === 'low' ? 'Needs Medium or High graphics.' : 'Medium shows fewer of them.'}</p>
    <label class="field">Volume<input type="range" min={0} max={1} step={0.05} value={app.saved.volume} onInput={(e) => app.setVolume(Number(e.currentTarget.value))} /></label>
    <p class="hint">Resolution adjusts by itself to keep the frame rate up.</p>
  </div>;
}

function Modal({ app, title, note, wide, children }: P & { title: string; note?: string; wide?: boolean; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current!.showModal(); }, []);
  return <dialog ref={ref} class={wide ? 'wide' : ''} aria-label={title} onCancel={(e) => { e.preventDefault(); app.open(null); }} onClick={(e) => { if (e.target === ref.current) app.open(null); }}>
    <div class="sheet"><header><h2>{title}</h2><button class="link" onClick={() => app.open(null)}>Close</button></header>{note && <p class="hint">{note}</p>}
      {(app.busy || app.toast) && <p class="inline" role="status">{app.busy?.text ?? app.toast}</p>}{children}</div>
  </dialog>;
}
