// The public sign-up lives on Cloudflare (../signup-worker), so it works even when this Mac is off.
// While Mother runs, this keeps the two in step, every few seconds:
//   pull  — what people did online (signed up, ticked safety, changed when they're free, confirmed a session),
//           applied here through the same code as before; their photos are fetched and then deleted online;
//   push  — the page wording, consent, safety principles, the schedule, and everyone's state (bookings, asks),
//           so their pages show what the desk decided.
// Switched on by CLOUD_SIGNUP_URL (e.g. https://mother.edfornieles.com) and SYNC_KEY in .env (the same key as the Worker's secret).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class CloudSync {
  constructor({ url, key, root, apply, state, log = () => {}, fetchFn = fetch, every = 5000 }) {
    Object.assign(this, { url: String(url || '').replace(/\/+$/, ''), key, apply, state, log, fetchFn, every });
    this.file = path.join(root, 'participants', 'cloud-sync.json');
    try { this.saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.saved = { applied: 0 }; }
    this.lastHash = ''; this.lastPush = 0; this.ok = null; this.error = null; this.at = null; this.busy = false;
  }
  on() { return !!(this.url && this.key); }
  save() { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.saved)); }
  async call(p, opts = {}) {
    const r = await this.fetchFn(this.url + p, { ...opts, headers: { 'x-sync-key': this.key, 'content-type': 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw Error(`${p}: ${r.status}`);
    return r;
  }
  file_(key) { return this.call('/signup/sync/file?key=' + encodeURIComponent(key)).then((r) => r.arrayBuffer()).then((b) => Buffer.from(b)); }
  async once() {
    if (!this.on() || this.busy) return;
    this.busy = true;
    try {
      // pull and apply, in order; each one acknowledged by the next request (which deletes it online)
      for (let round = 0; round < 10; round++) {
        const { events } = await (await this.call('/signup/sync/events?after=' + this.saved.applied)).json();
        if (!events.length) break;
        for (const ev of events) {
          try { await this.apply(ev, (key) => this.file_(key)); }
          catch (e) { this.log('cloud_event_failed', { type: ev.type, seq: ev.seq, error: e.message }); }
          this.saved.applied = ev.seq; this.save();
        }
        this.dirty = true;
      }
      // push when anything changed here, or every minute anyway
      const body = { ...this.state(), applied: this.saved.applied }, hash = crypto.createHash('sha1').update(JSON.stringify(body)).digest('hex');
      if (hash !== this.lastHash || Date.now() - this.lastPush > 60000 || this.dirty) {
        await this.call('/signup/sync/state', { method: 'POST', body: JSON.stringify(body) });
        this.lastHash = hash; this.lastPush = Date.now(); this.dirty = false;
      }
      if (this.ok === false) this.log('cloud_sync_back', {});
      this.ok = true; this.error = null; this.at = new Date().toISOString();
    } catch (e) {
      if (this.ok !== false) this.log('cloud_sync_failed', { error: e.message });
      this.ok = false; this.error = e.message;
    } finally { this.busy = false; }
  }
  start() { if (!this.on()) return; const tick = () => this.once().finally(() => { this.t = setTimeout(tick, this.every); }); tick(); }
  status() { return { on: this.on(), ok: this.ok, error: this.error, at: this.at, applied: this.saved.applied }; }
}

module.exports = { CloudSync };
