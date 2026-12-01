// The spoken sign-up conversation (mother.edfornieles.com/signup/): after someone has signed the consent form and
// taken their photos, they talk with Mother through their own phone or computer: who they are, the project, safety.
// Runs on Gemini Live (gemini-live-agent.js). The browser streams its microphone as 24 kHz 16-bit PCM over a
// websocket and plays back what comes the other way.
//
// Each conversation is saved in participants/signups/<signup id>/conversation-<time>.json (the transcript), and a
// short summary (answers, boundaries, access needs, follow-ups for the team) is stored with their sign-up.
// The guide Mother follows is signup-conversation.md, or the draft signup-conversation.example.md.
const fs = require('fs');
const path = require('path');
const { GeminiLiveAgent } = require('./gemini-live-agent');

const MAX_MINUTES = 25, MAX_PER_DAY = 5, MAX_AT_ONCE = 3;
const PARTS = ['project', 'you'];
// The safety principles (Nordic larp mechanics, as in Cel). Mother explains each; it appears on their screen to tick.
const PRINCIPLES = [
  { id: 'cut', title: 'Cut', text: 'Say "cut" out loud, or take the earpiece out, and everything stops for you straight away. No questions asked. If you hear someone else say "cut", stop what you are doing with them too.' },
  { id: 'break', title: 'Break', text: 'Say "break" and things carry on, but gentler, or Mother moves on to something else. If you hear someone else say "break", ease off with them.' },
  { id: 'ok', title: 'OK', text: 'Make the OK sign with your hand (thumb and finger in a circle) to show others, without words, that what is happening is fine with you.' },
  { id: 'debrief', title: 'Debrief', text: 'Afterwards you talk with the team about how it was. Things can land later too, so you can get in touch any time.' },
  { id: 'responsible', title: 'You are responsible for yourself', text: "This isn't another reality where your choices are taken away. You are still you: whatever the voice asks, you decide what you do, and you are responsible for your actions and how they affect the people around you." },
];
// What can happen in the performance (from the scores), for their limits: yes / ask me first / no.
const LIMITS = [
  ['blindfolded', 'Being blindfolded'], ['guide_blind', 'Guiding someone who is blindfolded'],
  ['hands', 'Holding hands with a stranger, leading or being led'], ['hug', 'Hugging'], ['touched', 'Being touched by other participants'],
  ['fed', 'Being fed by someone'], ['feeding', 'Feeding someone'], ['crawl', 'Crawling on the floor'],
  ['raised', 'Standing on a sculpture while others look at you'], ['described', 'Being described out loud by others'],
  ['harsh', 'Mother being harsh or mocking towards you'], ['cue', 'Laughing, crying or dancing on cue'],
  ['still', 'Staying still for a long time'], ['secret', 'Keeping a secret from the others, or misleading them'],
  ['lead', 'Leading or giving instructions to others'], ['personal', 'Mother using what you tell her today during the performance'],
].map(([id, label]) => ({ id, label }));
const stripComments = (s) => s.replace(/<!--[\s\S]*?-->\s*/g, '');

const FUNCTIONS = [
  { name: 'move_to_part', description: 'Call at the start of each part of the conversation.',
    parameters: { type: 'OBJECT', properties: { part: { type: 'STRING', enum: PARTS } }, required: ['part'] } },
  { name: 'finish', description: 'Call once, after saying goodbye at the very end of the conversation.', parameters: { type: 'OBJECT', properties: {} } },
];

