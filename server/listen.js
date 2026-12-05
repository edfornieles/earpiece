// Public listening: gallery visitors listen on their own phones, choosing whose audio they hear.
// One feed per performer: their own voice (phone mic) mixed with what is said in their ear (Mother, the director).
// Feeds are made only during a visit, held back by a delay (default 15 s) so the desk can mute one before the
// public hears it, and sent once to the Cloudflare relay (signup-worker, Listen), which fans them out to every
// listener. However many people listen, this Mac's work and upload stay the same: the earpiece voice comes first.
// A performer whose safety word "cut" is active, or whom the desk has muted, is not sent, including what was
// still waiting in the delay. Wire format to the relay: binary [phone id: 1 byte][100 ms of 16 kHz mu-law].
const IN_RATE = 24000, OUT_RATE = 16000, FRAME_MS = 100;
const IN_FRAME = IN_RATE * FRAME_MS / 1000, OUT_FRAME = OUT_RATE * FRAME_MS / 1000;
const COLOURS = ['Red', 'Blue', 'Green', 'Yellow', 'Orange', 'Purple', 'Pink', 'White', 'Brown', 'Grey'];
const label = (id) => `${id} ${COLOURS[(id - 1) % COLOURS.length]}`;
const DELAYS = [0, 2, 5, 10, 15, 20, 30];

// G.711 mu-law: 8 bits a sample, decoded in a few lines on the visitor's phone.
function muLaw(x) {
  const BIAS = 0x84, CLIP = 32635;
  let sign = (x >> 8) & 0x80; if (sign) x = -x; if (x > CLIP) x = CLIP; x += BIAS;
  let exp = 7; for (let mask = 0x4000; (x & mask) === 0 && exp > 0; mask >>= 1) exp--;
  const mant = (x >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | mant) & 0xff;
}

// 100 ms at 24 kHz (Int16) -> 100 ms at 16 kHz mu-law, by linear interpolation.
function encode(samples) {
  const out = Buffer.alloc(OUT_FRAME), step = IN_RATE / OUT_RATE;
  for (let i = 0; i < OUT_FRAME; i++) {
    const p = i * step, j = Math.floor(p), f = p - j, a = samples[j] || 0, b = samples[Math.min(j + 1, samples.length - 1)] || 0;
    out[i] = muLaw(Math.round(a + (b - a) * f));
  }
  return out;
}

class Listen {
  // feeds(): the phones in a visit now, [{ id, cut }]. send(buf|string): to the relay (or null when not connected).
  constructor({ settings = {}, save = () => {}, feeds = () => [], link = '', log = () => {} } = {}) {
    this.cfg = { enabled: false, delay: 15, muted: [], ...settings };
    this.save = () => save({ ...this.cfg }); this.feeds = feeds; this.link = link; this.log = log;
    this.buf = new Map();     // id -> { mic: Int16 samples waiting, ear: Int16 samples waiting }
    this.queue = [];          // { t, id, data } waiting out the delay
    this.listeners = 0; this.sender = null; this.sent = 0;
  }
  get enabled() { return !!this.cfg.enabled; }
  b(id) { let x = this.buf.get(id); if (!x) { x = { mic: [], ear: [] }; this.buf.set(id, x); } return x; }
  push(list, pcm) {
    for (let i = 0; i + 1 < pcm.length; i += 2) list.push(pcm.readInt16LE(i));
    if (list.length > IN_RATE * 2) list.splice(0, list.length - IN_RATE * 2);   // never more than 2 s behind
  }
  accepts(id) {
    return this.enabled && !this.cfg.muted.includes(id) && this.feeds().some(feed => feed.id === id && !feed.cut);
  }
  discard(id) {
    this.buf.delete(id);
    this.queue = this.queue.filter(frame => frame.id !== id);
  }
  mic(id, pcm) { if (this.accepts(id)) this.push(this.b(id).mic, pcm); }
  heard(id, pcm) { if (this.accepts(id)) this.push(this.b(id).ear, pcm); }

