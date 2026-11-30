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

// One score shared by several phones, each with a role (e.g. two speakers and two observers in Conversation).
// The score drives it: score.run(api) is called once and keeps going until api.running is false. The api gives it:
//   phones (phone -> role), params (live-updatable), progress(), movement(), elapsed(), held, running
//   speak(phone, text)            say it in that phone's voice, into their earpiece only
//   busy(phone), here(phone)      speaking/thinking; connected and taking part
//   heard                         [{ phone, role, text, at }]: what the people said, as Mother heard it
//   write(images, system, user, opts), see(phone), wait(ms), log(type, data), note(phone, text)
class GroupRun {
  constructor(h, score, params, roles, done) {
    Object.assign(this, { h, score, params: { ...defaults(score), ...clean(score, params) }, roles, done, running: true, ending: false, held: false,
      startedAt: Date.now(), heldAt: 0, heldFor: 0, skipTo: 0, lines: new Map(), heard: [], notes: [], tags: new Map() });
    for (const p of Object.keys(roles)) this.lines.set(Number(p), []);
    this.h.log('score_start', { score: score.id, roles, params: this.params });
    const api = this.api();
    Promise.resolve().then(() => score.run(api)).catch((e) => { this.h.log('score_error', { score: score.id, message: e.message }); console.error('  group score failed: ' + e.message); })
      .finally(() => this.stop(this.ending ? 'finished' : 'the score ended'));
  }
  get phones() { return Object.keys(this.roles).map(Number); }
  minutes() { return this.score.minutesOf?.(this.params) || Number(this.params.minutes) || 15; }
  elapsed(now = Date.now()) { return (Math.min(now, this.held ? this.heldAt : now) - this.startedAt - this.heldFor) / 1000; }
  progress(now) { return Math.min(1, Math.max(this.skipTo, this.elapsed(now) / (this.minutes() * 60))); }
  movement(p = this.progress()) { const ms = this.score.movements(this.params); return ms.find((m) => p < m.until) || ms[ms.length - 1]; }
  api() {
    const run = this;
    return {
      get running() { return run.running; }, get held() { return run.held; }, get params() { return run.params; },
      roles: run.roles, phones: run.phones, startedAt: run.startedAt,
      progress: () => run.progress(), movement: () => run.movement(Math.min(0.999, run.progress())), elapsed: () => run.elapsed(), skipped: () => run.skipTo,
      ending: () => { run.ending = true; },
      busy: (p) => run.h.busy(p), here: (p) => run.h.phones().includes(p),
      heard: run.heard, notes: run.notes,
      write: (...a) => run.h.write(...a), see: (p) => run.h.see(p),
      wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (type, data) => run.h.log(type, { score: run.score.id, ...data }),
      speak: (p, text, kind = '') => {
        if (!run.running || !text) return;
        run.lines.get(p)?.push({ text, kind, at: Date.now() });
        run.h.log('score_line', { score: run.score.id, phone: p, role: run.roles[p], kind, progress: Math.round(run.progress() * 100), text });
        run.h.speak(p, text, run.score.title); run.h.changed();
      },
      // A tone in one earpiece (high = two pips, low = one soft tone); waits up to 8 s for the phone to be free.
      tone: async (p, kind = 'high') => {
        for (const until = Date.now() + 8000; run.running && Date.now() < until; await new Promise((r) => setTimeout(r, 250))) {
          if (run.h.tone?.(p, kind)) { run.lines.get(p)?.push({ text: kind === 'low' ? '(low tone)' : '(beep)', kind: 'Tone', at: Date.now() }); run.h.changed(); return true; }
        }
        return false;
      },
      // Raw audio (PCM, 24 kHz mono) into one earpiece; waits up to `wait` ms for the phone to be free.
      pcm: async (p, pcm, label = 'audio', wait = 8000) => {
        for (const until = Date.now() + wait; run.running; await new Promise((r) => setTimeout(r, 100))) {
          if (run.h.pcm?.(p, pcm, label)) { run.lines.get(p)?.push({ text: `(${label})`, kind: 'Sound', at: Date.now() }); run.h.changed(); return true; }
          if (Date.now() >= until) return false;
        }
        return false;
      },
      hush: (p) => run.h.hush?.(p),
      render: (text, voice) => run.h.render(text, voice),
      music: (n, secs) => run.h.music(n, secs),
      // A short label the desk shows next to a phone (e.g. "Leading"); '' clears it.
      tag: (p, text) => { if (text) run.tags.set(p, text); else run.tags.delete(p); run.h.changed(); },
      note: (p, text) => { run.notes.push({ phone: p, text, at: Date.now() }); run.h.log('score_note', { score: run.score.id, phone: p, text }); run.h.changed(); },
    };
  }
  // What a participant said (from their earbud mic), passed on by the server.
  hear(phone, text) {
    if (!this.running || !(phone in this.roles)) return;
    this.heard.push({ phone, role: this.roles[phone], text, at: Date.now() });
    if (this.heard.length > 400) this.heard.splice(0, 100);
    this.score.onHeard?.(this.api(), phone, text);
    this.h.changed();
  }
  set(params) { const ch = clean(this.score, params, true); Object.assign(this.params, ch); this.h.log('score_set', { score: this.score.id, ...ch }); }
  hold() { if (this.held) return; this.held = true; this.heldAt = Date.now(); this.h.log('score_hold', { score: this.score.id }); }
  resume() { if (!this.held) return; this.heldFor += Date.now() - this.heldAt; this.held = false; this.h.log('score_resume', { score: this.score.id }); }
  next() { const m = this.movement(); this.skipTo = Math.min(1, m.until); this.h.log('score_next', { score: this.score.id, to: this.movement(Math.min(0.999, this.skipTo)).name }); }
  stop(why = 'stopped from the desk') {
    if (!this.running) return; this.running = false;
    this.h.log('score_end', { score: this.score.id, why, elapsed: Math.round(this.elapsed()), notes: this.notes.length });
    this.done(this);
  }
  status(phone) {
    const p = this.progress(), mine = this.lines.get(phone) || [], label = (r) => this.score.roles.find((x) => x.key === r)?.label || r;
    return { phone, group: true, tag: this.tags.get(phone) || '', id: this.score.id, title: this.score.title, role: this.roles[phone], roleLabel: label(this.roles[phone]), held: this.held, ending: this.ending,
      here: this.h.phones().includes(phone), voice: this.h.voice?.(phone) || '', params: this.params, minutes: this.minutes(), elapsed: Math.round(this.elapsed()),
      progress: Math.round(p * 100), movement: this.movement(Math.min(0.999, p)).label, movements: this.score.movements(this.params).map((m) => ({ label: m.label, until: m.until })),
      lines: mine.length, last: mine[mine.length - 1]?.text || '',
      recent: mine.slice(-12).reverse().map((l) => ({ text: l.text, kind: l.kind || 'Mother', secs: Math.round((l.at - this.startedAt) / 1000) })),
      said: this.heard.filter((x) => x.phone === phone).slice(-6).reverse().map((x) => ({ text: x.text, secs: Math.round((x.at - this.startedAt) / 1000) })),
      notes: this.roles[phone] === 'obs' ? this.notes.filter((n) => n.phone === phone).slice(-10).reverse().map((n) => ({ text: n.text, secs: Math.round((n.at - this.startedAt) / 1000) })) : undefined,
      together: this.phones.filter((x) => x !== phone).map((x) => ({ phone: x, role: label(this.roles[x]) })) };
  }
}

