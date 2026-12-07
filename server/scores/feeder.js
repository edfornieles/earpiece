// Feeder. A group score for 2–4 people.
//
// One person is the Fed; the others are Feeders. One feeder takes the food from the drawer (the drawer holds things
// we hand people in the room); then the feeders feed the Fed in a style Mother directs, which can range from
// nursing (cradled, tender, like a mother) to a struggle (the Fed resists, the feeder insists). The struggle is
// performed: food is only ever offered at the lips and the Fed decides when to open; nobody holds a head, jaw or
// neck; a raised hand stops it. Mother whispers the style to both sides and can shift it as it goes.
// Mother speaks only: it can run before the session starts.

const STYLES = [
  { v: 1, label: 'Nursing', feeder: 'feed them like a mother nursing a child: hold them, cradle them, slow and tender, murmuring', fed: 'let yourself be held and fed like a child; trust them completely' },
  { v: 2, label: 'Caring', feeder: 'feed them carefully and kindly, attentive to every bite, as if they were ill', fed: 'accept the food gratefully, slowly' },
  { v: 3, label: 'Matter-of-fact', feeder: 'feed them efficiently, like a chore, without warmth', fed: 'eat what you are given, without comment' },
  { v: 4, label: 'Insistent', feeder: 'insist: keep offering, coax, push the food towards their lips again and again, more firmly', fed: 'be reluctant: turn away, make them work for every bite' },
  { v: 5, label: 'Struggle', feeder: 'insist hard, with your body and your voice, chasing their mouth with the food; but only offer at the lips, never push it in, never hold their head or jaw', fed: 'resist hard: push their hand away, twist, refuse; open your mouth only when you choose' },
];
const SAFE = 'SAFETY, always: small soft pieces only; food is only ever offered at the lips, and the fed person decides when to open; never hold the head, jaw or neck; give time to chew and swallow between bites; if the fed person raises a hand, everyone stops.';
const BASE = `You are Mother, a voice that speaks privately into earpieces in a gallery during a performance called "Feeder". One person (the Fed) is being fed by the others (the Feeders). You speak to one person at a time. ${SAFE} Never mention race, ethnicity, religion, health, disability, sexuality, body size or age.
Short, as said in someone's ear. Reply with the line only.`;
const OPEN = {
  fed: 'Mother here. You are the one who will be fed. Stay where you are. Never be fed faster than you can swallow. If you need it to stop, raise your hand.',
  fetch: 'Mother here. You are a feeder. Go to the drawer and take out the food. Bring it to the person I will point you to: the one who stays still.',
  feeder: 'Mother here. You are a feeder. Wait for the food to arrive, then help feed the person who stays still. I will tell you how.',
};
const END = {
  fed: 'Stop now. That is the last bite. Thank you. Take out your earpiece and leave the room.',
  feeder: 'Stop now. Put what is left back in the drawer. Thank you. Take out your earpiece and leave the room.',
};
const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.85 + Math.random() * 0.3);
const styleAt = (mode, p, prev) => {
  if (mode === 'drift') return Math.max(1, Math.min(5, (prev || 2) + (Math.random() < 0.5 ? -1 : 1)));
  if (mode === 'arc') return Math.max(1, Math.round(1 + 4 * Math.sin(Math.PI * Math.min(1, p / 0.9))));   // tender → struggle → tender
  return Number(mode) || 2;
};

