import { createHash, createHmac } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { request as http, type IncomingMessage } from 'node:http';
import { request as https } from 'node:https';
import { pipeline } from 'node:stream/promises';

export interface BucketConfig { endpoint: string; bucket: string; keyId: string; secret: string; region?: string }
/** Text, or a file on disk: large mods are streamed, because small hosts have little memory. */
type Body = { text: string } | { path: string };
const textOf = async (r: IncomingMessage) => { let s = ''; r.setEncoding('utf8'); for await (const c of r) s += c; return s; };
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const mac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS Signature Version 4: the signature for one request. */
export function sign(o: { method: string; path: string; query: string; headers: Record<string, string>; hash: string; stamp: string; region: string; secret: string }) {
  const names = Object.keys(o.headers).sort(), scope = `${o.stamp.slice(0, 8)}/${o.region}/s3/aws4_request`;
  const request = [o.method, o.path, o.query, ...names.map((n) => `${n}:${o.headers[n]}`), '', names.join(';'), o.hash].join('\n');
  const key = [o.region, 's3', 'aws4_request'].reduce((k, s) => mac(k, s), mac(`AWS4${o.secret}`, o.stamp.slice(0, 8)));
  return { scope, signed: names.join(';'), signature: mac(key, ['AWS4-HMAC-SHA256', o.stamp, scope, sha(request)].join('\n')).toString('hex') };
}

