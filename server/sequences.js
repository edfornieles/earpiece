// Sequences: the performative set-ups the team develops on the Scores page, ready to load into the live desk.
// A sequence is a name, notes for the team (instructions, what the participants are told, care, anything), and a
// setting for each phone: which automatic score it runs (or none), with that score's settings and the voice.
// Stored in sequences.json next to this file (not in git): { sequences: [ { id, title, notes, phones: { "1": {...} | null }, updated } ] }.
const fs = require('fs');
const crypto = require('crypto');

class SequenceStore {
  constructor(file) { this.file = file; this.data = { sequences: [] }; try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {} this.data.sequences ||= []; }
  write() { const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2)); fs.renameSync(tmp, this.file); }
  list() { return this.data.sequences.slice().sort((a, b) => a.title.localeCompare(b.title)); }
  get(id) { return this.data.sequences.find((s) => s.id === id) || null; }
  // phones: { "1": { score, params, voice } | null }; checked against the scores and voices that exist.
  save(input, { scores, voices }) {
    const title = String(input.title || '').trim().slice(0, 120); if (!title) throw Error('Give the sequence a name.');
    const phones = {};
    for (const [k, v] of Object.entries(input.phones || {})) {
      const n = Number(k); if (!(n >= 1 && n <= 16)) continue;
      if (!v || !v.score) { phones[n] = null; continue; }
      const sc = scores.find((s) => s.id === v.score); if (!sc) throw Error(`Phone ${n}: no such score.`);
      const params = {};
      for (const p of sc.params) { const want = v.params?.[p.key]; const ok = p.options.find((o) => String(o.value) === String(want)); params[p.key] = ok ? ok.value : p.default; }
      phones[n] = { score: sc.id, params, voice: voices.includes(v.voice) ? v.voice : '', ...(sc.roles?.some((r) => r.key === v.role) ? { role: v.role } : {}) };
    }
    const now = new Date().toISOString(), old = input.id ? this.get(input.id) : null;
    const seq = { id: old?.id || crypto.randomUUID(), title, notes: String(input.notes || '').slice(0, 20000), phones, created: old?.created || now, updated: now };
    if (old) Object.assign(old, seq); else this.data.sequences.push(seq);
    this.write(); return seq;
  }
  remove(id) { const s = this.get(id); if (!s) throw Error('That sequence no longer exists.'); this.data.sequences = this.data.sequences.filter((x) => x !== s); this.write(); return s; }
}
module.exports = { SequenceStore };