module.exports = {
  id: 'feeder',
  card: 'Feed them. From nursing to struggle, as Mother says. A raised hand stops it.',
  theme: 'Care & trust',
  props: ['drawer: food (small, soft)'],
  title: 'Feeder',
  about: 'One person is fed by the others, with food from the drawer, in a style Mother directs: from nursing (cradled, tender) to a performed struggle (they resist, the feeder insists). Food is only offered at the lips; a raised hand stops it.',
  roles: [
    { key: 'fed', label: 'The Fed', min: 1, max: 1 },
    { key: 'feeder', label: 'Feeder', min: 1, max: 3 },
  ],
  listens: false,
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [3, 5, 8, 10, 15].map((m) => ({ value: m, label: `${m} min` })), default: 8 },
    { key: 'style', label: 'Style', type: 'select', options: [...STYLES.map((s) => ({ value: s.v, label: s.label })), { value: 'arc', label: 'Tender → struggle → tender' }, { value: 'drift', label: 'Mother shifts it' }], default: 'arc', live: true },
    { key: 'every', label: 'Mother whispers', type: 'select', options: [{ value: 20, label: 'often (~20 s)' }, { value: 35, label: 'sometimes (~35 s)' }, { value: 60, label: 'rarely (~1 min)' }], default: 35, live: true },
  ],
  movements: () => [
    { name: 'fetching', label: 'Fetching the food', until: 0.1 },
    { name: 'feeding', label: 'Feeding', until: 0.95 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice(), fed = all.find((p) => api.roles[p] === 'fed'), feeders = all.filter((p) => p !== fed), fetcher = feeders[0];
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(250); };
    api.tag(fed, 'The Fed'); api.tag(fetcher, 'Fetches food');
    api.speak(fed, OPEN.fed, 'Opening');
    api.speak(fetcher, OPEN.fetch, 'Opening');
    for (const p of feeders.slice(1)) api.speak(p, OPEN.feeder, 'Opening');
    for (const until = Date.now() + 40000; api.running && Date.now() < until && !api.skipped();) await api.wait(500);   // time to fetch it (Next skips)
    api.tag(fetcher, '');

    let style = null, nextAt = Date.now(), turn = 0;
    const told = new Map();
    while (api.running) {
      await api.wait(800);
      if (api.held) continue;
      const pr = api.progress();
      if (pr >= 0.95) break;
      const want = styleAt(api.params.style, pr, style);
      const changed = want !== style;
      if (!changed && Date.now() < nextAt) continue;
      nextAt = Date.now() + jitter(Number(api.params.every) || 35);
      style = want; const S = STYLES[style - 1];
      if (changed) { api.log('score_style', { style: S.label }); for (const p of feeders) api.tag(p, `Feeding: ${S.label}`); }
      // one person at a time: the Fed, or a feeder (in turn)
      const target = turn++ % (feeders.length + 1) === 0 ? fed : feeders[(turn - 1) % feeders.length];
      const isFed = target === fed;
      try {
        const seen = await api.see(target).catch(() => ({ images: [], about: '' }));
        const line = clip(await api.write(seen.images || [], `${BASE}
You are speaking to ${isFed ? 'the FED (the one being fed)' : `a FEEDER${feeders.length > 1 ? ' (there are several; they can take turns, pass the food, or one can hold while another feeds)' : ''}`}. The style right now is "${S.label}": ${isFed ? S.fed : S.feeder}.${changed ? ' The style has just changed: make that clear.' : ' Give one concrete instruction in this style, built on what you see.'} At most 18 words.`,
          `The pictures: ${seen.about || 'none'}\nWhat you already told them (do not repeat): ${(told.get(target) || []).slice(-5).join(' | ') || 'nothing'}`, { maxTokens: 50 }), 20);
        if (line && api.running && !api.held) { await free(target); api.speak(target, line, `${S.label}${isFed ? ' (to the Fed)' : ''}`); told.set(target, [...(told.get(target) || []), line]); }
      } catch (e) { api.log('score_error', { message: e.message }); }
    }
    if (!api.running) return;
    api.ending();
    for (const p of all) api.tag(p, '');
    await free(fed, Date.now() + 8000); api.speak(fed, END.fed, 'Ending');
    for (const p of feeders) { await free(p, Date.now() + 8000); api.speak(p, END.feeder, 'Ending'); }
    await api.wait(6000);
  },
};
