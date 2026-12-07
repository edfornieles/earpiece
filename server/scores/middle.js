// One in the middle. A group score for 2–4 people.
//
// One person (the Centre) stands on the cliff sculpture and stays silent; the others (Describers) describe them out
// loud. Mother whispers to one describer at a time how to go on (kind, harsh, or something specific to mention),
// and reacts privately to the Centre about particular comments it has heard: supportive, mixed, or unsettling.
// The Centre can change every few minutes. Mother hears the describers through their earbud mics, so visits must
// be started.

const NEVER = 'Never suggest or make remarks about race, ethnicity, nationality, religion, health, disability, sexuality, body size or weight, or age. Nothing that would humiliate. Hair, clothes, posture, hands, expressions, how they stand, what they might be like, are all fine.';
const BASE = `You are Mother, a voice that speaks privately into people's earpieces in a gallery, during a performance called "One in the middle".
One person (the Centre) stands silently on a sculpture called the cliff while the others (the Describers) describe them out loud. You speak to one person at a time; nobody else hears you. ${NEVER}
Short, natural, as said in someone's ear. Reply with the line only.`;

const PUSH = {
  kind: 'Steer them to be warm, generous and specific: notice something good and say it.',
  harsh: 'Steer them to be blunter, cooler or more critical, still about choices, manner and appearance details (never the forbidden topics).',
};
const CENTRE = {
  supportive: 'Be on their side: reassure them about a comment, contradict an unfair one, or tell them they are holding up well.',
  unsettling: 'Unsettle them a little: agree with a sharp comment, or point out what a describer may have meant.',
};
const OPEN = {
  centre: 'Mother here. Go and stand on the cliff sculpture. The others will describe you. Say nothing; just listen. If you need it to stop, raise your hand.',
  desc: 'Mother here. The person on the cliff will stay silent. Describe them, out loud: what you see, and what you imagine about them. Keep going. Sometimes I will whisper to you.',
};
const STEP_DOWN = 'Step down from the cliff now, and join the others. Describe whoever goes up next.';
const GO_UP = 'Your turn. Go and stand on the cliff sculpture. Say nothing; just listen. Raise your hand if you need it to stop.';
const END = { centre: 'Step down now. Thank you for listening. Take out your earpiece and leave the room.', desc: 'Stop now. Thank you. Take out your earpiece and leave the room.' };

const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.8 + Math.random() * 0.4);
const pushFor = (style, p) => style === 'arc' ? (p < 0.3 || p > 0.8 ? 'kind' : 'harsh') : style === 'mixed' ? (Math.random() < 0.5 ? 'kind' : 'harsh') : style;

