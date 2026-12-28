import { decodeState, RECORD_BYTES, type CarState, type ClientMessage, type LobbyState, type ServerMessage } from '../../shared/protocol.ts';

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
  private closed = false;
  private retries = 0;

  constructor(on: NetEvents) { this.on = on; }
  now() { return Date.now() + this.offset; }

  open(first: ClientMessage) {
    const ws = (this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`));
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      ws.send(JSON.stringify(first));
      this.samples = [];
      for (let i = 0; i < 5; i++) setTimeout(() => this.ping(), i * 150);
      clearInterval(this.timer);
      this.timer = window.setInterval(() => this.ping(), 4000);
    };
    ws.onmessage = (e) => (typeof e.data === 'string' ? this.message(JSON.parse(e.data)) : this.cars(e.data));
    ws.onclose = () => {
      clearInterval(this.timer);
      if (this.closed || this.ws !== ws) return;
      if (!this.token) { this.closed = true; this.on.error('offline', 'Could not reach the game server'); return; }
      if (++this.retries > 12) { this.closed = true; this.on.error('expired', 'Lost connection to the server'); return; }
      this.on.reconnecting(true);
      setTimeout(() => { if (!this.closed) this.open({ t: 'resume', code: this.code, token: this.token }); }, Math.min(3000, 250 * 2 ** this.retries));
    };
  }
  private ping() { this.send({ t: 'ping', at: performance.now() }); }
  send(m: ClientMessage) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }
  sendState(b: ArrayBuffer) { if (this.ws?.readyState === WebSocket.OPEN && this.ws.bufferedAmount < 4000) this.ws.send(b); }

  private message(m: ServerMessage) {
    switch (m.t) {
      case 'joined':
        this.id = m.id; this.token = m.token; this.code = m.state.code; this.retries = 0;
        this.on.reconnecting(false);
        this.on.state(m.state);
        this.on.joined();
        break;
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
    this.ws?.close();
  }
}
