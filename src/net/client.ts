import { decodeState, RECORD_BYTES, type CarState, type ClientMessage, type LobbyState, type ServerMessage } from '../../shared/protocol.ts';
import { wsUrl } from './server.ts';

export interface NetEvents {
  state(s: LobbyState): void;
  joined(): void;
  race(): void;
  car(slot: number, s: CarState): void;
  error(code: string, message: string): void;
  /** true while trying to get back in after losing the connection */
  reconnecting(on: boolean): void;
}

/** Lobby connection. Reconnects by itself and keeps an estimate of the server's clock. */
export class NetClient {
  id = '';
  token = '';
  code = '';
  /** round trip in ms */
  rtt = 0;
  private ws: WebSocket | null = null;
  private on: NetEvents;
  private samples: { rtt: number; offset: number }[] = [];
  private offset = 0;
  private timer = 0;
  private renewal = 0;
  /** the connection about to take over */
  private next: WebSocket | null = null;
  private closed = false;
  private retries = 0;

  constructor(on: NetEvents) { this.on = on; }
  now() { return Date.now() + this.offset; }

  /** Hosts such as Vercel end every connection after some minutes. This has the next one ready before that, so nobody notices. */
  private renew() {
    const ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(JSON.stringify({ t: 'resume', code: this.code, token: this.token } satisfies ClientMessage));
    ws.onmessage = (e) => {
      if (this.closed || this.next !== ws || typeof e.data !== 'string') return void ws.close();
      const m = JSON.parse(e.data) as ServerMessage;
      if (m.t !== 'joined') return void ws.close(); // the old connection still works, and reconnects when it ends
      const old = this.ws;
      this.use(ws);
      if (old) old.onmessage = null;
      old?.close();
      this.message(m);
    };
    this.next = ws;
  }
  private use(ws: WebSocket) {
    this.ws = ws;
    this.next = null;
    this.samples = [];
    for (let i = 0; i < 5; i++) setTimeout(() => this.ping(), i * 150);
    clearInterval(this.timer);
    this.timer = window.setInterval(() => this.ping(), 4000);
    ws.onmessage = (e) => (typeof e.data === 'string' ? this.message(JSON.parse(e.data)) : this.cars(e.data));
    ws.onclose = () => this.lost(ws);
  }

  open(first: ClientMessage) {
    const ws = (this.ws = new WebSocket(wsUrl()));
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      ws.send(JSON.stringify(first));
      this.use(ws);
    };
    ws.onclose = () => this.lost(ws);
  }
  private lost(ws: WebSocket) {
    if (this.closed || this.ws !== ws) return;
    clearInterval(this.timer);
    clearTimeout(this.renewal);
    if (!this.token) { this.closed = true; this.on.error('offline', 'Could not reach the game server'); return; }
    if (++this.retries > 12) { this.closed = true; this.on.error('expired', 'Lost connection to the server'); return; }
    this.on.reconnecting(true);
    setTimeout(() => { if (!this.closed) this.open({ t: 'resume', code: this.code, token: this.token }); }, Math.min(3000, 250 * 2 ** this.retries));
  }
  private ping() { this.send({ t: 'ping', at: performance.now() }); }
  send(m: ClientMessage) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }
  sendState(b: ArrayBuffer) { if (this.ws?.readyState === WebSocket.OPEN && this.ws.bufferedAmount < 4000) this.ws.send(b); }

  private message(m: ServerMessage) {
    switch (m.t) {
      case 'joined': {
        const known = this.id === m.id;
        clearTimeout(this.renewal);
        if (m.renew) this.renewal = window.setTimeout(() => this.renew(), m.renew);
        this.id = m.id; this.token = m.token; this.code = m.state.code; this.retries = 0;
        this.on.reconnecting(false);
        this.on.state(m.state);
        if (!known) this.on.joined();
        break;
      }
      case 'state': this.on.state(m.state); break;
      case 'race': this.on.race(); break;
      case 'error':
        if (m.code === 'kicked' || m.code === 'expired' || !this.token) this.close();
        this.on.error(m.code, m.message);
        break;
      case 'pong': {
        const rtt = performance.now() - m.at;
        this.samples.push({ rtt, offset: m.now + rtt / 2 - Date.now() });
        if (this.samples.length > 10) this.samples.shift();
        const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)); // least delayed sample is the most accurate
        this.offset = best.offset;
        this.rtt = best.rtt;
      }
    }
  }
  private cars(buf: ArrayBuffer) {
    const v = new DataView(buf);
    for (let o = 0; o + RECORD_BYTES <= buf.byteLength; o += RECORD_BYTES) {
      const s = decodeState(v, o + 1);
      if (s) this.on.car(v.getUint8(o), s);
    }
  }
  close() {
    if (this.closed) return;
    this.send({ t: 'leave' });
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.renewal);
    this.next?.close();
    this.ws?.close();
  }
}