const SUMMARY_PROMPT = `You are given the transcript of a sign-up conversation between Mother (the voice of an artwork) and a person who will take part in it.
Mother is a performance in which a voice in an earpiece directs people around a gallery: sometimes alone, sometimes with others (leading or following, being watched, being described, keeping secrets, crawling, being fed, being blindfolded).
The "you" part follows McAdams and Pals' three levels of personality. Write a JSON profile for the studio team, using only what the person actually said. Use null (or an empty list) for anything not covered. Keep values short, in their own terms where possible.
{
  "preferredName": string|null,
  "sketch": "two or three sentences: who this person is, as they came across",
  "summary": "a paragraph of five to seven sentences for the team, in plain words (never mention levels or the names of frameworks), drawing on everything they said: who this person is, what they want, how they relate to authority and being directed, and what might matter in a performance with them. Plain and specific; no flattery, no diagnosis; say where it is uncertain",
  "level1": {
    "planOrImprovise": "plan" | "improvise" | "both" | null,
    "strangers": "first to speak" | "last to speak" | "depends" | null,
    "watchOrWatched": "watch" | "be watched" | "both" | null,
    "leadOrFollow": "lead" | "follow" | "both" | null,
    "toldWhatToDo": "how they finished: when someone tells me what to do, my first feeling is…" | null,
    "othersSay": "how they finished: people who know me well would say I'm…" | null,
    "traits": "one sentence reading their Big Five tendencies from all of the above (outgoing or reserved, open, conscientious, agreeable, calm or anxious); say how sure you are"
  },
  "level2": {
    "strivings": ["what they are trying to do right now"],
    "portraits": { "conformity": 1-5|null, "selfDirection": 1-5|null, "power": 1-5|null, "why": "short reasons they gave" },
    "obeyed": "the time they did as they were told against their will, and why they went along" | null,
    "refused": "the time they refused, and what it cost" | null,
    "reactance": "high" | "medium" | "low" | null,
    "authority": "one sentence: their relationship to authority and instructions",
    "machine": "how they feel about being told what to do by a machine" | null
  },
  "level3": {
    "selfDefiningMemory": string|null,
    "hopedSelf": string|null,
    "fearedSelf": string|null,
    "currentConcern": string|null,
    "shouldHaveAsked": string|null,
    "themes": { "agency": "high"|"some"|"low"|null, "communion": "high"|"some"|"low"|null, "redemption": true|false|null, "contamination": true|false|null }
  },
  "care": { "checkInMore": true|false, "why": "e.g. very compliant or low reactance (may not say cut), distress, doubts" | null },
  "useInPerformance": "yes" | "no" | null,
  "material": ["short facts or images Mother could draw on in a performance (only if useInPerformance is yes; otherwise empty)"],
  "projectQuestions": [string],
  "understanding": "clear" | "partly" | "unclear" | null,
  "understandingNotes": string|null,
  "boundaries": ["each one a clear, complete rule for Mother, e.g. \\"Do not ask them to touch strangers.\\" Fill obvious gaps from context; never invent one"],
  "access": ["body, hearing, sight, mobility or health needs; food allergies"],
  "goAhead": "yes" | "no" | "unsure" | null,
  "followUp": ["anything the studio must act on: unanswered questions, distress, doubts about taking part, a safety principle they did not understand"],
  "complete": true|false
}
Portrait ratings: 1 not at all like them, 2 a little, 3 somewhat, 4 a lot, 5 very much. Reactance: how strongly they push back when told what to do. Agency: are they the one acting in their stories; communion: are their stories about connection with others; redemption: bad turning to good; contamination: good turning bad.
Set care.checkInMore to true if they seem very compliant (high conformity, low reactance), distressed, or unsure about taking part.
If the conversation did not reach the end, set complete to false and add a follow-up saying which parts were not covered.`;

