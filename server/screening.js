// Screening a past performance on a gallery screen, with visitors' phones playing each performer's sound in step.
// The desk picks a recorded session; prepare() makes one small mono sound file per performer (their voice and what
// they heard, from catalogue/mixes or the raw tracks) in recordings/<session>/listen/phoneN.m4a. The screen page
// (/screening) plays the video and reports its position about once a second; each report goes to the relay as
// {type:'screen', ...}, and visitors' phones download the files they choose and follow that position.
// Only the session being screened has its sound files served publicly (/signup/listen/audio/<session>/phoneN.m4a).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { label, COLOURS } = require('./listen');

const FILE = /^phone(\d+)\.m4a$/;

class Screening {
  // dirOf(name) → the session folder or null. send(json string) → to the relay. ffmpeg: path to ffmpeg.
  constructor({ settings = {}, save = () => {}, dirOf, send = () => {}, log = () => {}, ffmpeg = 'ffmpeg', videoOf = null }) {
    this.videoOf = videoOf;   // (dir, camera) → [{offset, duration, hls}] for watching from outside the gallery
    this.cfg = { session: null, camera: null, on: false, ...settings };
    this.save = save; this.dirOf = dirOf; this.send = send; this.log = log; this.ffmpeg = ffmpeg;
    this.pos = null;          // { t, playing, at } from the screen
    this.making = null;       // { session, done, total, error }
  }
  info(name = this.cfg.session) {
    const dir = name && this.dirOf(name); if (!dir) return null;
    let s = {}; try { s = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')); } catch { return null; }
    const start = Date.parse(s.start_iso), end = Date.parse(s.end_iso || '') || 0;
    let duration = end ? (end - start) / 1000 : 0;
    for (const v of s.video || []) duration = Math.max(duration, (+v.offset || 0) + (+v.duration || 0));
    const people = (s.participants || []).filter((p) => p.phone).map((p) => {
      const file = path.join(dir, 'listen', `phone${p.phone}.m4a`);
      return { id: p.phone, label: label(p.phone), colour: COLOURS[(p.phone - 1) % COLOURS.length], name: p.name || '', ready: fs.existsSync(file) };
    });
    const cameras = [...new Set((s.video || []).map((v) => v.name))];
    return { name, title: s.title || '', duration, people, cameras, video: s.video || [], dir };
  }
  // Make the per-performer sound files for one session (skips ones already made).
  async prepare(name) {
    const i = this.info(name); if (!i) throw Error('No such session.');
    if (this.making && this.making.done < this.making.total && !this.making.error) throw Error('Already preparing sound for ' + this.making.session + '.');
    const todo = i.people.filter((p) => !p.ready);
    this.making = { session: name, done: 0, total: todo.length, error: null };
    fs.mkdirSync(path.join(i.dir, 'listen'), { recursive: true });
    for (const p of todo) {
      const mix = path.join(i.dir, 'catalogue', 'mixes', `phone${p.id}-conversation.wav`);
      const mic = path.join(i.dir, 'audio', `phone${p.id}-mic.wav`), ear = path.join(i.dir, 'audio', `phone${p.id}-heard.wav`);
      const out = path.join(i.dir, 'listen', `phone${p.id}.m4a`), tmp = out + '.part.m4a';
      let args;
      if (fs.existsSync(mix)) args = ['-i', mix, '-af', 'pan=mono|c0=0.8*c0+0.8*c1'];
      else if (fs.existsSync(mic) && fs.existsSync(ear)) args = ['-i', mic, '-i', ear, '-filter_complex', 'amix=inputs=2:duration=longest:normalize=0'];
      else if (fs.existsSync(mic) || fs.existsSync(ear)) args = ['-i', fs.existsSync(mic) ? mic : ear];
      else { this.making.done++; continue; }
      try {
        await new Promise((ok, bad) => {
          const f = spawn(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args, '-ac', '1', '-ar', '24000', '-c:a', 'aac', '-b:a', '48k', '-movflags', '+faststart', tmp]);
          let err = ''; f.stderr.on('data', (d) => { err += d; }); f.on('error', bad);
          f.on('close', (c) => (c === 0 ? ok() : bad(Error(err.trim().split('\n').pop() || 'ffmpeg failed'))));
        });
        fs.renameSync(tmp, out);
      } catch (e) { this.making.error = `Phone ${p.id}: ${e.message}`; try { fs.unlinkSync(tmp); } catch {} this.log('screening_prepare_failed', { session: name, phone: p.id }); return; }
      this.making.done++;
    }
    this.log('screening_prepared', { session: name });
  }
  set({ session, camera, on } = {}) {
    if (session !== undefined) { if (session && (String(session).startsWith('_') || !this.info(session))) throw Error('No such session.'); this.cfg.session = session || null; this.pos = null; if (!session) this.cfg.on = false; }
    if (camera !== undefined) this.cfg.camera = camera || null;
    if (typeof on === 'boolean') { if (on && !this.cfg.session) throw Error('Choose a recording first.'); this.cfg.on = on; }
    this.save({ ...this.cfg }); this.push();
  }
  // From the screen page, about once a second.
  position({ t, playing }) {
    if (!Number.isFinite(+t)) return;
    this.pos = { t: +t, playing: !!playing, at: Date.now() }; this.push();
  }
  live() { return !!(this.cfg.on && this.cfg.session && this.pos && Date.now() - this.pos.at < 5000); }
  message() {
    const i = this.live() && this.info();
    if (!i) return { type: 'screen', live: false, feeds: [] };
    const t = this.pos.t + (this.pos.playing ? (Date.now() - this.pos.at) / 1000 : 0);
    return { type: 'screen', live: true, session: i.name, title: i.title, duration: i.duration, t: Math.round(t * 1000) / 1000, playing: this.pos.playing,
      video: this.videoOf ? this.videoOf(i.dir, this.cfg.camera && i.cameras.includes(this.cfg.camera) ? this.cfg.camera : i.cameras[0]) : null,
      feeds: i.people.filter((p) => p.ready).map((p) => ({ id: p.id, label: p.label, colour: p.colour, url: `/signup/listen/audio/${encodeURIComponent(i.name)}/phone${p.id}.m4a` })) };
  }
  push() { this.send(JSON.stringify(this.message())); }
  // The public sound file, only for the session being screened.
  file(session, name) {
    if (!this.cfg.session || session !== this.cfg.session || !FILE.test(name)) return null;
    const dir = this.dirOf(session); const f = dir && path.join(dir, 'listen', name);
    return f && fs.existsSync(f) ? f : null;
  }
  view() {
    const i = this.info();
    return { ...this.cfg, live: this.live(), position: this.pos, making: this.making,
      info: i && { name: i.name, title: i.title, duration: i.duration, people: i.people, cameras: i.cameras } };
  }
}

module.exports = { Screening };
