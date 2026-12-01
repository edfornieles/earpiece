// "Explain" on the sign-up's Safety page: Mother's voice explains one principle, for anyone who would like it
// spoken rather than read. One-way (no microphone). Made once with Gemini text-to-speech, in the same voice as the
// sign-up conversation, and kept as a WAV file in cache/signup-explain/ (it is not personal data).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// What Mother says for each principle (ids match PRINCIPLES in signup-voice.js). Edit freely; changed words make a new file.
const EXPLAIN = {
  cut: 'Cut. If at any point you want everything to stop, say "cut", out loud. Or just take the earpiece out. Everything stops for you, straight away. You don\'t need to give a reason, and nobody will ask you for one. And if you hear someone else say "cut", stop what you\'re doing with them too.',
  break: 'Break. This is for when you want to carry on, but not quite like this. Say "break", and things keep going, but gentler, or Mother moves you on to something else. If you hear someone else say "break", ease off with them.',
  ok: 'OK. This one is a hand sign, not a word: a circle made with your thumb and finger, the OK sign. Show it to the people around you, and it tells them, without words, that what\'s happening is fine with you.',
  debrief: 'Debrief. After you take part, you\'ll talk with the team about how it was. Sometimes these things land later, a day or a week after. So you can get in touch with us any time, about anything.',
  responsible: 'And last: you are responsible for yourself. Mother isn\'t another reality where your choices are taken away from you. You\'re still you. Whatever the voice in your ear asks, you decide what you do, and you are still responsible for your actions, and for how they affect the people around you.',
};
// A little faster than the voice speaks naturally (pitch unchanged). Speed is set here, never in words to the voice: it reads them out.
const TEMPO = Number(process.env.SIGNUP_EXPLAIN_TEMPO || 1.15);
const MODELS = () => [process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts', 'gemini-3.1-flash-tts-preview'];

// From raw speech (WAV or MP3) to the MP3 people hear. The words start at full level from the very first instant, which
// clicks in a speaker as playback starts: so a fifth of a second of silence first, and a very short fade-in. A little faster.
// Returns false if ffmpeg is missing.
function finish(src, out) {
  const r = require('child_process').spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', src, '-ac', '1',
    '-af', `afade=t=in:d=0.015,atempo=${TEMPO},adelay=200:all=1,afade=t=out:st=0:d=0:silence=1`.replace(',afade=t=out:st=0:d=0:silence=1', ''), '-b:a', '64k', out + '.tmp.mp3']);
  if (r.status !== 0) return false;
  fs.renameSync(out + '.tmp.mp3', out); return true;
}
function wav(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

class SignupExplain {
  constructor({ root, key = () => process.env.GEMINI_API_KEY, fetchFn = fetch, log = () => {} }) {
    Object.assign(this, { key, fetchFn, log });
    this.dir = path.join(root, 'cache', 'signup-explain');
    this.making = new Map();
  }
  voice() { return process.env.GEMINI_SIGNUP_VOICE || process.env.GEMINI_LIVE_VOICE || 'Kore'; }
  version(id) { return crypto.createHash('sha256').update(`v5|${TEMPO}|` + this.voice() + EXPLAIN[id]).digest('hex').slice(0, 10); }   // changes whenever the words or speed change
  file(id) { return path.join(this.dir, `${id}-${this.version(id)}.mp3`); }
  // The WAV for one principle: from the cache, or made now (several people asking at once share one request).
  async audio(id) {
    if (!EXPLAIN[id]) throw Error('No such principle.');
    const f = this.file(id);
    if (fs.existsSync(f)) return f;
    if (fs.existsSync(f.replace(/\.mp3$/, '.wav'))) return f.replace(/\.mp3$/, '.wav');
    if (!this.key()) throw Error('Spoken explanations are not switched on.');
    if (!this.making.has(f)) this.making.set(f, this.make(id, f).finally(() => this.making.delete(f)));
    return this.making.get(f);
  }
  async make(id, f) {
    let last = null;
    for (const model of MODELS()) {
      try {
        const r = await this.fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(this.key())}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(60000),
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: EXPLAIN[id] }] }],   // just the words: any instruction here gets read out
            generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice() } } } } }),
        });
        const d = await r.json();
        if (!r.ok) throw Error(d.error?.message || `Gemini ${r.status}`);
        const part = d.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
        if (!part) throw Error('No audio came back.');
        const rate = Number((part.inlineData.mimeType || '').match(/rate=(\d+)/)?.[1]) || 24000;
        fs.mkdirSync(this.dir, { recursive: true });
        const w = f.replace(/\.mp3$/, '.wav');
        fs.writeFileSync(w, wav(Buffer.from(part.inlineData.data, 'base64'), rate));
        // cleaned and small enough for mobile data; the WAV is used if ffmpeg is missing
        if (finish(w, f)) fs.rmSync(w, { force: true }); else return w;
        this.log('signup_explain_made', { principle: id, model });
        return f;
      } catch (e) { last = e; }
    }
    throw last;
  }
  // Make them all ahead of time, so the first person to press Explain doesn't wait.
  async prepare() { for (const id of Object.keys(EXPLAIN)) { try { await this.audio(id); } catch (e) { this.log('signup_explain_failed', { principle: id, error: e.message }); } } }
}

module.exports = { SignupExplain, EXPLAIN, TEMPO, finish };