class SignupVoice {
  constructor({ root, signups, registry, key = () => process.env.GEMINI_API_KEY, log = () => {}, Agent = GeminiLiveAgent, fetchFn = fetch, onProfile = () => {} }) {
    Object.assign(this, { root, signups, registry, key, log, Agent, fetchFn, onProfile });
    this.dir = path.join(root, 'participants', 'signups');
    this.live = new Set();
  }
  available() { return !!this.key(); }
  get talking() { return this.live.size; }
  get summarising() { return this.busy || 0; }
  guide() {
    const own = path.join(this.root, 'signup-conversation.md'), draft = path.join(this.root, 'signup-conversation.example.md');
    return stripComments(fs.readFileSync(fs.existsSync(own) ? own : draft, 'utf8')).trim();
  }
  // Ed's brief on the work (project-brief.md), so Mother can talk about it with confidence.
  brief() { try { return stripComments(fs.readFileSync(path.join(this.root, 'project-brief.md'), 'utf8')).trim(); } catch { return ''; } }
  instructions(s) {
    const consent = s.consent?.text || this.registry.consent().text, brief = this.brief();
    return `LANGUAGE: always speak English. Never switch language because of something you hear; speech is often misheard.\n\n${this.guide()}${brief ? `\n\n# What you know about the work\nBelow is Ed's brief on Mother. Use it to talk about the work: answer from it, at the depth the person wants, and never invent beyond it. It was written for a guide talking to the public; in this sign-up conversation three things override it: (1) the person has signed the consent form below, and its description of how the voice works and what is recorded is what applies to them; (2) the safety principles they ticked (listed below) are the confirmed protocol for them, so you can say what cut and break do; (3) you do not perform any of the four Mothers here: you are the welcoming voice of the sign-up. If they ask whether a real AI will direct them: the imagined intelligence is performed by a human control team working with current AI; in practice the voice in their earpiece is sometimes AI software the team uses, and sometimes a person from the team, as the consent form says. You yourself, in this conversation, are AI software.\n\n${brief}` : ''}\n\n# The person you are talking with\nName they signed up with: ${s.name}.` +
      (s.pronouns ? ` Pronouns: ${s.pronouns}.` : '') +
      (s.face != null ? ` Face matching: ${s.face ? 'they agreed to it' : 'they said no to it'}.` : '') +
      `\nThe safety principles they read and ticked on the page: ${PRINCIPLES.filter((p) => s.safety?.principles?.[p.id]).map((p) => `${p.title} (${p.text})`).join(' ') || 'none yet'}` +
      (s.conversation?.summary ? `\nYou have spoken before. What they told you then: ${JSON.stringify(s.conversation.summary)}. Pick up where it left off rather than starting again: welcome them back by name, skip the safety questions, ask whether there's anything they'd like to add or tell you more about, and follow that. Then carry on with any questions from the guide you haven't covered yet.` : '') +
      `\n\n# The consent text they signed (for answering questions accurately)\n${stripComments(consent)}`;
  }
  // Why this person can't start a conversation now, or null.
  refusal(s) {
    if (!this.available()) return 'The spoken conversation is not switched on yet. The studio will be in touch.';
    if (!s) return 'This link is not valid. Please sign up again.';
    const today = new Date().toDateString();
    if ((s.conversations || []).filter((c) => new Date(c.at).toDateString() === today).length >= MAX_PER_DAY) return 'You have talked with Mother several times today. Please try again tomorrow.';
    if (this.live.size >= MAX_AT_ONCE) return 'Mother is talking with other people right now. Please try again in a few minutes.';
    return null;
  }

