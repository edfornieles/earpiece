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
const PARTS = ['safety', 'project', 'you'];
// The safety principles (Nordic larp mechanics, as in Cel). Mother explains each; it appears on their screen to tick.
const PRINCIPLES = [
  { id: 'cut', title: 'Cut', text: 'Say "cut" out loud, or take the earpiece out, and everything stops for you straight away. No questions asked. If you hear someone else say "cut", stop what you are doing with them too.' },
  { id: 'break', title: 'Break', text: 'Say "break" and things carry on, but gentler, or Mother moves on to something else. If you hear someone else say "break", ease off with them.' },
  { id: 'ok', title: 'OK', text: 'Make the OK sign with your hand (thumb and finger in a circle) to show others, without words, that what is happening is fine with you. If someone makes it to you, make it back if you are okay.' },
  { id: 'debrief', title: 'Debrief', text: 'Afterwards you talk with the team about how it was. Things can land later too, so you can get in touch any time.' },
  { id: 'responsible', title: 'Looking after yourself', text: "You know yourself better than anyone. We will do our best to look after you, but only you can feel how something is for you from the inside. If anything doesn't feel right, we would really like you to tell us. Saying so is always welcome, and never a problem." },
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
  { name: 'show_principle', description: 'Show one safety principle on their screen, with a tick box. Call it as you start explaining that principle, then wait to be told they ticked it.',
    parameters: { type: 'OBJECT', properties: { id: { type: 'STRING', enum: PRINCIPLES.map((x) => x.id) } }, required: ['id'] } },
  { name: 'finish', description: 'Call once, after saying goodbye at the very end of the conversation.', parameters: { type: 'OBJECT', properties: {} } },
];

const SUMMARY_PROMPT = `You are given the transcript of a sign-up conversation between Mother (the voice of an artwork) and a person who will take part in it.
Mother is a performance in which a voice in an earpiece directs people around a gallery: sometimes alone, sometimes with others (leading or following, being watched, being described, keeping secrets, crawling, being fed, being blindfolded).
Write a JSON object for the studio team, using only what the person actually said. Use null (or an empty list) for anything not covered. Keep each value short, in the person's own terms.
{
  "preferredName": string|null,
  "sketch": "two or three sentences: who this person is, as they came across",
  "days": "what they spend their days doing" | null,
  "wants": "what they want that they haven't got" | null,
  "hopesForPiece": string|null,
  "authority": "their relationship to authority, in a sentence" | null,
  "obeyed": "the time they did as they were told against their will" | null,
  "refused": "the time they refused, and what it cost" | null,
  "ordersOrFollow": "give orders or follow them" | null,
  "machine": "how they feel about being told what to do by a machine" | null,
  "future": "their picture of the world in twenty years, and their place in it" | null,
  "hopedSelf": string|null,
  "fearedSelf": string|null,
  "problems": "the biggest problem in their life now; what keeps them up" | null,
  "peopleGetWrong": string|null,
  "neverSeen": "what they would never let anyone see them do" | null,
  "beingWatched": string|null,
  "pushOn": "what they would like to be pushed on" | null,
  "material": ["short facts or images from what they said that Mother could draw on in a performance (only if they agreed Mother may use what they said)"],
  "projectQuestions": [string],
  "understanding": "clear" | "partly" | "unclear" | null,
  "understandingNotes": string|null,
  "boundaries": ["each one a clear, complete rule for Mother, e.g. \"Do not ask them to touch strangers.\" Include anything said about their limits. Fill obvious gaps from context; never invent one"],
  "access": ["body, hearing, sight, mobility or health needs; food allergies"],
  "goAhead": "yes" | "no" | "unsure" | null,
  "followUp": ["anything the studio must act on: unanswered questions, distress, doubts about taking part, a safety principle they did not understand"],
  "complete": true|false
}
If the conversation did not reach the end (safety, project and you covered, and a final yes), set complete to false and add a follow-up saying which parts were not covered.`;

