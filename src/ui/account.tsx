import { useEffect, useState } from 'preact/hooks';
import { BOARD_ROWS, NAME_MAX, NAME_MIN, PASSWORD_MAX, PASSWORD_MIN, type Board } from '../../shared/accounts.ts';
import type { TrackChoice } from '../../shared/protocol.ts';
import { clock } from '../game/hud.ts';
import * as account from '../net/account.ts';
import type { App } from './app.ts';

/** Runs what a form asks for and keeps its button and message up to date. */
function useAction() {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  return { error, busy, clear: () => setError(''), run: async (e: Event, what: () => Promise<void>) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try { await what(); } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
  } };
}
const Secret = ({ label, value, set, fresh }: { label: string; value: string; set: (v: string) => void; fresh?: boolean }) => <label class="field">{label}
  <input type="password" value={value} required minLength={fresh ? PASSWORD_MIN : undefined} maxLength={PASSWORD_MAX} autocomplete={fresh ? 'new-password' : 'current-password'} onInput={(e) => set(e.currentTarget.value)} /></label>;

export function Account({ app }: { app: App }) { return account.me ? <Mine app={app} /> : <Enter app={app} />; }

function Enter({ app }: { app: App }) {
  const [fresh, setFresh] = useState(false), [name, setName] = useState(app.saved.name), [password, setPassword] = useState(''), { error, busy, clear, run } = useAction();
  const tab = (to: boolean, text: string) => <button role="tab" aria-selected={fresh === to} onClick={() => { setFresh(to); clear(); }}>{text}</button>;
  return <>
    <div class="tabs" role="tablist">{tab(false, 'Sign in')}{tab(true, 'Create account')}</div>
    <form onSubmit={(e) => void run(e, async () => { await (fresh ? account.create : account.signIn)(name, password); app.signedIn(); })}>
      <label class="field">Name<input value={name} required minLength={NAME_MIN} maxLength={NAME_MAX} autocomplete="username" spellcheck={false} onInput={(e) => setName(e.currentTarget.value)} /></label>
      <Secret label="Password" value={password} set={setPassword} fresh={fresh} />
      {fresh && <p class="hint">Everyone sees this name on the leaderboards. No e-mail address is needed, so nobody can send you a new password: keep it somewhere safe.</p>}
      {error && <p class="problem" role="alert">{error}</p>}
      <button class="primary wide" disabled={busy}>{busy ? 'One moment…' : fresh ? 'Create account' : 'Sign in'}</button>
    </form>
  </>;
}

function Mine({ app }: { app: App }) {
  const [form, setForm] = useState<'password' | 'delete' | ''>(''), [old, setOld] = useState(''), [next, setNext] = useState(''), { error, busy, clear, run } = useAction();
  const show = (f: typeof form) => { setForm(form === f ? '' : f); setOld(''); setNext(''); clear(); };
  return <>
    <p>Signed in as <b>{account.me!.name}</b>. Your best valid lap on each track goes on its leaderboard.</p>
    <div class="row">
      <button onClick={() => void app.signOut()}>Sign out</button>
      <button aria-expanded={form === 'password'} onClick={() => show('password')}>Change password</button>
      <button class="link" aria-expanded={form === 'delete'} onClick={() => show('delete')}>Delete account</button>
    </div>
    {form === 'password' && <form onSubmit={(e) => void run(e, async () => { await account.changePassword(old, next); show('password'); app.say('Password changed. Other devices are signed out'); })}>
      <Secret label="Current password" value={old} set={setOld} /><Secret label="New password" value={next} set={setNext} fresh />
      {error && <p class="problem" role="alert">{error}</p>}
      <button class="primary" disabled={busy}>Save new password</button>
    </form>}
    {form === 'delete' && <form onSubmit={(e) => void run(e, async () => { await account.close(old); app.open(null); app.say('Account deleted'); })}>
      <p class="hint">This removes your account and all your times from the leaderboards. It cannot be undone.</p>
      <Secret label="Password" value={old} set={setOld} />
      {error && <p class="problem" role="alert">{error}</p>}
      <button disabled={busy}>Delete for good</button>
    </form>}
  </>;
}

/** Free hosts sleep, and the first request wakes them. */
export function Waiting() {
  const [long, setLong] = useState(false);
  useEffect(() => { const t = setTimeout(() => setLong(true), 4000); return () => clearTimeout(t); }, []);
  return <p class="hint" role="status">{long ? 'The server is waking up. This can take a minute…' : 'Loading times…'}</p>;
}

/** Without `app` it is on the page of its own, which has no way to sign in. */
export function Leaderboard({ app, track, car }: { app?: App; track: Pick<TrackChoice, 'key' | 'layout'>; car?: string }) {
  const [board, setBoard] = useState<Board | null>(null), [error, setError] = useState(''), [tries, setTries] = useState(0);
  useEffect(() => { let on = true; setError(''); setBoard(null); account.board(track, car).then((b) => on && setBoard(b), (e: Error) => on && setError(e.message)); return () => { on = false; }; }, [track.key, track.layout, car, tries]);
  const mine = board?.mine, me = account.me?.name, row = (rank: number, name: string, time: number, car: string, at?: number) => <li key={name} class={name === me ? 'me' : ''}>
    <i>{rank}</i><div><b>{name}</b><span>{car}</span></div><div class="times"><b>{clock(time / 1000)}</b>{at && <span>{new Date(at).toLocaleDateString()}</span>}</div></li>;
  return <>
    {error ? <p class="problem" role="alert">{error} <button class="link" onClick={() => setTries(tries + 1)}>Try again</button></p> : !board ? <Waiting />
      : !board.rows.length ? <p class="hint">Nobody has set a time here {car && 'with this car '}yet.</p>
      : <ol class="results">{board.rows.map((r) => row(1 + board.rows.findIndex((x) => x.time === r.time), r.name, r.time, r.car, r.at))}
        {mine && !board.rows.some((r) => r.name === me) && row(mine.rank, me!, mine.time, 'Your best lap')}</ol>}
    {board && board.total > BOARD_ROWS && <p class="hint">The best {BOARD_ROWS} of {board.total} drivers.</p>}
    {app && <a class="link times-link" href={account.recordsPage()} target="_blank">Records of every track</a>}
    {app && !me && <p class="hint">Only signed-in drivers are listed. <button class="link" onClick={() => app.open('account')}>Sign in or create an account</button></p>}
  </>;
}
