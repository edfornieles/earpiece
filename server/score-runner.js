// Automatic scores: programs Mother runs by itself in the space (scores/*.js, listed in scores/index.js).
// Each phone gets its OWN run: its own score, settings (tone, spacing, length…), clock, hold / next / stop, and
// voice, so one participant can hear a supportive Describing while another hears a frank one.
// A score declares its settings (params), its movements over the duration, and how to write one line for one person
// (prompt / finish). A run does the timing for its phone: a line every so often, never over other speech; settings
// marked "live" can change while it runs.
//
// The server passes in (h):
//   phones()                     ids of the phones that can take part (connected, visit started)
//   see(id)                      { images: [{ jpeg, detail }], about, notes, file }
//   write(images, system, user, { fast, maxTokens })   one line from the vision model
//   speak(id, text, scoreTitle)  say it in that phone's Mother voice (transcript + recording)
//   busy(id)                     true while that phone is speaking, thinking or held
//   voice(id), voices()          that phone's Mother voice; every voice there is
//   log(type, data), changed()
const SCORES = require('./scores');

const defaults = (score) => Object.fromEntries(score.params.map((p) => [p.key, p.default]));
function clean(score, given = {}, onlyLive = false) {
  const out = {};
  for (const p of score.params) {
    if (!(p.key in given) || (onlyLive && !p.live)) continue;
    const v = given[p.key], ok = p.options ? p.options.find((o) => String(o.value) === String(v)) : null;
    if (ok) out[p.key] = ok.value;
  }
  return out;
}

// One score running for one phone.
class Run {
  constructor(h, phone, score, params, done) {
    Object.assign(this, { h, phone, score, params: { ...defaults(score), ...clean(score, params) }, done, running: true, ending: false, held: false,
      startedAt: Date.now(), heldAt: 0, heldFor: 0, skipTo: 0, lines: [], nextAt: Date.now() + 1500, working: false });
    this.h.log('score_start', { score: score.id, phone, params: this.params });
    this.timer = setInterval(() => this.tick().catch((e) => this.h.log('score_error', { phone, message: e.message })), 1000);
  }
  minutes() { return Number(this.params.minutes) || 15; }
  elapsed(now = Date.now()) { return (Math.min(now, this.held ? this.heldAt : now) - this.startedAt - this.heldFor) / 1000; }
  progress(now) { return Math.min(1, Math.max(this.skipTo, this.elapsed(now) / (this.minutes() * 60))); }
  movement(p = this.progress()) { const ms = this.score.movements(this.params); return ms.find((m) => p < m.until) || ms[ms.length - 1]; }

  set(params) { const ch = clean(this.score, params, true); Object.assign(this.params, ch); this.h.log('score_set', { score: this.score.id, phone: this.phone, ...ch }); }
  hold() { if (this.held) return; this.held = true; this.heldAt = Date.now(); this.h.log('score_hold', { score: this.score.id, phone: this.phone }); }
  resume() { if (!this.held) return; this.heldFor += Date.now() - this.heldAt; this.held = false; this.h.log('score_resume', { score: this.score.id, phone: this.phone }); }
  next() { const m = this.movement(); this.skipTo = Math.min(1, m.until); this.h.log('score_next', { score: this.score.id, phone: this.phone, to: this.movement(Math.min(0.999, this.skipTo)).name }); }
  stop(why = 'stopped from the desk') {
    if (!this.running) return; this.running = false; clearInterval(this.timer);
    this.h.log('score_end', { score: this.score.id, phone: this.phone, why, elapsed: Math.round(this.elapsed()) });
    this.done(this);
  }
  here() { return this.h.phones().includes(this.phone); }

