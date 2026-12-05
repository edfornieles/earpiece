// Video for people watching from outside the gallery, through Cloudflare Stream.
// Live: one chosen network camera is copied (no re-encoding) to a Stream live input; viewers get HLS from Cloudflare.
// Recorded: the screened session's camera files (the catalogue's lighter copies) are uploaded once; the visitor page
// plays them in step with the gallery screen, like the sound.
// Needs in server/.env (Ed adds these; never printed): CF_ACCOUNT_ID, CF_STREAM_TOKEN (API token with Stream:Edit),
// and optionally CF_STREAM_CUSTOMER (the "customer-xxxx" code from the Stream dashboard; otherwise learnt from an upload).
// The live input's stream key is kept in .settings.json (not in git).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const API = 'https://api.cloudflare.com/client/v4/accounts/';

class Stream {
  constructor({ env = process.env, settings = {}, save = () => {}, log = () => {}, fetchFn = fetch, spawnFn = spawn }) {
    this.account = env.CF_ACCOUNT_ID; this.token = env.CF_STREAM_TOKEN;
    this.cfg = { live: null, camera: null, on: false, customer: null, ...settings };
    // Accepts the code, "customer-<code>" or the whole subdomain, as copied from the Stream page.
    if (env.CF_STREAM_CUSTOMER) this.cfg.customer = String(env.CF_STREAM_CUSTOMER).trim().replace(/^https?:\/\//, '').replace(/^customer-/, '').replace(/\..*$/, '');
    this.save = save; this.log = log; this.fetch = fetchFn; this.spawn = spawnFn;
    this.proc = null; this.err = ''; this.uploading = null; this.restartTimer = null;
  }
  ready() { return !!(this.account && this.token); }
  async api(p, opts = {}) {
    const r = await this.fetch(API + this.account + '/stream' + p, { ...opts, headers: { authorization: 'Bearer ' + this.token, ...(opts.headers || {}) } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.success === false) throw Error((d.errors && d.errors[0] && d.errors[0].message) || `Cloudflare Stream answered ${r.status}`);
    return d.result;
  }
  learnCustomer(url) {
    const m = String(url || '').match(/customer-([a-z0-9]+)\.cloudflarestream\.com/);
    if (m && m[1] !== this.cfg.customer) { this.cfg.customer = m[1]; this.save(this.stored()); }
  }
  stored() { return { ...this.cfg }; }
  async liveInput() {
    if (this.cfg.live) return this.cfg.live;
    const r = await this.api('/live_inputs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ meta: { name: 'Mother gallery' }, recording: { mode: 'off' } }) });
    this.cfg.live = { uid: r.uid, url: r.rtmps.url, key: r.rtmps.streamKey };
    this.save(this.stored()); this.log('stream_live_input_made');
    return this.cfg.live;
  }
  hls(uid) { return this.cfg.customer && uid ? `https://customer-${this.cfg.customer}.cloudflarestream.com/${uid}/manifest/video.m3u8` : null; }
  // Live: copy a camera to Stream. camUrl: an rtsp:// address (network cameras only; the Mac's own camera is busy recording).
  async startLive(camId, camUrl) {
    if (!this.ready()) throw Error('Cloudflare Stream is not set up yet (CF_ACCOUNT_ID and CF_STREAM_TOKEN in server/.env).');
    if (!/^rtsps?:\/\//.test(String(camUrl || ''))) throw Error('Only the network cameras can be sent out live.');
    const L = await this.liveInput();
    this.stopLive(true);
    this.cfg.on = true; this.cfg.camera = camId; this.save(this.stored());
    const run = () => {
      const p = this.spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', camUrl,
        '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
        '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '32k', '-f', 'flv', L.url.replace(/\/?$/, '/') + L.key]);
      this.proc = p; this.err = '';
      p.stderr && p.stderr.on('data', (d) => { this.err = (this.err + d).slice(-500).replace(L.key, '…'); });
      p.on('close', () => {
        if (this.proc !== p) return; this.proc = null;
        if (this.cfg.on) { this.log('stream_live_restart', {}); this.restartTimer = setTimeout(run, 5000); }   // camera or network blip
      });
      p.on('error', () => {});
    };
    run(); this.log('stream_live_on', { camera: camId });
  }
  stopLive(quiet) {
    clearTimeout(this.restartTimer);
    if (!quiet) { this.cfg.on = false; this.save(this.stored()); this.log('stream_live_off', {}); }
    const p = this.proc; this.proc = null; if (p) try { p.kill('SIGINT'); } catch {}
  }
  liveUrl() { return this.cfg.on && this.proc && this.cfg.live ? this.hls(this.cfg.live.uid) : null; }
  // Recorded: upload one camera's files of a session (lighter copies when there are), once. Kept in listen/video.json.
  videoFile(dir) { return path.join(dir, 'listen', 'video.json'); }
  uploaded(dir, camera) {
    try { const v = JSON.parse(fs.readFileSync(this.videoFile(dir), 'utf8')); return v.camera === camera ? v : null; } catch { return null; }
  }
  async upload(name, dir, camera, video) {
    if (!this.ready()) throw Error('Cloudflare Stream is not set up yet (CF_ACCOUNT_ID and CF_STREAM_TOKEN in server/.env).');
    if (this.uploading && !this.uploading.error && this.uploading.done < this.uploading.total) throw Error('Already uploading.');
    const segs = video.filter((v) => v.name === camera).sort((a, b) => (+a.offset || 0) - (+b.offset || 0));
    if (!segs.length) throw Error('That camera has no video in this recording.');
    this.uploading = { session: name, camera, done: 0, total: segs.length, error: null };
    const out = [];
    try {
      for (const g of segs) {
        const proxy = path.join(dir, g.file.replace(/^video\//, 'catalogue/proxies/'));
        const file = fs.existsSync(proxy) ? proxy : path.join(dir, g.file);
        if (fs.statSync(file).size > 190e6) throw Error(`${path.basename(file)} is over 190 MB; make the catalogue's lighter copies first.`);
        const form = new FormData();
        form.append('file', await fs.openAsBlob(file, { type: 'video/mp4' }), path.basename(file));
        const r = await this.api('', { method: 'POST', body: form });
        this.learnCustomer(r.playback && r.playback.hls);
        out.push({ offset: +g.offset || 0, duration: +g.duration || 0, uid: r.uid });
        this.uploading.done++;
      }
    } catch (e) { this.uploading.error = e.message; this.log('stream_upload_failed', { session: name }); throw e; }
    fs.mkdirSync(path.dirname(this.videoFile(dir)), { recursive: true });
    fs.writeFileSync(this.videoFile(dir), JSON.stringify({ camera, segs: out }, null, 2));
    this.log('stream_uploaded', { session: name, camera });
  }
  // For the screen message: the uploaded video of the screened camera, with playable addresses.
  screenVideo(dir, camera) {
    const v = dir && camera && this.uploaded(dir, camera);
    if (!v || !this.cfg.customer) return null;
    return v.segs.map((g) => ({ offset: g.offset, duration: g.duration, hls: this.hls(g.uid) }));
  }
  view() {
    return { ready: this.ready(), on: this.cfg.on, camera: this.cfg.camera, running: !!this.proc, liveUrl: this.liveUrl(), customer: !!this.cfg.customer,
      error: this.err ? this.err.trim().split('\n').pop() : null, uploading: this.uploading };
  }
}

module.exports = { Stream };