class ScoreRunner {
  constructor(h) { this.h = h; this.runs = new Map(); }
  list() { return SCORES.map(({ id, title, about, card, params, roles, listens, theme, props }) => ({ id, title, about, card: card || about, params, roles: roles || null, listens: listens !== false, theme: theme || 'Other', props: props || [] })); }
  get running() { return this.runs.size > 0; }
  run(phone) { const r = this.runs.get(Number(phone)); if (!r) throw Error(`No score is running on phone ${phone}.`); return r; }
  pick(phone) { return phone == null || phone === 'all' ? [...new Set(this.runs.values())] : [this.run(phone)]; }

  // Start a score on these phones (each gets its own run with these settings). A phone already running one is restarted.
  start(id, params = {}, phones = this.h.phones()) {
    const score = SCORES.find((s) => s.id === id); if (!score) throw Error('No such score.');
    if (!phones.length) throw Error('No phone is taking part: connect a phone and start its visit.');
    if (score.roles) return this.startGroup(score, params, phones);
    for (const phone of phones) {
      this.runs.get(phone)?.stop('restarted with new settings');
      this.runs.set(phone, new Run(this.h, phone, score, params, (r) => { if (this.runs.get(r.phone) === r) this.runs.delete(r.phone); this.h.changed(); }));
    }
    this.h.changed();
  }
  // roles: { phone: roleKey }. Checks the score's role counts; the phones taking part must all be free of other scores.
  startGroup(score, params, phones, roles = params?.__roles) {
    roles = Object.fromEntries(Object.entries(roles || {}).map(([p, r]) => [Number(p), String(r)]).filter(([p, r]) => phones.includes(p) && score.roles.some((x) => x.key === r)));
    for (const r of score.roles) {
      const n = Object.values(roles).filter((x) => x === r.key).length;
      if (n < (r.min ?? 0)) throw Error(`${score.title} needs ${r.min > 1 ? r.min + ' phones as ' + r.label : 'a phone as ' + r.label}: choose a role for each phone.`);
      if (n > (r.max ?? 99)) throw Error(`${score.title} takes at most ${r.max} phone${r.max > 1 ? 's' : ''} as ${r.label}.`);
    }
    const ps = Object.keys(roles).map(Number);
    for (const p of ps) this.runs.get(p)?.stop('restarted with new settings');
    const { __roles, ...clean } = params || {};
    const g = new GroupRun(this.h, score, clean, roles, (r) => { for (const p of ps) if (this.runs.get(p) === r) this.runs.delete(p); this.h.changed(); });
    for (const p of ps) this.runs.set(p, g);
    this.h.changed();
  }
  heard(phone, text) { const r = this.runs.get(Number(phone)); if (r instanceof GroupRun) r.hear(Number(phone), text); }
  listening(phone) { return this.runs.get(Number(phone)) instanceof GroupRun; }
  set(phone, params) { for (const r of this.pick(phone)) r.set(params); this.h.changed(); }
  hold(phone) { for (const r of this.pick(phone)) r.hold(); this.h.changed(); }
  resume(phone) { for (const r of this.pick(phone)) r.resume(); this.h.changed(); }
  next(phone) { for (const r of this.pick(phone)) r.next(); this.h.changed(); }
  stop(phone, why) { for (const r of this.pick(phone)) r.stop(why); this.h.changed(); }
  // End gracefully: each run jumps to its own ending (people hear its closing line), then stops by itself.
  end(phone) { for (const r of this.pick(phone)) { r.resume(); r.skipTo = 1; r.h.log('score_end_requested', { score: r.score.id }); } this.h.changed(); }

  status() {
    return { running: this.running, scores: this.list(), phones: this.h.phones(), slots: this.h.slots?.() || 4, voices: this.h.voices?.() || [],
      voiceOf: Object.fromEntries(this.h.phones().map((id) => [id, this.h.voice?.(id) || ''])),
      runs: [...this.runs.entries()].sort(([a], [b]) => a - b).map(([p, r]) => r.status(p)) };
  }
}

module.exports = { ScoreRunner, SCORES };