  // One browser connection. ws: a 'ws' WebSocket. s: the sign-up.
  attach(ws, s) {
    const send = (o) => { if (ws.readyState === 1) ws.send(typeof o === 'string' || Buffer.isBuffer(o) ? o : JSON.stringify(o)); };
    const why = this.refusal(s);
    if (why) { send({ type: 'error', text: why }); return ws.close(); }
    const started = new Date(), transcript = [], parts = [];
    const folder = path.join(this.dir, s.id), file = path.join(folder, `conversation-${started.toISOString().replace(/[:.]/g, '-')}.json`);
    let saveT = 0;
    const saveSoon = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ name: s.name, started, inProgress: true, parts, transcript }, null, 2)); } catch {} }, 1000); };
    let done = false, finished = false, agent = null;
    // What reached us from their microphone (for the studio, when someone says Mother couldn't hear them).
    const mic = { client: null, chunks: 0, loud: 0, lastAt: 0, maxGap: 0, reports: [], events: [] };
    const micSummary = () => ({ client: mic.client, secondsReceived: Math.round(mic.chunks / 50), secondsWithSound: Math.round(mic.loud / 50), longestGapSeconds: Math.round(mic.maxGap / 100) / 10, events: mic.events, reports: mic.reports });
    // Nothing heard from them for a while after Mother finished speaking: ask once (twice at most) if they are there.
    let quietT = 0, quietAsked = 0;
    const listenForQuiet = () => { clearTimeout(quietT); if (done || quietAsked >= 2) return;
      quietT = setTimeout(() => { if (done || !agent?.ready || agent.responding || agent.busy || agent.talking) return listenForQuiet();
        quietAsked++; send({ type: 'quiet' }); transcript.push({ who: 'page', text: 'Mother heard nothing for 25 seconds', t: t() });
        agent.respond('quiet', "[You have heard nothing from them for about 25 seconds. In one short sentence, check they are still there, and say that if they are talking and you can't hear them, their microphone may have stopped: there is a Restart button on their screen.]"); }, 25000); };
    const notes = [];
    const tell = (text) => { notes.push(text); flush(); };
    const flush = () => {
      if (!agent?.ready || !notes.length) return;
      if (agent.responding || agent.busy || agent.talking) { clearTimeout(flush.t); flush.t = setTimeout(flush, 1000); return; }   // try again shortly
      agent.respond('page', notes.splice(0).join('\n'));
    };
    const t = () => Math.round((Date.now() - started) / 100) / 10;
    const end = async (reason) => {
      if (done) return; done = true; clearTimeout(cap); clearTimeout(saveT); clearTimeout(quietT); this.live.delete(agent);
      try { agent?.close(); } catch {}
      const ms = micSummary();
      this.log('signup_talk_end', { who: s.name, reason, seconds: Math.round(t()), finished, micSeconds: ms.secondsReceived, soundSeconds: ms.secondsWithSound, longestMicGap: ms.longestGapSeconds, micEvents: ms.events.map((e) => e.what).slice(0, 10), device: mic.client?.ua?.match(/iPhone|iPad|Android|Macintosh|Windows/)?.[0] || null });
      try { ws.close(); } catch {}
      await this.save(s, { started, ended: new Date(), reason, finished, parts, transcript, mic: micSummary() }, file);
    };
    const cap = setTimeout(() => { send({ type: 'error', text: 'That is the time we have today. Thank you.' }); end('time limit'); }, MAX_MINUTES * 60e3);
    agent = new this.Agent({ key: this.key(), model: process.env.GEMINI_LIVE_MODEL, voice: process.env.GEMINI_SIGNUP_VOICE || process.env.GEMINI_LIVE_VOICE || 'Kore',
      instructions: this.instructions(s),
      hooks: {
        functions: FUNCTIONS,
        audio: (pcm) => send(pcm),
        speechStarted: () => send({ type: 'flush' }),
        responseDone: () => { send({ type: 'idle' }); if (finished) setTimeout(() => end('finished'), 4000); else { setTimeout(flush, 300); listenForQuiet(); } },
        heard: (text) => { clearTimeout(quietT); transcript.push({ who: 'person', text, t: t() }); send({ type: 'caption', who: 'you', text }); saveSoon(); },
        said: (text) => { transcript.push({ who: 'mother', text, t: t() }); send({ type: 'caption', who: 'mother', text }); saveSoon(); },
        canSpeak: () => !done,
        call: (name, args) => {
          if (name === 'move_to_part' && PARTS.includes(args.part)) { parts.push({ part: args.part, t: t() }); send({ type: 'part', part: args.part }); return { ok: true }; }
          if (name === 'finish') { finished = true; send({ type: 'finished' }); return { ok: true }; }
          return { error: 'unknown function' };
        },
        fallback: (message) => { this.log('signup_talk_error', { who: s.name, error: message }); send({ type: 'error', text: 'The connection to Mother dropped. Please try again.' }); end('error: ' + message); },
        log: (type, data) => { if (/error|reconnect|goaway/.test(type)) this.log('signup_' + type, { who: s.name, ...data }); },
      } });
    agent.onReady = () => { send({ type: 'ready' }); agent.respond('start', '[They have just read and ticked the safety principles, and pressed Start. They are listening. Begin.]'); };
    this.live.add(agent);
    this.log('signup_talk_start', { who: s.name });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (!data.length || data.length > 48000) return;
        agent.append(data);
        const now = Date.now(); if (mic.lastAt) mic.maxGap = Math.max(mic.maxGap, now - mic.lastAt); mic.lastAt = now;
        const n = Math.floor(data.length / 2); mic.chunks += n / 480;
        let sum = 0, k = 0; for (let i = 0; i < n; i += 4, k++) { const v = data.readInt16LE(i * 2) / 32768; sum += v * v; }
        if (k && Math.sqrt(sum / k) > 0.02) mic.loud += n / 480;
        return;
      }
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m.type === 'end') end('ended by them');
      if (m.type === 'hello') mic.client = { ua: String(m.ua || '').slice(0, 200), rate: Number(m.rate) || null };
      if (m.type === 'mic' && mic.reports.length < 400) mic.reports.push({ t: t(), peak: Number(m.peak) || 0, loud: Number(m.loud) || 0, ctx: String(m.ctx || '').slice(0, 20), track: String(m.track || '').slice(0, 40), hidden: !!m.hidden });
      if (m.type === 'micEvent' && mic.events.length < 100) mic.events.push({ t: t(), what: String(m.what || '').slice(0, 60) });
      if (m.type === 'safetyDone') { transcript.push({ who: 'page', text: 'Finished the safety page', t: t() }); tell('[They have ticked every principle and pressed Next. Move on to the project.]'); }
      if (m.type === 'ticked' && PRINCIPLES.some((x) => x.id === m.id)) {
        this.signups.setSafety(s.id, { principle: m.id });
        const x = PRINCIPLES.find((y) => y.id === m.id), left = PRINCIPLES.filter((y) => !s.safety?.principles?.[y.id]).map((y) => y.title);
        transcript.push({ who: 'page', text: `Ticked: ${x.title}`, t: t() });
        tell(`[They ticked that they understand "${x.title}".${left.length ? ' Still to explain and tick: ' + left.join(', ') + '.' : ' All the principles are ticked.'}]`);
      }
      if (m.type === 'limits' && m.limits && typeof m.limits === 'object') {
        const limits = {}; for (const x of LIMITS) if (['yes', 'ask', 'no'].includes(m.limits[x.id])) limits[x.id] = m.limits[x.id];
        const allergies = String(m.allergies || '').slice(0, 300).trim();
        this.signups.setSafety(s.id, { limits, allergies });
        const list = (v) => LIMITS.filter((x) => limits[x.id] === v).map((x) => x.label.toLowerCase());
        const said = `No: ${list('no').join('; ') || 'nothing'}. Ask first: ${list('ask').join('; ') || 'nothing'}. Food allergies: ${allergies || 'none given'}.`;
        transcript.push({ who: 'page', text: 'Limits: ' + said, t: t() });
        tell(`[They pressed Done on their limits. ${said} Everything else is yes.]`);
      }
    });
    ws.on('close', () => end('closed'));
    ws.on('error', () => end('connection error'));
    agent.open();
  }

  async save(s, c, file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ name: s.name, ...c }, null, 2));
    if (!c.transcript.some((x) => x.who === 'person')) return;   // nothing said: keep the file, no summary
    const entry = { at: c.started.toISOString(), seconds: Math.round((c.ended - c.started) / 1000), finished: c.finished, file: path.relative(this.root, file) };
    const before = s.conversation?.summary;
    this.signups.setConversation(s.id, entry);
    this.busy = (this.busy || 0) + 1;
    try {
      const summary = await this.summarise(c.transcript, before);
      s.conversations.pop(); this.signups.setConversation(s.id, { ...entry, summary });
      this.log('signup_summary', { who: s.name, boundaries: summary?.boundaries?.length || 0, followUp: summary?.followUp?.length || 0 });
      try { this.onProfile(s); } catch (e) { this.log('signup_profile_failed', { who: s.name, error: e.message }); }
    } catch (e) { this.log('signup_summary_failed', { who: s.name, error: e.message }); }
    finally { this.busy--; }
  }
  async summarise(transcript, before) {
    const text = transcript.map((x) => `${x.who === 'mother' ? 'Mother' : x.who === 'page' ? '[On their screen]' : 'Person'}: ${x.text}`).join('\n');
    const prompt = SUMMARY_PROMPT + (before ? `\n\nAn earlier conversation with them was summarised as follows; merge it with the new one:\n${JSON.stringify(before)}` : '') + `\n\nTranscript:\n${text}`;
    // The free tier is sometimes busy: try a few text models, twice round, before giving up (the transcript is kept anyway).
    const models = [process.env.GEMINI_TEXT_MODEL || 'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash'];
    let last = null;
    for (let round = 0; round < 2; round++) for (const model of models) {
      try {
        const r = await this.fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(this.key())}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(45000),
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } }),
        });
        const d = await r.json();
        if (!r.ok) throw Error(d.error?.message || `Gemini ${r.status}`);
        return JSON.parse(d.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || 'null');
      } catch (e) { last = e; await new Promise((res) => setTimeout(res, round ? 4000 : 800)); }
    }
    throw last;
  }
  // Every conversation this sign-up has had with Mother, with its transcript (newest first), for the team.
  transcripts(s) {
    return (s.conversations || []).slice().reverse().map((c) => {
      let saved = null; try { saved = JSON.parse(fs.readFileSync(path.join(this.root, c.file), 'utf8')); } catch {}
      return { at: c.at, seconds: c.seconds, finished: c.finished, transcript: (saved?.transcript || []).map((x) => ({ who: x.who, text: x.text, t: x.t })) };
    });
  }
  // Summarise again (e.g. the first try failed): latest conversation of this sign-up.
  async resummarise(s) {
    const c = (s.conversations || []).at(-1); if (!c) throw Error('No conversation yet.');
    const saved = JSON.parse(fs.readFileSync(path.join(this.root, c.file), 'utf8'));
    const summary = await this.summarise(saved.transcript);
    s.conversations.pop();
    this.signups.setConversation(s.id, { ...c, summary });
    try { this.onProfile(s); } catch {}
    return summary;
  }
}

