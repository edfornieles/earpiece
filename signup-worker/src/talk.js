// The spoken sign-up conversation with Mother, on Cloudflare: one Durable Object per person (their link), holding
// the browser's websocket and the Gemini Live voice (the Mac's gemini-live-agent.js, unchanged). Same behaviour as
// the Mac's signup-voice.js attach(): the guide, the two parts, safety ticks, a check-in after a long silence,
// microphone diagnostics. When it ends, the transcript goes to the Mac as a 'conversation' event, where it is
// saved and summarised into their profile.
import { DurableObject } from 'cloudflare:workers';
import { GeminiLiveAgent } from '../../server/gemini-live-agent.js';
import { MAX_MINUTES, MAX_PER_DAY, MAX_AT_ONCE, PARTS, PRINCIPLES, LIMITS, FUNCTIONS, stripComments, instructionsFor } from '../../server/signup-prompt.js';

const now = () => new Date().toISOString();
async function cfg(env, key, fallback = null) { const r = await env.DB.prepare('SELECT value FROM config WHERE key = ?').bind(key).first(); return r ? JSON.parse(r.value) : fallback; }
async function person(env, token) { const r = await env.DB.prepare('SELECT data FROM people WHERE token = ?').bind(token).first(); return r ? JSON.parse(r.data) : null; }
const savePerson = (env, p) => env.DB.prepare('UPDATE people SET data = ?, updated = ? WHERE token = ?').bind(JSON.stringify(p), now(), p.token);
const event = (env, token, type, data) => env.DB.prepare('INSERT INTO events (token, type, data, at) VALUES (?, ?, ?, ?)').bind(token, type, JSON.stringify(data), now());