  // Every 100 ms: make one frame per performer in a visit, then send whatever has waited out the delay.
  tick(now = Date.now()) {
    const live = new Map(this.feeds().map((f) => [f.id, f]));
    if (this.enabled) for (const id of live.keys()) {
      if (live.get(id).cut || this.cfg.muted.includes(id)) {
        if (this.buf.has(id)) this.discard(id);
        continue;
      }
      const x = this.b(id), mic = x.mic.splice(0, IN_FRAME), ear = x.ear.splice(0, IN_FRAME), mix = new Int16Array(IN_FRAME);
      for (let i = 0; i < IN_FRAME; i++) mix[i] = Math.max(-32768, Math.min(32767, (mic[i] || 0) + (ear[i] || 0)));
      this.queue.push({ t: now, id, data: encode(mix) });
    }
    for (const id of this.buf.keys()) if (!live.has(id)) this.discard(id);
    const due = now - this.cfg.delay * 1000;
    while (this.queue.length && this.queue[0].t <= due) {
      const f = this.queue.shift(), feed = live.get(f.id);
      if (!this.enabled || !feed || feed.cut || this.cfg.muted.includes(f.id) || !this.sender) continue;
      const out = Buffer.alloc(f.data.length + 1); out[0] = f.id; f.data.copy(out, 1);
      this.sender(out); this.sent++;
    }
    if (this.queue.length > 400 * 10) this.queue.splice(0, this.queue.length - 4000);   // a safety net, never in normal use
  }

  // What visitors see: who can be listened to now. A muted or cut performer stays listed, marked off.
  status() {
    const feeds = this.enabled ? this.feeds().map((f) => ({ id: f.id, label: label(f.id), colour: COLOURS[(f.id - 1) % COLOURS.length], on: !f.cut && !this.cfg.muted.includes(f.id) })) : [];
    return { type: 'status', video: this.video || null, live: this.enabled && feeds.length > 0, delay: this.cfg.delay, feeds };
  }
  view() {
    const live = new Map(this.feeds().map((f) => [f.id, f]));
    return { enabled: this.enabled, delay: this.cfg.delay, delays: DELAYS, listeners: this.listeners, connected: !!this.sender, link: this.link,
      feeds: [...live.values()].map((f) => ({ id: f.id, label: label(f.id), muted: this.cfg.muted.includes(f.id), cut: !!f.cut })) };
  }
  set({ enabled, delay, mute } = {}) {
    if (typeof enabled === 'boolean') { this.cfg.enabled = enabled; if (!enabled) { this.queue = []; this.buf.clear(); } }
    if (delay !== undefined) { if (!DELAYS.includes(Number(delay))) throw Error('Choose one of the delays offered.'); this.cfg.delay = Number(delay); }
    if (mute && Number.isInteger(mute.id)) {
      if (mute.on) this.discard(mute.id);
      const m = new Set(this.cfg.muted); mute.on ? m.add(mute.id) : m.delete(mute.id); this.cfg.muted = [...m].sort((a, b) => a - b);
    }
    this.save();
  }
}

// Keeps a connection to the relay while listening is on, and passes the listener count back.
class RelayLink {
  constructor({ listen, url, key, WebSocket, log = () => {} }) {
    this.listen = listen; this.url = url; this.key = key; this.WS = WebSocket; this.log = log; this.ws = null; this.wait = 1000; this.timer = null;
  }
  on() { return !!(this.url && this.key); }
  wanted() { return this.listen.enabled || !!(this.also && this.also.wanted()); }   // live listening, or a screening
  send(text) { if (this.ws && this.ws.readyState === 1) this.ws.send(text); }
  update() {
    if (!this.on()) return;
    if (this.wanted() && !this.ws && !this.timer) this.connect();
    if (!this.wanted() && this.ws) { try { this.ws.close(1000); } catch {} }
  }
  connect() {
    const target = this.url.replace(/^http/, 'ws').replace(/\/$/, '') + '/signup/listen/source?key=' + encodeURIComponent(this.key);
    const ws = new this.WS(target); this.ws = ws;
    ws.on('open', () => { this.wait = 1000; this.listen.sender = (d) => { if (ws.readyState === 1 && ws.bufferedAmount < 512 * 1024) ws.send(d); }; this.sendStatus(); this.log('listen_relay_connected'); });
    ws.on('message', (d, bin) => { if (bin) return; try { const m = JSON.parse(d); if (m.type === 'listeners') this.listen.listeners = m.n | 0; } catch {} });
    const gone = () => {
      if (this.ws !== ws) return; this.ws = null; this.listen.sender = null; this.listen.listeners = 0;
      if (this.wanted()) { this.timer = setTimeout(() => { this.timer = null; this.update(); }, this.wait); this.wait = Math.min(this.wait * 2, 30000); }
    };
    ws.on('close', gone); ws.on('error', () => {});
  }
  sendStatus() { this.send(JSON.stringify(this.listen.status())); if (this.also) this.send(JSON.stringify(this.also.message())); }
}

module.exports = { Listen, RelayLink, muLaw, encode, label, COLOURS, DELAYS };