// The profile as short text (for Mother's and the scores' instructions, the desk, and other agents). Only what they
// agreed may be used: without "useInPerformance: yes" it gives the care notes and nothing personal.
const rate = (n) => (n == null ? null : ['not at all', 'a little', 'somewhat', 'a lot', 'very much'][Math.max(1, Math.min(5, n)) - 1]);
function profileText(sum, { personal = sum?.useInPerformance === 'yes' } = {}) {
  if (!sum) return '';
  const l1 = sum.level1 || {}, l2 = sum.level2 || {}, l3 = sum.level3 || {}, pt = l2.portraits || {};
  const lines = [];
  if (sum.care?.checkInMore) lines.push(`Check in with them more often${sum.care.why ? ` (${sum.care.why})` : ''}; they may not say cut themselves.`);
  if (!personal) return lines.join(' ');
  if (sum.sketch) lines.push(sum.sketch);
  const q = [l1.planOrImprovise && `prefers to ${l1.planOrImprovise}`, l1.strangers && `with strangers: ${l1.strangers}`, l1.watchOrWatched && `would rather ${l1.watchOrWatched}`, l1.leadOrFollow && `would rather ${l1.leadOrFollow}`].filter(Boolean);
  if (q.length) lines.push(`Traits: ${q.join(', ')}.${l1.traits ? ' ' + l1.traits : ''}`);
  if (l1.toldWhatToDo) lines.push(`When told what to do, their first feeling is: ${l1.toldWhatToDo}.`);
  if ((l2.strivings || []).length) lines.push(`Right now they are trying to: ${l2.strivings.join('; ')}.`);
  const pr = [['doing as told', pt.conformity], ['making up their own mind', pt.selfDirection], ['being in charge', pt.power]].filter(([, n]) => n != null).map(([k, n]) => `${k}: ${rate(n)} like them`);
  if (pr.length) lines.push(`Portraits: ${pr.join('; ')}.`);
  if (l2.authority) lines.push(`Authority: ${l2.authority}${l2.reactance ? ` (pushback when told what to do: ${l2.reactance})` : ''}.`);
  if (l2.machine) lines.push(`A machine telling them what to do: ${l2.machine}.`);
  if (l3.hopedSelf || l3.fearedSelf) lines.push(`Hopes to become: ${l3.hopedSelf || '?'}; fears becoming: ${l3.fearedSelf || '?'}.`);
  if (l3.currentConcern) lines.push(`On their mind lately: ${l3.currentConcern}.`);
  if ((sum.material || []).length) lines.push(`Material: ${sum.material.join(' ')}`);
  return lines.join(' ');
}

