// Plays a saved sequence on the server: step 1, then step 2, … Each step is a set-up of the phones (which score each
// runs, roles, settings, voices). When every score in a step has finished, the next step starts by itself ("auto")
// or waits for the desk's Next step ("desk"); an optional bridge line is spoken to everyone first.
// End performance: whatever is running goes to its own ending, and nothing further starts.
//
// h: { scoreRunner, startStep(step) (throws if it can't), say(phone, text), log(type, data), changed() }
class SequencePlayer {
  constructor(h) { this.h = h; this.reset(); this.timer = setInterval(() => this.tick().catch((e) => this.h.log('sequence_error', { message: e.message })), 1000); this.timer.unref?.(); }
  reset() { Object.assign(this, { seq: null, step: -1, phones: [], waiting: false, ending: false, startedAt: 0, busyUntil: 0, error: '' }); }
  static steps(seq) { return seq?.steps?.length ? seq.steps : seq?.phones ? [{ phones: seq.phones, then: 'auto', bridge: '' }] : []; }
  stepPhones(i) { return Object.entries(SequencePlayer.steps(this.seq)[i]?.phones || {}).filter(([, v]) => v?.score).map(([n]) => Number(n)); }

  play(seq) {
    if (!SequencePlayer.steps(seq).length) throw Error('This sequence has no steps.');
    if (this.h.scoreRunner.running) throw Error('A score is already running. End it first.');
    this.reset(); this.seq = seq; this.startedAt = Date.now();
    this.h.log('sequence_start', { title: seq.title, steps: SequencePlayer.steps(seq).length });
    this.go(0);
  }
  go(i) {
    const step = SequencePlayer.steps(this.seq)[i];
    this.step = i; this.waiting = false; this.error = '';
    this.phones = this.stepPhones(i);
    this.h.startStep(step);   // throws with a message the desk shows
    this.busyUntil = Date.now() + 4000;   // give the scores a moment to register
    this.h.log('sequence_step', { title: this.seq.title, step: i + 1 });
    this.h.changed();
  }
  async next() {   // the desk: start the next step now (ending the current one first, if it is still running)
    if (!this.seq) throw Error('No sequence is playing.');
    const steps = SequencePlayer.steps(this.seq);
    if (this.step + 1 >= steps.length) throw Error('This is the last step.');
    this.busyUntil = Date.now() + 60000;   // the tick must not advance as well
    if (this.phones.some((p) => this.h.scoreRunner.runs.has(p))) { this.h.scoreRunner.stop('all', 'moved to the next step'); }
    await this.bridge(this.step + 1);
    this.go(this.step + 1);
  }
  async bridge(i) {
    const line = SequencePlayer.steps(this.seq)[i - 1]?.bridge;
    if (!line) return;
    const ps = [...new Set([...this.phones, ...this.stepPhones(i)])];
    for (const p of ps) this.h.say(p, line);
    await new Promise((r) => setTimeout(r, Math.min(12000, 1500 + line.length * 70)));
  }
  end() {   // gracefully: everything goes to its ending, and no further step starts
    if (!this.seq && !this.h.scoreRunner.running) throw Error('Nothing is running.');
    this.ending = true; this.h.scoreRunner.end('all'); this.h.log('sequence_end_requested', { title: this.seq?.title });
    this.h.changed();
  }
  stop() { this.h.scoreRunner.stop('all', 'stopped from the desk'); if (this.seq) this.h.log('sequence_stopped', { title: this.seq.title, step: this.step + 1 }); this.reset(); this.h.changed(); }

  async tick() {
    if (!this.seq || this.waiting || Date.now() < this.busyUntil) return;
    if (this.phones.some((p) => this.h.scoreRunner.runs.has(p))) return;   // the step is still going
    const steps = SequencePlayer.steps(this.seq), nxt = this.step + 1;
    if (this.ending || nxt >= steps.length) { this.h.log('sequence_end', { title: this.seq.title, steps: nxt, ended: this.ending ? 'early' : 'complete' }); this.reset(); this.h.changed(); return; }
    if ((steps[this.step]?.then || 'auto') === 'desk') { this.waiting = true; this.h.changed(); return; }
    this.busyUntil = Date.now() + 60000;
    try { await this.bridge(nxt); this.go(nxt); } catch (e) { this.error = e.message; this.waiting = true; this.h.log('sequence_error', { message: e.message }); this.h.changed(); }
  }
  status() {
    if (!this.seq) return { playing: false };
    const steps = SequencePlayer.steps(this.seq), title = (s) => [...new Set(Object.values(s.phones || {}).filter((v) => v?.score).map((v) => v.score))].join(' + ');
    return { playing: true, id: this.seq.id, title: this.seq.title, step: this.step + 1, steps: steps.length, waiting: this.waiting, ending: this.ending, error: this.error,
      stepScores: steps.map(title), then: steps[this.step]?.then || 'auto', notes: this.seq.notes || '' };
  }
}
module.exports = { SequencePlayer };
