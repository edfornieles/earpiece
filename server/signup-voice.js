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
const PARTS = ['you', 'project', 'safety'];
const stripComments = (s) => s.replace(/<!--[\s\S]*?-->\s*/g, '');

const FUNCTIONS = [
  { name: 'move_to_part', description: 'Call at the start of each part of the conversation.',
    parameters: { type: 'OBJECT', properties: { part: { type: 'STRING', enum: PARTS } }, required: ['part'] } },
  { name: 'finish', description: 'Call once, after saying goodbye at the very end of the conversation.', parameters: { type: 'OBJECT', properties: {} } },
];

const SUMMARY_PROMPT = `You are given the transcript of a sign-up conversation between Mother (the voice of an artwork) and a person who will take part in it.
Write a JSON object for the studio team, using only what the person actually said. Use null (or an empty list) for anything not covered. Keep each value short, in the person's own terms.
{
  "preferredName": string|null,
  "sketch": "one or two sentences: who this person is, as they came across",
  "feelingToday": string|null,
  "whyTheySignedUp": string|null,
  "chapterNow": string|null,
  "highPoint": string|null,
  "turningPoint": string|null,
  "caresAbout": string|null,
  "peopleGetWrong": string|null,
  "instructions": "what they said about following or refusing instructions" | null,
  "nextChapter": string|null,
  "projectQuestions": [string],
  "understanding": "clear" | "partly" | "unclear" | null,
  "understandingNotes": string|null,
  "boundaries": ["each one a clear, complete rule for Mother, e.g. \"Do not ask them to touch strangers.\" Fill in obvious gaps from context; never invent one"],
  "access": ["body, hearing, sight, mobility or health needs"],
  "uneasy": string|null,
  "goAhead": "yes" | "no" | "unsure" | null,
  "followUp": ["anything the studio must act on: unanswered questions, distress, doubts about taking part"],
  "complete": true|false
}
If the conversation did not reach the end (safety covered and a final yes), set complete to false and add a follow-up saying which parts were not covered.`;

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
        responseDone: () => { send({ type: 'idle' }); if (finished) setTimeout(() => end('finished'), 4000); },
        heard: (text) => { transcript.push({ who: 'person', text, t: t() }); send({ type: 'caption', who: 'you', text }); },
        said: (text) => { transcript.push({ who: 'mother', text, t: t() }); send({ type: 'caption', who: 'mother', text }); },
        canSpeak: () => !done,
        call: (name, args) => {
          if (name === 'move_to_part' && PARTS.includes(args.part)) { parts.push({ part: args.part, t: t() }); send({ type: 'part', part: args.part }); return { ok: true }; }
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
    const text = transcript.map((x) => `${x.who === 'mother' ? 'Mother' : 'Person'}: ${x.text}`).join('\n');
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
function rulesFor(summary) {
  if (!summary) return '';
  const b = (summary.boundaries || []).filter(Boolean), a = (summary.access || []).filter(Boolean);
  return [b.length && `Firm rules from their sign-up, never to be broken: ${b.join(' ')}`,
    a.length && `Access needs they told us: ${a.join('; ')}.`,
    summary.preferredName && `They asked to be called ${summary.preferredName}.`].filter(Boolean).join(' ');
}

module.exports = { SignupVoice, rulesFor, FUNCTIONS, PARTS };
