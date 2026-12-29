import { createServer } from 'node:http';

/** As much of Firestore's REST interface as the server uses, in memory, so that the tests need neither Java nor a project. */
export function fakeFirestore() {
  const docs = new Map<string, { fields: Record<string, any>; updateTime: string }>();
  let clock = 0;
  return createServer(async (q, r) => {
    let text = '';
    for await (const c of q) text += c;
    const path = decodeURIComponent(q.url!.slice(4)), body = text ? JSON.parse(text) : {}, reply = (code: number, v: unknown) => void r.writeHead(code).end(JSON.stringify(v));
    const refuse = (code: number, status: string) => reply(code, { error: { code, message: status, status } });
    if (q.method === 'GET') { const d = docs.get(path); return d ? reply(200, { name: path, ...d }) : refuse(404, 'NOT_FOUND'); }
    if (path.endsWith(':commit')) {
      for (const w of body.writes) {
        const known = docs.get(w.delete ?? w.update.name), c = w.currentDocument ?? {};
        if (c.exists === false && known) return refuse(409, 'ALREADY_EXISTS');
        if (c.updateTime && !known) return refuse(404, 'NOT_FOUND');
        if (c.updateTime && known!.updateTime !== c.updateTime) return refuse(400, 'FAILED_PRECONDITION');
      }
      const updateTime = `t${++clock}`;
      for (const w of body.writes) w.delete ? docs.delete(w.delete) : docs.set(w.update.name, { fields: w.update.fields, updateTime });
      return reply(200, { commitTime: updateTime });
    }
    const [parent = '', kind] = path.split(/:(?=run)/), s = body.structuredQuery ?? body.structuredAggregationQuery.structuredQuery, prefix = `${parent}/${s.from[0].collectionId}/`;
    let found = [...docs].filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/')).map(([name, d]) => ({ name, ...d }));
    const number = (d: { fields: Record<string, any> }, f: string) => Number(d.fields[f].integerValue), f = s.where?.fieldFilter;
    if (f) found = found.filter((d) => number(d, f.field.fieldPath) < Number(f.value.integerValue));
    if (kind === 'runAggregationQuery') return reply(200, [{ result: { aggregateFields: { n: { integerValue: String(found.length) } } } }]);
    // As in the real thing, documents without the field are not in its order at all.
    const by = s.orderBy[0].field.fieldPath, word = (d: { fields: Record<string, any> }) => d.fields[by].stringValue as string | undefined;
    found = found.filter((d) => d.fields[by]);
    reply(200, found.sort((a, b) => (word(a) !== undefined ? (word(a)! < word(b)! ? -1 : 1) : number(a, by) - number(b, by))).slice(0, s.limit).map((document) => ({ document })));
  });
}