class SignupVoice {
  constructor({ root, signups, registry, key = () => process.env.GEMINI_API_KEY, log = () => {}, Agent = GeminiLiveAgent, fetchFn = fetch }) {
    Object.assign(this, { root, signups, registry, key, log, Agent, fetchFn });
    this.dir = path.join(root, 'participants', 'signups');
    this.live = new Set();
  }
  available() { return !!this.key(); }
  guide() {
    const own = path.join(this.root, 'signup-conversation.md'), draft = path.join(this.root, 'signup-conversation.example.md');
    return stripComments(fs.readFileSync(fs.existsSync(own) ? own : draft, 'utf8')).trim();
  }
  instructions(s) {
    const consent = s.consent?.text || this.registry.consent().text;
    return `${this.guide()}\n\n# The person you are talking with\nName they signed up with: ${s.name}.` +
      (s.pronouns ? ` Pronouns: ${s.pronouns}.` : '') +
      (s.face != null ? ` Face matching: ${s.face ? 'they agreed to it' : 'they said no to it'}.` : '') +
      (s.safety ? `\nSafety so far: ticked ${PRINCIPLES.filter((p) => s.safety.principles?.[p.id]).map((p) => p.title).join(', ') || 'nothing yet'}.` : '') +
      (s.conversation?.summary ? `\nYou have spoken before. What they told you then: ${JSON.stringify(s.conversation.summary)}. Pick up where it left off rather than starting again.` : '') +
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
    let done = false, finished = false, agent = null;
    const notes = [];
    const tell = (text) => { notes.push(text); flush(); };
    const flush = () => {
      if (!agent?.ready || !notes.length) return;
      if (agent.responding || agent.busy || agent.talking) { clearTimeout(flush.t); flush.t = setTimeout(flush, 1000); return; }   // try again shortly
      agent.respond('page', notes.splice(0).join('\n'));
    };
    const t = () => Math.round((Date.now() - started) / 100) / 10;
    const end = async (reason) => {
      if (done) return; done = true; clearTimeout(cap); this.live.delete(agent);
      try { agent?.close(); } catch {}
      this.log('signup_talk_end', { who: s.name, reason, seconds: Math.round(t()), finished });
      try { ws.close(); } catch {}
      await this.save(s, { started, ended: new Date(), reason, finished, parts, transcript });
    };
    const cap = setTimeout(() => { send({ type: 'error', text: 'That is the time we have today. Thank you.' }); end('time limit'); }, MAX_MINUTES * 60e3);
    agent = new this.Agent({ key: this.key(), model: process.env.GEMINI_LIVE_MODEL, voice: process.env.GEMINI_SIGNUP_VOICE || process.env.GEMINI_LIVE_VOICE || 'Kore',
      instructions: this.instructions(s),
      hooks: {
        functions: FUNCTIONS,
        audio: (pcm) => send(pcm),
        speechStarted: () => send({ type: 'flush' }),
        responseDone: () => { send({ type: 'idle' }); if (finished) setTimeout(() => end('finished'), 4000); else setTimeout(flush, 300); },
        heard: (text) => { transcript.push({ who: 'person', text, t: t() }); send({ type: 'caption', who: 'you', text }); },
        said: (text) => { transcript.push({ who: 'mother', text, t: t() }); send({ type: 'caption', who: 'mother', text }); },
        canSpeak: () => !done,
        call: (name, args) => {
          if (name === 'move_to_part' && PARTS.includes(args.part)) { parts.push({ part: args.part, t: t() }); send({ type: 'part', part: args.part }); return { ok: true }; }
          if (name === 'show_principle') { const x = PRINCIPLES.find((y) => y.id === args.id); if (!x) return { error: 'unknown principle' }; send({ type: 'principle', ...x }); return { ok: true, shown: x.title, note: 'Explain it, ask them to tick it, and wait.' }; }
          if (name === 'finish') { finished = true; send({ type: 'finished' }); return { ok: true }; }
          return { error: 'unknown function' };
        },
        fallback: (message) => { this.log('signup_talk_error', { who: s.name, error: message }); send({ type: 'error', text: 'The connection to Mother dropped. Please try again.' }); end('error: ' + message); },
        log: (type, data) => { if (/error|reconnect|goaway/.test(type)) this.log('signup_' + type, { who: s.name, ...data }); },
      } });
    agent.onReady = () => { send({ type: 'ready' }); agent.respond('start', '[They have just pressed Start and are listening. Begin part 1.]'); };
    this.live.add(agent);
    this.log('signup_talk_start', { who: s.name });
    ws.on('message', (data, isBinary) => {
      if (isBinary) { if (data.length && data.length <= 48000) agent.append(data); return; }
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m.type === 'end') end('ended by them');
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

  async save(s, c) {
    const folder = path.join(this.dir, s.id);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `conversation-${c.started.toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({ name: s.name, ...c }, null, 2));
    if (!c.transcript.some((x) => x.who === 'person')) return;   // nothing said: keep the file, no summary
    const entry = { at: c.started.toISOString(), seconds: Math.round((c.ended - c.started) / 1000), finished: c.finished, file: path.relative(this.root, file) };
    const before = s.conversation?.summary;
    this.signups.setConversation(s.id, entry);
    try {
      const summary = await this.summarise(c.transcript, before);
      s.conversations.pop(); this.signups.setConversation(s.id, { ...entry, summary });
      this.log('signup_summary', { who: s.name, boundaries: summary?.boundaries?.length || 0, followUp: summary?.followUp?.length || 0 });
    } catch (e) { this.log('signup_summary_failed', { who: s.name, error: e.message }); }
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
  // Summarise again (e.g. the first try failed): latest conversation of this sign-up.
  async resummarise(s) {
    const c = (s.conversations || []).at(-1); if (!c) throw Error('No conversation yet.');
    const saved = JSON.parse(fs.readFileSync(path.join(this.root, c.file), 'utf8'));
    const summary = await this.summarise(saved.transcript);
    s.conversations.pop();
    this.signups.setConversation(s.id, { ...c, summary });
    return summary;
  }
}

// What Mother must respect in every later performance with this person, as a line for its instructions (or '').
// safety: their limits checklist ({ limits: { id: yes|ask|no }, allergies }); summary: from the conversation.
function rulesFor(summary, safety) {
  const lim = safety?.limits || {}, label = (v) => LIMITS.filter((x) => lim[x.id] === v).map((x) => x.label.toLowerCase());
  const no = label('no'), ask = label('ask'), b = (summary?.boundaries || []).filter(Boolean), a = (summary?.access || []).filter(Boolean);
  const useMaterial = lim.personal === 'yes' && (summary?.material || []).length;
  return [no.length && `Never ask them to do these (their limits): ${no.join('; ')}.`,
    ask.length && `Check with them first ("okay?") before: ${ask.join('; ')}.`,
    b.length && `Firm rules from their sign-up, never to be broken: ${b.join(' ')}`,
    safety?.allergies && `Food allergies: ${safety.allergies}.`,
    a.length && `Access needs they told us: ${a.join('; ')}.`,
    summary?.preferredName && `They asked to be called ${summary.preferredName}.`,
    'If they say "cut", stop at once, for them and for anyone with them. If they say "break", go gentler or move on. They may make the OK hand sign to others to show, without words, that what is happening is fine with them.',
    useMaterial && `What they told Mother at sign-up, which they agreed Mother may draw on: ${summary.material.join(' ')}`].filter(Boolean).join(' ');
}

module.exports = { SignupVoice, rulesFor, FUNCTIONS, PARTS, PRINCIPLES, LIMITS };
