// Public listening relay. The studio Mac sends each performer's feed here once (/signup/listen/source, with the
// shared SYNC_KEY); every visitor's phone connects to /signup/listen/ws and says which feeds it wants. Frames are
// passed on as they arrive: the delay and the desk's mutes are applied on the Mac before anything is sent.
// Binary frames: [phone id: 1 byte][100 ms of 16 kHz mu-law]. Text: the Mac's status (who can be listened to),
// kept and given to each new listener. The Mac is told how many people are listening.
import { DurableObject } from 'cloudflare:workers';

const MAX_LISTENERS = 300;
const OFFLINE = JSON.stringify({ type: 'status', live: false, delay: 0, feeds: [] });
const NO_SCREEN = JSON.stringify({ type: 'screen', live: false, feeds: [] });   // a past performance on the gallery screen

export class Listen extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.source = null; this.listeners = new Set(); this.status = OFFLINE; this.screen = NO_SCREEN; this.reportTimer = null;
  }
  async fetch(request) {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket.', { status: 400 });
    const url = new URL(request.url);
    if (url.pathname.endsWith('/source')) {
      if (!this.env.SYNC_KEY || url.searchParams.get('key') !== this.env.SYNC_KEY) return new Response('no', { status: 403 });
      const [client, server] = Object.values(new WebSocketPair()); try { server.binaryType = 'arraybuffer'; } catch {} server.accept();
      if (this.source) try { this.source.close(4000, 'replaced'); } catch {}
      this.source = server;
      server.addEventListener('message', (e) => {
        if (typeof e.data === 'string') { if (e.data.includes('"type":"screen"')) this.screen = e.data; else this.status = e.data; for (const l of this.listeners) this.tell(l, e.data); return; }
        // Binary may arrive as an ArrayBuffer or a Blob, depending on the runtime. Blobs are read in order.
        if (e.data instanceof ArrayBuffer) { this.relay(e.data); return; }
        this.chain = (this.chain || Promise.resolve()).then(() => e.data.arrayBuffer()).then((b) => this.relay(b)).catch(() => {});
      });
      const gone = () => { if (this.source !== server) return; this.source = null; this.status = OFFLINE; this.screen = NO_SCREEN; for (const l of this.listeners) { this.tell(l, OFFLINE); this.tell(l, NO_SCREEN); } };
      server.addEventListener('close', gone); server.addEventListener('error', gone);
      this.report();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname.endsWith('/ws')) {
      if (this.listeners.size >= MAX_LISTENERS) return new Response('Too many people are listening right now.', { status: 503 });
      const [client, server] = Object.values(new WebSocketPair()); server.accept();
      const l = { ws: server, sub: new Set() }; this.listeners.add(l);
      this.tell(l, this.status); this.tell(l, this.screen);
      server.addEventListener('message', (e) => {
        if (typeof e.data !== 'string') return;
        try { const m = JSON.parse(e.data); if (Array.isArray(m.sub)) l.sub = new Set(m.sub.filter((n) => Number.isInteger(n) && n > 0 && n < 64).slice(0, 32)); } catch {}
      });
      const gone = () => { if (this.listeners.delete(l)) this.report(); };
      server.addEventListener('close', gone); server.addEventListener('error', gone);
      this.report();
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('Not found', { status: 404 });
  }
  relay(buf) {
    const id = new Uint8Array(buf)[0];
    for (const l of this.listeners) if (l.sub.has(id)) this.tell(l, buf);
  }
  tell(l, data) {
    try { l.ws.send(data); } catch { this.listeners.delete(l); }
  }
  report() {   // at most twice a second, however many people come and go
    if (this.reportTimer) return;
    this.reportTimer = setTimeout(() => {
      this.reportTimer = null;
      if (this.source) try { this.source.send(JSON.stringify({ type: 'listeners', n: this.listeners.size })); } catch {}
    }, 500);
  }
}