export class Talk extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // A conversation cut off by a restart of this object: hand on what was said, so nothing is lost.
    ctx.blockConcurrencyWhile(async () => {
      const left = await ctx.storage.get('current');
      if (left) { await env.DB.batch([event(env, left.token, 'conversation', { ...left, ended: now(), reason: left.reason || 'connection lost' }), env.DB.prepare('DELETE FROM live WHERE token = ?').bind(left.token)]); await ctx.storage.delete('current'); }
    });
  }

  async refusal(p) {
    if (!this.env.GEMINI_API_KEY) return 'The spoken conversation is not switched on yet. The studio will be in touch.';
    if (!p) return 'This link is not valid. Please sign up again.';
    const today = now().slice(0, 10), mine = Math.max(p.talksOn === today ? p.talksToday || 0 : 0, p.macTalksOn === today ? p.macTalksToday || 0 : 0);   // online ones also reach the Mac's count
    if (mine >= MAX_PER_DAY) return 'You have talked with Mother several times today. Please try again tomorrow.';
    const live = await this.env.DB.prepare('SELECT COUNT(*) AS n FROM live WHERE at > ? AND token != ?').bind(Date.now() - (MAX_MINUTES + 5) * 60e3, p.token).first();
    if ((live?.n || 0) >= MAX_AT_ONCE) return 'Mother is talking with other people right now. Please try again in a few minutes.';
    return null;
  }

  async fetch(request) {
    const env = this.env, token = new URL(request.url).searchParams.get('t') || '';
    const pair = new WebSocketPair(), client = pair[0], ws = pair[1];
    ws.accept();
    const send = (o) => { try { ws.send(typeof o === 'string' || o instanceof Uint8Array || o instanceof ArrayBuffer ? o : JSON.stringify(o)); } catch {} };
    const p = await person(env, token), why = await this.refusal(p);
    if (why) { send({ type: 'error', text: why }); ws.close(1000, 'refused'); return new Response(null, { status: 101, webSocket: client }); }
    const [guide, brief, consent, voice, model] = await Promise.all([cfg(env, 'guide', ''), cfg(env, 'brief', ''), cfg(env, 'consent', { text: '' }), cfg(env, 'voice', 'Kore'), cfg(env, 'model', null)]);
    const today = now().slice(0, 10);
    p.talksToday = (p.talksOn === today ? p.talksToday || 0 : 0) + 1; p.talksOn = today;
    await env.DB.batch([savePerson(env, p), env.DB.prepare('INSERT INTO live (token, at) VALUES (?, ?) ON CONFLICT(token) DO UPDATE SET at = excluded.at').bind(token, Date.now())]);

    const started = new Date(), transcript = [], parts = [];
    const mic = { client: null, chunks: 0, loud: 0, lastAt: 0, maxGap: 0, reports: [], events: [] };
    const micSummary = () => ({ client: mic.client, secondsReceived: Math.round(mic.chunks / 50), secondsWithSound: Math.round(mic.loud / 50), longestGapSeconds: Math.round(mic.maxGap / 100) / 10, events: mic.events, reports: mic.reports });
    const t = () => Math.round((Date.now() - started) / 100) / 10;
    const keep = () => this.ctx.storage.put('current', { token, started: started.toISOString(), finished, parts, transcript, mic: micSummary(), online: true });
    let done = false, finished = false, agent = null, quietT = 0, quietAsked = 0;
    const notes = [];
    const flush = () => {
      if (!agent?.ready || !notes.length) return;
      if (agent.responding || agent.busy || agent.talking) { clearTimeout(flush.t); flush.t = setTimeout(flush, 1000); return; }
      agent.respond('page', notes.splice(0).join('\n'));
    };
    const tell = (text) => { notes.push(text); flush(); };
    const listenForQuiet = () => { clearTimeout(quietT); if (done || quietAsked >= 2) return;
      quietT = setTimeout(() => { if (done || !agent?.ready || agent.responding || agent.busy || agent.talking) return listenForQuiet();
        quietAsked++; send({ type: 'quiet' }); transcript.push({ who: 'page', text: 'Mother heard nothing for 25 seconds', t: t() });
        agent.respond('quiet', "[You have heard nothing from them for about 25 seconds. In one short sentence, check they are still there, and say that if they are talking and you can't hear them, their microphone may have stopped: there is a Restart button on their screen.]"); }, 25000); };
    const end = async (reason) => {
      if (done) return; done = true; clearTimeout(cap); clearTimeout(quietT);
      try { agent?.close(); } catch {}
      try { ws.close(1000, 'end'); } catch {}
      const q = await person(env, token) || p; q.talked = true; q.finished = q.finished || finished;
      await env.DB.batch([
        event(env, token, 'conversation', { started: started.toISOString(), ended: now(), reason, finished, parts, transcript, mic: micSummary(), online: true }),
        savePerson(env, q), env.DB.prepare('DELETE FROM live WHERE token = ?').bind(token)]);
      await this.ctx.storage.delete('current');
    };
    const cap = setTimeout(() => { send({ type: 'error', text: 'That is the time we have today. Thank you.' }); end('time limit'); }, MAX_MINUTES * 60e3);

    agent = new GeminiLiveAgent({ key: env.GEMINI_API_KEY, model: model || undefined, voice,
      instructions: instructionsFor({ guide, brief, consent: consent.text || '' }, { ...p, conversation: p.summary ? { summary: p.summary } : null }),
      hooks: {
        functions: FUNCTIONS,
        audio: (pcm) => send(pcm),
        speechStarted: () => send({ type: 'flush' }),
        responseDone: () => { send({ type: 'idle' }); if (finished) setTimeout(() => end('finished'), 4000); else { setTimeout(flush, 300); listenForQuiet(); } },
        heard: (text) => { clearTimeout(quietT); transcript.push({ who: 'person', text, t: t() }); send({ type: 'caption', who: 'you', text }); keep(); },
        said: (text) => { transcript.push({ who: 'mother', text, t: t() }); send({ type: 'caption', who: 'mother', text }); keep(); },
        canSpeak: () => !done,
        call: (name, args) => {
          if (name === 'move_to_part' && PARTS.includes(args.part)) { parts.push({ part: args.part, t: t() }); send({ type: 'part', part: args.part }); return { ok: true }; }
          if (name === 'finish') { finished = true; send({ type: 'finished' }); return { ok: true }; }
          return { error: 'unknown function' };
        },
        fallback: () => { send({ type: 'error', text: 'The connection to Mother dropped. Please try again.' }); end('error'); },
        log: () => {},
      } });
    agent.onReady = () => { send({ type: 'ready' }); agent.respond('start', '[They have just read and ticked the safety principles, and pressed Start. They are listening. Begin.]'); };

    const safety = async (patch, ev) => {
      const q = await person(env, token); if (!q) return;
      q.safety ||= { principles: {}, limits: {}, allergies: '' };
      if (patch.principle) q.safety.principles = { ...(q.safety.principles || {}), [patch.principle]: now() };
      if (patch.limits) { q.safety.limits = patch.limits; q.safety.allergies = patch.allergies || ''; q.safety.limitsAt = now(); }
      await env.DB.batch([savePerson(env, q), event(env, token, 'safety', ev)]);
      return q;
    };
    ws.addEventListener('message', async (e) => {
      if (typeof e.data !== 'string') {
        const raw = typeof e.data?.arrayBuffer === 'function' ? await e.data.arrayBuffer() : e.data;   // an ArrayBuffer (or a Blob)
        const buf = new Uint8Array(raw); if (!buf.length || buf.length > 48000) return;
        agent.append(buf);
        const ms = Date.now(); if (mic.lastAt) mic.maxGap = Math.max(mic.maxGap, ms - mic.lastAt); mic.lastAt = ms;
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), n = Math.floor(buf.length / 2); mic.chunks += n / 480;
        let sum = 0, k = 0; for (let i = 0; i < n; i += 4, k++) { const v = dv.getInt16(i * 2, true) / 32768; sum += v * v; }
        if (k && Math.sqrt(sum / k) > 0.02) mic.loud += n / 480;
        return;
      }
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'end') end('ended by them');
      if (m.type === 'hello') mic.client = { ua: String(m.ua || '').slice(0, 200), rate: Number(m.rate) || null };
      if (m.type === 'mic' && mic.reports.length < 400) mic.reports.push({ t: t(), peak: Number(m.peak) || 0, loud: Number(m.loud) || 0, ctx: String(m.ctx || '').slice(0, 20), track: String(m.track || '').slice(0, 40), hidden: !!m.hidden });
      if (m.type === 'micEvent' && mic.events.length < 100) mic.events.push({ t: t(), what: String(m.what || '').slice(0, 60) });
      if (m.type === 'safetyDone') { transcript.push({ who: 'page', text: 'Finished the safety page', t: t() }); tell('[They have ticked every principle and pressed Next. Move on to the project.]'); }
      if (m.type === 'ticked' && PRINCIPLES.some((x) => x.id === m.id)) {
        const q = await safety({ principle: m.id }, { principle: m.id }), x = PRINCIPLES.find((y) => y.id === m.id), left = PRINCIPLES.filter((y) => !q?.safety?.principles?.[y.id]).map((y) => y.title);
        transcript.push({ who: 'page', text: `Ticked: ${x.title}`, t: t() });
        tell(`[They ticked that they understand "${x.title}".${left.length ? ' Still to explain and tick: ' + left.join(', ') + '.' : ' All the principles are ticked.'}]`);
      }
      if (m.type === 'limits' && m.limits && typeof m.limits === 'object') {
        const limits = {}; for (const x of LIMITS) if (['yes', 'ask', 'no'].includes(m.limits[x.id])) limits[x.id] = m.limits[x.id];
        const allergies = String(m.allergies || '').slice(0, 300).trim();
        await safety({ limits, allergies }, { limits, allergies });
        const list = (v) => LIMITS.filter((x) => limits[x.id] === v).map((x) => x.label.toLowerCase());
        const said = `No: ${list('no').join('; ') || 'nothing'}. Ask first: ${list('ask').join('; ') || 'nothing'}. Food allergies: ${allergies || 'none given'}.`;
        transcript.push({ who: 'page', text: 'Limits: ' + said, t: t() });
        tell(`[They pressed Done on their limits. ${said} Everything else is yes.]`);
      }
    });
    ws.addEventListener('close', () => end('closed'));
    ws.addEventListener('error', () => end('connection error'));
    keep();
    agent.open();
    return new Response(null, { status: 101, webSocket: client });
  }
}
