// Conversation. A group score for 2–4 people.
//
// Two speakers hold a conversation, face to face; Mother sets it going and, now and then, whispers a private
// nudge to ONE of them (the other never knows a prompt came). Up to two observers watch; Mother points them at
// something and they whisper what they notice into their earbud mic; their notes are kept for the debrief.
// The kind of conversation, how often Mother cuts in, and how often observers are asked can all be set, the last
// two while it runs. Mother hears everyone through their earbud mics, so visits must be started (not standby).

const KINDS = [
  { value: 'meeting', label: 'Getting to know each other', frame: 'two strangers finding out who the other really is, past the small talk' },
  { value: 'disagreement', label: 'A disagreement', frame: 'a real disagreement about something that matters to both of them; neither should give in easily' },
  { value: 'confession', label: 'A confession', frame: 'one of them slowly confesses something true about themselves; the other draws it out' },
  { value: 'negotiation', label: 'A negotiation', frame: 'a negotiation: each wants something from the other and has to bargain for it' },
  { value: 'regret', label: 'Regret', frame: 'things they regret, decisions they would undo, and what that says about them' },
  { value: 'future', label: 'The future', frame: 'how each of them imagines their life in ten years, and what they are afraid of' },
  { value: 'judgement', label: 'First impressions', frame: 'each says honestly what they assumed about the other on sight, and tests it' },
  { value: 'free', label: 'Mother decides', frame: 'whatever you, Mother, judge will reveal the most about these two people, changing course if it goes flat' },
];
const kindOf = (p) => KINDS.find((k) => k.value === p.kind) || KINDS[0];

const BASE = `You are Mother, a voice that speaks privately into people's earpieces in a gallery, directing a performance called "Conversation".
Two people (A and B) are talking face to face. You only speak to one person at a time, privately; the other cannot hear you. Never mention the other person's instructions. Never use names unless they have used them. Never mention or guess race, ethnicity, nationality, religion, health, disability, sexuality, body size, attractiveness or age.
Keep every line short and natural, as spoken: at most 22 words.`;

const OPEN = {
  a: (k) => `Mother here. In a moment you'll talk with the person in front of you: ${k.frame}. You start. Ask them something you'd really like to know.`,
  b: (k) => `Mother here. The person in front of you is about to talk to you: ${k.frame}. Answer honestly, and ask back. Take your time.`,
  obs: () => `Mother here. Two people are about to talk. Watch them closely: what they say, and how. When I ask, whisper what you notice. Only I can hear you.`,
};
const CLOSE = {
  a: `Start to bring the conversation to an end now. Say one last true thing to them.`,
  b: `Start to bring the conversation to an end now. Say one last true thing to them.`,
};
const END = {
  a: `Thank you. Stop talking now. Take out your earpiece and leave the room.`,
  b: `Thank you. Stop talking now. Take out your earpiece and leave the room.`,
  obs: `Thank you. Your notes are kept. Take out your earpiece and leave the room.`,
};

const transcript = (api, n = 24) => api.heard.filter((h) => h.role === 'a' || h.role === 'b').slice(-n).map((h) => `${h.role.toUpperCase()}: ${h.text}`).join('\n') || '(nothing said yet)';
const jitter = (s) => s * 1000 * (0.8 + Math.random() * 0.4);
const clip = (t, words) => { const w = String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/); return w.slice(0, words).join(' '); };

async function interject(api, k, prompts) {
  const quiet = (Date.now() - (api.heard.filter((h) => h.role !== 'obs').at(-1)?.at || 0)) / 1000;
  const system = `${BASE}
The conversation is meant to be: ${k.frame}.
Decide whether to cut in now, and to whom. Cut in only to deepen it: push past a polite answer, return to something they dodged, raise the stakes, or restart it if it has stalled or drifted into small talk. If it is going well, stay silent.
Reply in exactly this form:
TO: A or B or NONE
LINE: what you whisper to that person (an instruction or a question for them to ask, said to them as "you")`;
  const user = `The piece is ${Math.round(api.progress() * 100)}% through. Nobody has spoken for ${Math.round(quiet)} s.
Your earlier private nudges (do not repeat): ${prompts.slice(-6).map((p) => `[to ${p.to}] ${p.line}`).join(' | ') || 'none'}
The conversation so far, as heard through their microphones (may have small transcription errors):
${transcript(api)}`;
  const out = await api.write([], system, user, { maxTokens: 90 });
  const to = (out.match(/TO:\s*(A|B|NONE)/i)?.[1] || 'NONE').toLowerCase(), line = clip(out.match(/LINE:\s*(.+)/i)?.[1], 24);
  if (to === 'none' || !line) return null;
  return { to, line };
}

