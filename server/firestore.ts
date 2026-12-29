import { createSign } from 'node:crypto';

export type Value = string | number | boolean | { [k: string]: Value };
export type Fields = Record<string, Value>;
export interface Doc { data: Fields; /** state of the document, to be handed back as `unless` */ version: string }
/** `data` null deletes. `unless` is what must still hold: a version, or false for "does not exist yet". */
export interface Write { path: string; data: Fields | null; unless?: string | false }
export interface FirestoreConfig { project: string; database?: string; base?: string; account?: { client_email: string; private_key: string; token_uri: string } }

/** A Firebase project can hold several databases; this is the one the game uses unless told otherwise. */
const DATABASE = 'raging-browser-gp';

/** Somebody else changed the document first. */
export class Conflict extends Error {}

const pack = (v: Value): unknown => (typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { booleanValue: v } : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : { mapValue: { fields: packAll(v) } });
const packAll = (f: Fields) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, pack(v)]));
const unpack = (v: any): Value => v.stringValue ?? v.booleanValue ?? (v.integerValue !== undefined ? Number(v.integerValue) : v.doubleValue) ?? unpackAll(v.mapValue?.fields);
const unpackAll = (f: Record<string, unknown> = {}): Fields => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, unpack(v)]));
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** The key file's text, however it survived being pasted into an environment variable. */
export function readServiceAccount(text: string): Required<FirestoreConfig>['account'] & { project_id: string } {
  const t = text.trim(), tries = [() => t, () => t.replace(/\r?\n/g, '\\n'), () => Buffer.from(t, 'base64').toString()];
  for (const get of tries) {
    try {
      const a = JSON.parse(get());
      if (a.client_email && a.private_key && a.project_id) return { ...a, token_uri: a.token_uri || 'https://oauth2.googleapis.com/token' };
    } catch { /* next */ }
  }
  // Never quote the value: it holds a private key.
  throw new Error('FIREBASE_SERVICE_ACCOUNT is not a service account key. Paste the whole JSON file from Firebase, Project settings, Service accounts');
}

/** The few Firestore calls accounts need, over its REST interface. */
export class Firestore {
  private docs: string;
  private base: string;
  private account: FirestoreConfig['account'];
  private token: { value: Promise<string>; until: number } | null = null;
  constructor({ project, database = DATABASE, base = 'https://firestore.googleapis.com', account }: FirestoreConfig) {
    this.docs = `projects/${project}/databases/${database}/documents`;
    this.base = `${base}/v1`;
    this.account = account;
  }
  static fromEnv(env: NodeJS.ProcessEnv): Firestore | undefined {
    const database = env.FIRESTORE_DATABASE?.trim() || undefined;
    // The emulator from the Firebase tools takes any project and needs no key.
    if (env.FIRESTORE_EMULATOR_HOST) return new Firestore({ project: 'demo-raging', database, base: `http://${env.FIRESTORE_EMULATOR_HOST}` });
    if (!env.FIREBASE_SERVICE_ACCOUNT?.trim()) return undefined;
    const account = readServiceAccount(env.FIREBASE_SERVICE_ACCOUNT);
    return new Firestore({ project: account.project_id, database, account });
  }

  private async signIn(): Promise<string> {
    const a = this.account!, now = Math.floor(Date.now() / 1000);
    const claim = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: a.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: a.token_uri, iat: now, exp: now + 3600 })}`;
    const assertion = `${claim}.${createSign('RSA-SHA256').update(claim).sign(a.private_key, 'base64url')}`;
    const res = await fetch(a.token_uri, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(15_000) });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
    if (!body.access_token) throw new Error(`Google refused the service account: ${body.error_description ?? body.error ?? res.status}`);
    return body.access_token;
  }
  private async bearer(): Promise<string> {
    if (!this.account) return 'owner';
    if (!this.token || this.token.until < Date.now()) {
      const value = this.signIn();
      this.token = { value, until: Date.now() + 50 * 60_000 };
      value.catch(() => { this.token = null; });
    }
    return this.token.value;
  }
  /** null for 404. Retries what is worth retrying; a commit is safe to repeat because its conditions no longer hold. */
  private async call(method: string, path: string, body?: unknown): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      let problem: string;
      try {
        const res = await fetch(`${this.base}/${path}`, { method, headers: { authorization: `Bearer ${await this.bearer()}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
        const text = await res.text();
        if (res.ok) return JSON.parse(text);
        const error = /"status":\s*"(\w+)"/.exec(text)?.[1] ?? '', message = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? '';
        if (error === 'FAILED_PRECONDITION' || error === 'ALREADY_EXISTS' || (error === 'NOT_FOUND' && method === 'POST' && path.endsWith(':commit') && !/does not exist/i.test(message))) throw new Conflict(message);
        if (res.status === 404 && method === 'GET' && !/does not exist/i.test(message)) return null;
        if (error === 'ABORTED') throw new Conflict(message);
        if (res.status === 401) this.token = null;
        problem = `Firestore answered ${res.status} ${error}. ${message}`.trim();
        if (res.status < 500 && res.status !== 429 && res.status !== 401) throw Object.assign(new Error(problem), { final: true });
      } catch (e) {
        if (e instanceof Conflict || (e as { final?: boolean }).final) throw e;
        problem = (e as Error).message;
      }
      if (attempt === 3) throw new Error(problem);
      await new Promise((r) => setTimeout(r, 200 * 3 ** (attempt - 1)));
    }
  }
  private name(path: string) { return `${this.docs}/${path}`; }
  private url(path: string) { return !path ? this.docs : `${this.docs}/${path.split('/').map(encodeURIComponent).join('/')}`; }

  async get(path: string): Promise<Doc | null> {
    const d = await this.call('GET', this.url(path));
    return d && { data: unpackAll(d.fields), version: d.updateTime };
  }
  /** All or nothing. Throws Conflict when an `unless` no longer holds. */
  async commit(writes: Write[]): Promise<void> {
    await this.call('POST', `${this.docs}:commit`, { writes: writes.map(({ path, data, unless }) => ({
      ...(data ? { update: { name: this.name(path), fields: packAll(data) } } : { delete: this.name(path) }),
      ...(unless !== undefined && { currentDocument: unless === false ? { exists: false } : { updateTime: unless } }),
    })) });
  }
  /** The documents of a collection with the smallest `field`; those without it are left out. An empty parent is the root. */
  async lowest(parent: string, collection: string, field: string, limit: number): Promise<Fields[]> {
    const rows = await this.call('POST', `${this.url(parent)}:runQuery`, { structuredQuery: { from: [{ collectionId: collection }], orderBy: [{ field: { fieldPath: field }, direction: 'ASCENDING' }], limit } });
    return (rows as { document?: { fields: Record<string, unknown> } }[]).filter((r) => r.document).map((r) => unpackAll(r.document!.fields));
  }
  /** How many documents there are, or only those with `field` under a value. */
  async count(parent: string, collection: string, below?: { field: string; value: number }): Promise<number> {
    const where = below && { fieldFilter: { field: { fieldPath: below.field }, op: 'LESS_THAN', value: pack(below.value) } };
    const [r] = await this.call('POST', `${this.url(parent)}:runAggregationQuery`, { structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: collection }], ...(where && { where }) }, aggregations: [{ alias: 'n', count: {} }] } });
    return Number(r.result.aggregateFields.n.integerValue);
  }
}