/** The few S3 calls the catalogue needs. Works with Backblaze B2, Cloudflare R2, Amazon S3 and the like. */
export class Bucket {
  private base: URL;
  private config: BucketConfig;
  private region: string;
  constructor(config: BucketConfig) {
    this.config = config;
    this.base = new URL(/^https?:\/\//.test(config.endpoint) ? config.endpoint : `https://${config.endpoint}`);
    // s3.eu-central-003.backblazeb2.com and s3.eu-west-1.amazonaws.com name their region.
    this.region = config.region || /^s3\.([a-z]+-[a-z]+-\d+)\./.exec(this.base.hostname)?.[1] || 'us-east-1';
  }
  /** From S3_* variables: undefined when none are set, an error when only some are. */
  static fromEnv(env: NodeJS.ProcessEnv): Bucket | undefined {
    const need = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_KEY_ID', 'S3_SECRET'], missing = need.filter((k) => !env[k]?.trim());
    if (missing.length === need.length) return undefined;
    if (missing.length) throw new Error(`Bucket storage also needs ${missing.join(', ')}`);
    const [endpoint, bucket, keyId, secret] = need.map((k) => env[k]!.trim()) as [string, string, string, string];
    return new Bucket({ endpoint, bucket, keyId, secret, region: env.S3_REGION?.trim() });
  }
  private path(key: string) { return `/${[this.config.bucket, ...(key ? key.split('/') : [])].map(enc).join('/')}`; }
  private stamp() { return new Date().toISOString().replace(/[-:]|\.\d+/g, ''); }

  /** Retries what is worth retrying: B2 answers 503 now and then and expects to be asked again. */
  private async send(method: string, key: string, body?: Body, hash = sha(''), query = ''): Promise<IncomingMessage> {
    for (let attempt = 1; ; attempt++) {
      const stamp = this.stamp(), path = this.path(key), headers = { host: this.base.host, 'x-amz-content-sha256': hash, 'x-amz-date': stamp };
      const s = sign({ method, path, query, headers, hash, stamp, region: this.region, secret: this.config.secret });
      const { host: _host, ...sent } = headers;
      let problem: string;
      try {
        const res = await this.request(method, query ? `${path}?${query}` : path, body, { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${this.config.keyId}/${s.scope}, SignedHeaders=${s.signed}, Signature=${s.signature}` });
        const status = res.statusCode!;
        if (status < 300 || (status === 404 && method !== 'PUT')) return res;
        const text = await textOf(res);
        problem = `Storage answered ${status} ${/<Code>(\w+)<\/Code>/.exec(text)?.[1] ?? ''}`.trim();
        if (status < 500 && status !== 429) throw Object.assign(new Error(problem), { final: true });
      } catch (e) {
        if ((e as { final?: boolean }).final) throw e;
        problem = `Storage cannot be reached: ${(e as Error).message || (e as NodeJS.ErrnoException).code}`;
      }
      if (attempt === 4) throw new Error(problem);
      await new Promise((r) => setTimeout(r, 250 * 3 ** (attempt - 1)));
    }
  }
  private async request(method: string, path: string, body: Body | undefined, headers: Record<string, string>): Promise<IncomingMessage> {
    const length = !body ? 0 : 'text' in body ? Buffer.byteLength(body.text) : (await stat(body.path)).size;
    return new Promise((ok, fail) => {
      const req = (this.base.protocol === 'http:' ? http : https)(new URL(path, this.base), { method, headers: body ? { ...headers, 'content-length': length } : headers }, ok);
      req.setTimeout(120_000, () => req.destroy(new Error('no answer for two minutes')));
      req.on('error', fail);
      if (body && 'path' in body) pipeline(createReadStream(body.path), req).catch(fail); else req.end(body?.text);
    });
  }
  async putFile(key: string, path: string, hash: string) { (await this.send('PUT', key, { path }, hash)).resume(); }
  async putText(key: string, text: string) { (await this.send('PUT', key, { text }, sha(text))).resume(); }
  /** null when there is no such object; any other trouble is an error, never an empty answer. */
  async getText(key: string): Promise<string | null> {
    const r = await this.send('GET', key);
    const text = await textOf(r);
    if (r.statusCode !== 404) return text;
    // A misspelt bucket also gives 404. Taking that for "nothing saved yet" would hide the mistake.
    if (/NoSuchBucket/.test(text)) throw new Error('Storage has no bucket with that name');
    return null;
  }
  async download(key: string, path: string): Promise<boolean> {
    const r = await this.send('GET', key);
    if (r.statusCode === 404) { r.resume(); return false; }
    const part = `${path}.${process.hrtime.bigint()}.part`;
    try { await pipeline(r, createWriteStream(part)); await rename(part, path); }
    catch (e) { await rm(part, { force: true }); throw e; }
    return true;
  }
  async has(key: string): Promise<boolean> { const r = await this.send('HEAD', key); r.resume(); return r.statusCode !== 404; }
  /** Everything whose name starts with `prefix`. */
  async list(prefix: string): Promise<{ key: string; size: number; at: number }[]> {
    const found: { key: string; size: number; at: number }[] = [];
    for (let next = ''; ;) {
      const query = `${next && `continuation-token=${enc(next)}&`}list-type=2&prefix=${enc(prefix)}`, xml = await textOf(await this.send('GET', '', undefined, undefined, query));
      const tag = (s: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(s)?.[1] ?? '';
      for (const [, c] of xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)) found.push({ key: tag(c!, 'Key'), size: Number(tag(c!, 'Size')), at: Date.parse(tag(c!, 'LastModified')) });
      next = tag(xml, 'NextContinuationToken').replaceAll('&amp;', '&');
      if (!next) return found;
    }
  }
  async delete(key: string) { (await this.send('DELETE', key)).resume(); }
  /** A link that lets anyone holding it fetch this one object for a while. */
  link(key: string, seconds = 3600) {
    const stamp = this.stamp(), path = this.path(key), scope = `${stamp.slice(0, 8)}/${this.region}/s3/aws4_request`;
    const query = Object.entries({ 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${this.config.keyId}/${scope}`, 'X-Amz-Date': stamp, 'X-Amz-Expires': `${seconds}`, 'X-Amz-SignedHeaders': 'host' })
      .map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
    const { signature } = sign({ method: 'GET', path, query, headers: { host: this.base.host }, hash: 'UNSIGNED-PAYLOAD', stamp, region: this.region, secret: this.config.secret });
    return `${this.base.origin}${path}?${query}&X-Amz-Signature=${signature}`;
  }
}