async function observe(api, k, phone, asked) {
  const system = `${BASE}
You are speaking to an OBSERVER who is watching A and B talk (${k.frame}). Point them at one specific thing worth noticing right now (something one of them said, avoided, contradicted, or how they reacted) and ask them to whisper what they make of it. Vary it: sometimes ask about a person, sometimes about the words. Do not tell them the answer.
Reply with the line only, at most 22 words.`;
  const user = `What you have already asked them (do not repeat): ${asked.slice(-5).join(' | ') || 'nothing yet'}
The conversation so far:
${transcript(api, 16)}`;
  return clip(await api.write([], system, user, { maxTokens: 60 }), 24);
}

module.exports = {
  id: 'conversation',
  card: 'Two talk. Mother whispers to one of them, never both. Others watch, and whisper what they see.',
  theme: 'Talk & action',
  props: [],
  title: 'Conversation',
  about: 'Two people talk; Mother sets it going and now and then whispers a private nudge to one of them. Up to two observers watch and whisper what they notice; their notes are kept.',
  roles: [
    { key: 'a', label: 'Speaker A', min: 1, max: 1 },
    { key: 'b', label: 'Speaker B', min: 1, max: 1 },
    { key: 'obs', label: 'Observer', min: 0, max: 2 },
  ],
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [5, 10, 15, 20, 30].map((m) => ({ value: m, label: `${m} min` })), default: 15 },
    { key: 'kind', label: 'Conversation', type: 'select', options: KINDS.map(({ value, label }) => ({ value, label })), default: 'meeting' },
    { key: 'interject', label: 'Mother cuts in', type: 'select', options: [{ value: 150, label: 'rarely (~2–3 min)' }, { value: 75, label: 'sometimes (~1 min)' }, { value: 40, label: 'often (~40 s)' }], default: 75, live: true },
    { key: 'observe', label: 'Ask observers', type: 'select', options: [{ value: 0, label: 'never' }, { value: 150, label: 'every ~2–3 min' }, { value: 90, label: 'every ~90 s' }, { value: 50, label: 'every ~50 s' }], default: 90, live: true },
  ],
  movements: () => [
    { name: 'opening', label: 'Opening', until: 0.06 },
    { name: 'conversation', label: 'Conversation', until: 0.9 },
    { name: 'closing', label: 'Closing', until: 1 },
  ],

  // Observers' whispers are their notes.
  onHeard(api, phone, text) { if (api.roles[phone] === 'obs') api.note(phone, text); },

  async run(api) {
    const k = kindOf(api.params), who = (r) => api.phones.filter((p) => api.roles[p] === r);
    const A = who('a')[0], B = who('b')[0], obs = who('obs');
    const free = async (p, until = Date.now() + 15000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(400); };
    // Opening: each person hears their own frame; A last, so A speaks first once everyone is ready.
    for (const p of obs) { api.speak(p, OPEN.obs(k), 'Opening'); }
    api.speak(B, OPEN.b(k), 'Opening'); await api.wait(1500); api.speak(A, OPEN.a(k), 'Opening');
    let nextCut = Date.now() + jitter(Number(api.params.interject) || 75) + 20000, nextObs = Date.now() + jitter(Number(api.params.observe) || 90) + 15000, closed = false;
    const prompts = [], asked = [];
    let obsTurn = 0;
    while (api.running) {
      await api.wait(1000);
      if (api.held) continue;
      const p = api.progress();
      if (p >= 1) break;
      if (p >= 0.9 && !closed) { closed = true; await free(A); api.speak(A, CLOSE.a, 'Closing'); await free(B); api.speak(B, CLOSE.b, 'Closing'); continue; }
      if (closed) continue;
      const lastSpoke = api.heard.filter((h) => h.role !== 'obs').at(-1)?.at || 0, stalled = Date.now() - Math.max(lastSpoke, api.startedAt || 0) > 25000 && api.heard.length > 0;
      if (Date.now() >= nextCut || (stalled && Date.now() >= nextCut - 30000)) {
        nextCut = Date.now() + jitter(Number(api.params.interject) || 75);
        try {
          const cut = await interject(api, k, prompts);
          if (cut && api.running && !api.held) { const to = cut.to === 'a' ? A : B; await free(to); api.speak(to, cut.line, `Nudge to ${cut.to.toUpperCase()}`); prompts.push(cut); }
        } catch (e) { api.log('score_error', { message: e.message }); }
      }
      const every = Number(api.params.observe) || 0;
      if (obs.length && every && Date.now() >= nextObs && api.heard.some((h) => h.role !== 'obs')) {
        nextObs = Date.now() + jitter(every);
        const o = obs[obsTurn++ % obs.length];
        try { const line = await observe(api, k, o, asked); if (line && api.running) { await free(o); api.speak(o, line, 'Watch for'); asked.push(line); } }
        catch (e) { api.log('score_error', { message: e.message }); }
      }
    }
    if (!api.running) return;
    api.ending();
    for (const p of [A, B, ...obs]) { await free(p, Date.now() + 8000); api.speak(p, END[api.roles[p]], 'Ending'); }
    await api.wait(6000);
  },
};