  async tick() {
    if (!this.running || this.held || this.ending) return;
    const now = Date.now(), p = this.progress(now);
    if (p >= 1) return this.finish();
    if (this.working || now < this.nextAt || !this.here() || this.h.busy(this.phone)) return;
    this.working = true;
    this.line(p).finally(() => { this.working = false; const every = Number(this.params.every ?? 22); this.nextAt = Date.now() + (every > 0 ? every * 1000 * (0.85 + Math.random() * 0.3) : 300); });   // 0 = back to back; read again: it can change while running
  }
  // Time is up: they hear the score's closing line (sent out of the room) once their phone is free; nobody waits more than 20 s.
  async finish() {
    if (this.ending) return; this.ending = true;
    const text = this.score.ending?.(this.params), until = Date.now() + 20000;
    while (text && Date.now() < until && this.running) {
      if (this.here() && !this.h.busy(this.phone) && !this.working) { this.endingSaid = text; this.h.speak(this.phone, text, this.score.title); this.h.log('score_ending', { score: this.score.id, phone: this.phone, text }); break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    this.stop('finished');
  }
  async line(p) {   // never lets an error escape: a fault in one line must not stop Mother
    try { await this.lineInner(p); } catch (e) { this.h.log('score_error', { score: this.score.id, phone: this.phone, message: e.message }); console.error('  score line failed: ' + e.message); }
  }
  async lineInner(p) {
    const movement = this.movement(p), seen = await this.h.see(this.phone);
    const ctx = { movement, progress: p, params: this.params, about: seen.about, notes: seen.notes, inMovement: this.lines.filter((l) => l.movement === movement.name).length,
      said: this.lines.slice(-8).map((l) => `- (${l.movement}) ${l.text}`).join('\n') };
    const ask = this.score.prompt(ctx);
    let text = null;
    try { text = this.score.finish(await this.h.write(seen.images, ask.system, ask.user, { fast: ask.fast, maxTokens: ask.maxTokens }), ctx); }
    catch (e) { this.h.log('score_error', { score: this.score.id, phone: this.phone, message: e.message }); return; }
    if (!text || !this.running || this.held || this.ending) return;   // null: the score chose silence this time
    this.lines.push({ movement: movement.name, text, at: Date.now(), kind: this.score.kindOf?.(ctx) || movement.label });
    this.h.log('score_line', { score: this.score.id, phone: this.phone, movement: movement.name, progress: Math.round(p * 100), tone: this.params.tone, text, file: seen.file || null });
    this.h.speak(this.phone, text, this.score.title);
    this.h.changed();
  }
  status() {
    const p = this.progress(), last = this.lines[this.lines.length - 1]?.text || '';
    return { phone: this.phone, id: this.score.id, title: this.score.title, held: this.held, ending: this.ending, here: this.here(), voice: this.h.voice?.(this.phone) || '',
      params: this.params, minutes: this.minutes(), elapsed: Math.round(this.elapsed()), progress: Math.round(p * 100), movement: this.movement(Math.min(0.999, p)).label,
      movements: this.score.movements(this.params).map((m) => ({ label: m.label, until: m.until })), lines: this.lines.length, last,
      recent: this.lines.slice(-12).reverse().map((l) => ({ text: l.text, kind: l.kind, secs: Math.round((l.at - this.startedAt) / 1000) })),
      ending_line: this.endingSaid || '' };
  }
}

class ScoreRunner {
  constructor(h) { this.h = h; this.runs = new Map(); }
  list() { return SCORES.map(({ id, title, about, params }) => ({ id, title, about, params })); }
  get running() { return this.runs.size > 0; }
  run(phone) { const r = this.runs.get(Number(phone)); if (!r) throw Error(`No score is running on phone ${phone}.`); return r; }
  pick(phone) { return phone == null || phone === 'all' ? [...this.runs.values()] : [this.run(phone)]; }

  // Start a score on these phones (each gets its own run with these settings). A phone already running one is restarted.
  start(id, params = {}, phones = this.h.phones()) {
    const score = SCORES.find((s) => s.id === id); if (!score) throw Error('No such score.');
    if (!phones.length) throw Error('No phone is taking part: connect a phone and start its visit.');
    for (const phone of phones) {
      this.runs.get(phone)?.stop('restarted with new settings');
      this.runs.set(phone, new Run(this.h, phone, score, params, (r) => { if (this.runs.get(r.phone) === r) this.runs.delete(r.phone); this.h.changed(); }));
    }
    this.h.changed();
  }
  set(phone, params) { for (const r of this.pick(phone)) r.set(params); this.h.changed(); }
  hold(phone) { for (const r of this.pick(phone)) r.hold(); this.h.changed(); }
  resume(phone) { for (const r of this.pick(phone)) r.resume(); this.h.changed(); }
  next(phone) { for (const r of this.pick(phone)) r.next(); this.h.changed(); }
  stop(phone, why) { for (const r of this.pick(phone)) r.stop(why); this.h.changed(); }

  status() {
    return { running: this.running, scores: this.list(), phones: this.h.phones(), slots: this.h.slots?.() || 4, voices: this.h.voices?.() || [],
      voiceOf: Object.fromEntries(this.h.phones().map((id) => [id, this.h.voice?.(id) || ''])),
      runs: [...this.runs.values()].sort((a, b) => a.phone - b.phone).map((r) => r.status()) };
  }
}

module.exports = { ScoreRunner, SCORES };
