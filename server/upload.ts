import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import type { WebSocket } from 'ws';
import { UPLOAD_CHUNK, type UploadRequest } from '../shared/upload.ts';

/** Takes a file sent over a WebSocket and hands it on as the PUT request it stands for. Some hosts refuse large requests. */
export function receiveUpload(ws: WebSocket, ask: UploadRequest, route: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>): (chunk: Buffer) => void {
  let got = 0;
  const headers = Object.fromEntries(Object.entries(ask.headers ?? {}).filter(([k]) => ['authorization', 'x-lobby', 'x-token'].includes(k)));
  const body = Object.assign(new PassThrough({ highWaterMark: UPLOAD_CHUNK * 8 }), { method: 'PUT', url: String(ask.path), complete: false, headers: { ...headers, 'content-length': String(ask.size) } });
  let status = 500;
  const answer = {
    headersSent: false,
    writeHead(code: number) { status = code; this.headersSent = true; return this; },
    setHeader() { return this; },
    end(text = '') { ws.send(JSON.stringify({ status, text })); ws.close(); return this; },
    destroy() { ws.close(); },
  };
  body.on('error', () => {}); // whoever reads it hears about it too
  body.on('drain', () => ws.resume()).on('close', () => ws.resume());
  ws.on('close', () => { if (!body.complete) body.destroy(new Error('the connection was lost')); });
  void route(body as unknown as IncomingMessage, answer as unknown as ServerResponse);
  return (chunk) => {
    if (body.destroyed || body.complete) return;
    got += chunk.length;
    const more = body.write(chunk);
    if (got >= ask.size) { body.complete = true; body.end(); }
    else if (!more) ws.pause();
  };
}