module.exports = {
  id: 'middle',
  card: 'One person stands on the cliff and says nothing. The others describe them, out loud.',
  theme: 'Being watched',
  props: ['cliff sculpture'],
  title: 'One in the middle',
  about: 'One person stands on the cliff sculpture in silence while the others describe them out loud. Mother whispers to the describers how to go on, and reacts privately to the person on the cliff about what is said.',
  roles: [
    { key: 'centre', label: 'Centre (on the cliff)', min: 1, max: 1 },
    { key: 'desc', label: 'Describer', min: 1, max: 3 },
  ],
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [5, 10, 15, 20, 30].map((m) => ({ value: m, label: `${m} min` })), default: 10 },
    { key: 'push', label: 'Describers pushed to be', type: 'select', options: [{ value: 'kind', label: 'Kind' }, { value: 'mixed', label: 'Mixed' }, { value: 'harsh', label: 'Harsh' }, { value: 'arc', label: 'Kind → harsh → kind' }], default: 'arc', live: true },
    { key: 'nudge', label: 'Mother whispers to describers', type: 'select', options: [{ value: 0, label: 'never' }, { value: 90, label: 'rarely (~90 s)' }, { value: 45, label: 'sometimes (~45 s)' }, { value: 25, label: 'often (~25 s)' }], default: 45, live: true },
    { key: 'centre', label: 'Mother to the Centre', type: 'select', options: [{ value: 'silent', label: 'Silent' }, { value: 'supportive', label: 'Supportive' }, { value: 'mixed', label: 'Mixed' }, { value: 'unsettling', label: 'Unsettling' }], default: 'supportive', live: true },
    { key: 'swap', label: 'Centre changes', type: 'select', options: [{ value: 0, label: 'never' }, { value: 300, label: 'every ~5 min' }, { value: 180, label: 'every ~3 min' }], default: 0 },
  ],
  movements: () => [
    { name: 'opening', label: 'Opening', until: 0.05 },
    { name: 'describing', label: 'Describing', until: 0.95 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice();
    let centre = all.find((p) => api.roles[p] === 'centre');
    const describers = () => all.filter((p) => p !== centre);
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(300); };
    const comments = (since = 0, n = 10) => api.heard.filter((h) => h.phone !== centre && h.at >= since).slice(-n);

    api.speak(centre, OPEN.centre, 'Opening'); api.tag(centre, 'On the cliff');
    for (const p of describers()) api.speak(p, OPEN.desc, 'Opening');

    let since = Date.now(), nextNudge = Date.now() + jitter(Number(api.params.nudge) || 45) + 20000, nextCentre = Date.now() + jitter(50) + 25000;
    let nextSwap = Number(api.params.swap) ? Date.now() + jitter(Number(api.params.swap)) : Infinity, turn = 0;
    const whispered = [], toldCentre = [], wentUp = new Set([centre]);

    while (api.running) {
      await api.wait(1000);
      if (api.held) continue;
      const p = api.progress();
      if (p >= 0.95) break;

      // a new person on the cliff
      if (Date.now() >= nextSwap && describers().length) {
        const pool = describers().filter((x) => !wentUp.has(x)), next = (pool.length ? pool : describers())[Math.floor(Math.random() * (pool.length || describers().length))];
        await free(centre); api.speak(centre, STEP_DOWN, 'Step down'); api.tag(centre, '');
        await free(next); api.speak(next, GO_UP, 'Go up'); api.tag(next, 'On the cliff');
        for (const x of all.filter((x) => x !== next && x !== centre)) { await free(x); api.speak(x, 'Someone new is going up. Describe them.', 'New centre'); }
        api.log('score_centre', { phone: next }); centre = next; wentUp.add(next); since = Date.now();
        nextSwap = Date.now() + jitter(Number(api.params.swap) || 300); continue;
      }

      // a whisper to one describer
      const every = Number(api.params.nudge) || 0;
      if (every && Date.now() >= nextNudge) {
        nextNudge = Date.now() + jitter(every);
        const ds = describers(), to = ds[turn++ % ds.length], push = pushFor(api.params.push, p);
        try {
          const seen = await api.see(centre).catch(() => ({ images: [], about: '' }));
          const line = clip(await api.write(seen.images || [], `${BASE}
You are speaking to a DESCRIBER. ${PUSH[push]} Either give a direction ("Be crueller.", "Be kind now.") or name something specific about the person on the cliff for them to describe ("Say something about their hair."). At most 12 words.`,
            `The person on the cliff is the one the pictures and close-up show (${seen.about || 'no pictures'}).
What the describers have said recently: ${comments(since, 8).map((h) => `"${h.text}"`).join(' ') || '(nothing heard yet)'}
Your earlier whispers (do not repeat): ${whispered.slice(-6).join(' | ') || 'none'}`, { maxTokens: 40 }), 14);
          if (line && api.running && !api.held) { await free(to); api.speak(to, line, `Push: ${push}`); whispered.push(line); }
        } catch (e) { api.log('score_error', { message: e.message }); }
      }

      // a reaction for the Centre, about something said
      const stance0 = api.params.centre;
      if (stance0 !== 'silent' && Date.now() >= nextCentre) {
        nextCentre = Date.now() + jitter(55);
        const recent = comments(Date.now() - 30000, 6);
        if (!recent.length) continue;
        const stance = stance0 === 'mixed' ? (Math.random() < 0.6 ? 'supportive' : 'unsettling') : stance0;
        try {
          const line = clip(await api.write([], `${BASE}
You are speaking to the CENTRE, the silent person on the cliff. React to ONE specific comment they have just heard (quote or name it briefly). ${CENTRE[stance]} Remind them, if useful, to stay silent. At most 20 words.`,
            `Comments they just heard: ${recent.map((h) => `"${h.text}"`).join(' ')}
Your earlier words to them (do not repeat): ${toldCentre.slice(-5).join(' | ') || 'none'}`, { maxTokens: 50 }), 22);
          if (line && api.running && !api.held) { await free(centre); api.speak(centre, line, `To the Centre (${stance})`); toldCentre.push(line); }
        } catch (e) { api.log('score_error', { message: e.message }); }
      }
    }
    if (!api.running) return;
    api.ending(); api.tag(centre, '');
    await free(centre, Date.now() + 8000); api.speak(centre, END.centre, 'Ending');
    for (const p of describers()) { await free(p, Date.now() + 8000); api.speak(p, END.desc, 'Ending'); }
    await api.wait(6000);
  },
};