// What Mother must respect in every later performance with this person, as a line for its instructions (or '').
// safety: their limits checklist ({ limits: { id: yes|ask|no }, allergies }); summary: from the conversation.
function rulesFor(summary, safety, lookup) {
  const lim = safety?.limits || {}, label = (v) => LIMITS.filter((x) => lim[x.id] === v).map((x) => x.label.toLowerCase());
  const no = label('no'), ask = label('ask'), b = (summary?.boundaries || []).filter(Boolean), a = (summary?.access || []).filter(Boolean);
  const profile = profileText(summary);
  return [no.length && `Never ask them to do these (their limits): ${no.join('; ')}.`,
    ask.length && `Check with them first ("okay?") before: ${ask.join('; ')}.`,
    b.length && `Firm rules from their sign-up, never to be broken: ${b.join(' ')}`,
    safety?.allergies && `Food allergies: ${safety.allergies}.`,
    a.length && `Access needs they told us: ${a.join('; ')}.`,
    summary?.preferredName && `They asked to be called ${summary.preferredName}.`,
    'If they say "cut", stop at once, for them and for anyone with them. If they say "break", go gentler or move on. They may make the OK hand sign to others to show, without words, that what is happening is fine with them.',
    profile && `From their sign-up conversation${summary?.useInPerformance === 'yes' ? ' (they agreed Mother may draw on it)' : ''}: ${profile}`,
    lookup?.confirmed?.items?.length && `Their public work (they asked us to look them up and confirmed this; Mother may draw on it): ${lookup.confirmed.items.join(' ')}`].filter(Boolean).join(' ');
}

module.exports = { SignupVoice, rulesFor, profileText, FUNCTIONS, PARTS, PRINCIPLES, LIMITS };
