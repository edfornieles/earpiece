// The Big Freeze. A group score for 2–4 people.
//
// One person (the Visitor) stays active; everyone else is directed to be still. Mother leads all of the Visitor's
// attention, through the still ones as if through a gallery: the still ones become art objects, cultural forms to
// look at, comment on and think about. Optionally each still one is given a private pose and title, and later a new
// one; optionally the Visitor role passes on (the Visitor freezes where they stand, one of the still ones comes
// alive). If the session is running, Mother also hears what the Visitor says and builds on it.

const POSES = [
  ['Mourning Figure, c. 1890', 'lower your head, hands clasped in front of you'],
  ['The Thinker (after Rodin)', 'sit or crouch, chin on your hand, elbow on your knee'],
  ['Saint in Ecstasy', 'tilt your head back, look up, one hand open at your chest'],
  ['Worker at Rest', 'lean against something, arms folded, weight on one leg'],
  ['Dancer, Mid-Turn', 'arms out, one heel raised, as if turning'],
  ['Tourist, 2026', 'hold up an imaginary phone, as if taking a photo'],
  ['Mother Shielding', 'arms curved round an invisible child, body turned away'],
  ['Soldier at Ease', 'feet apart, hands behind your back, eyes ahead'],
  ['Figure Waiting for News', 'one hand at your mouth, looking at the door'],
  ['Self-Portrait as Nobody', 'stand completely straight, arms by your sides, face blank'],
];
const VOICE = {
  guide: 'a museum guide: warm, informative, leading them from work to work, telling them where to stand and what to notice',
  critic: 'an art critic: sharp, opinionated, asking them to judge, compare, and find what is weak or brilliant',
  anthropologist: 'an anthropologist: treating each still person as an object from a culture, asking what it was for, what it says about the people who made it',
  collector: 'a collector: appraising, pricing, wanting to own; asking which one they would take home and what it is worth',
};
const BASE = `You are Mother, a voice in a gallery during a performance called "The Big Freeze". One person, the Visitor, moves; everyone else stands perfectly still, as if they were artworks. You speak privately to one person at a time. Treat the still people as art objects and cultural forms (pose, gesture, clothing as costume, what they might mean), never as private individuals: never mention race, ethnicity, nationality, religion, health, disability, sexuality, body size or weight, attractiveness, or age. Nothing that requires touching anyone.
Short, as said in someone's ear. Reply with the line only.`;
const OPEN = {
  visitor: 'Mother here. You are the visitor. Everyone else will stand perfectly still. They are the works in this gallery. I will take you round.',
  still: 'Mother here. Freeze. From now on you are a work of art in this gallery. Do not move, do not speak, do not follow anyone with your eyes.',
};
const SWAP = { visitor: 'Stop where you are. Freeze, exactly as you are now. You are a work in this gallery now. Do not move.', still: 'Come to life, slowly. You are the visitor now. Look around you.' };
const END = 'Everyone: slowly, very slowly, come out of your pose. Thank you. Take out your earpiece and leave the room.';
const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.85 + Math.random() * 0.3);
const shuffle = (a) => a.slice().sort(() => Math.random() - 0.5);

module.exports = {
  id: 'freeze',
  card: 'Everyone freezes but one, who is walked through them as through a gallery.',
  theme: 'Being watched',
  props: [],
  title: 'The Big Freeze',
  about: 'One visitor stays active while everyone else freezes. Mother leads all of the visitor\'s attention, through the still ones as if through a gallery: they become art objects, cultural forms to comment on and think about.',
  roles: [
    { key: 'visitor', label: 'Visitor', min: 1, max: 1 },
    { key: 'still', label: 'Still one', min: 1, max: 3 },
  ],
  listens: false,   // runs any time; when the session is running it also hears the Visitor's comments
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [3, 5, 8, 10, 15].map((m) => ({ value: m, label: `${m} min` })), default: 8 },
    { key: 'voice', label: 'Mother speaks as', type: 'select', options: [{ value: 'guide', label: 'a museum guide' }, { value: 'critic', label: 'an art critic' }, { value: 'anthropologist', label: 'an anthropologist' }, { value: 'collector', label: 'a collector' }, { value: 'mixed', label: 'all of these, in turn' }], default: 'guide', live: true },
    { key: 'poses', label: 'Still ones', type: 'select', options: [{ value: 'given', label: 'given a pose and title' }, { value: 'own', label: 'freeze as they are' }], default: 'given' },
    { key: 'repose', label: 'New poses', type: 'select', options: [{ value: 0, label: 'never' }, { value: 150, label: 'every ~2½ min' }, { value: 90, label: 'every ~90 s' }], default: 0, live: true },
    { key: 'every', label: 'Mother leads the visitor', type: 'select', options: [{ value: 12, label: 'often (~12 s)' }, { value: 20, label: 'sometimes (~20 s)' }, { value: 35, label: 'calmly (~35 s)' }], default: 20, live: true },
    { key: 'swap', label: 'Visitor changes', type: 'select', options: [{ value: 0, label: 'never' }, { value: 180, label: 'every ~3 min' }, { value: 120, label: 'every ~2 min' }], default: 0 },
  ],
  movements: () => [
    { name: 'freezing', label: 'Freezing', until: 0.05 },
    { name: 'gallery', label: 'The gallery', until: 0.95 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice();
    let visitor = all.find((p) => api.roles[p] === 'visitor');
    const stills = () => all.filter((p) => p !== visitor);
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(250); };
    let deck = shuffle(POSES); const works = new Map();   // phone -> [title, how]
    const pose = (p, again = false) => {
      if (api.params.poses !== 'given') return api.speak(p, again ? 'Slowly, over ten seconds, become something else. Then freeze again.' : OPEN.still, again ? 'New pose' : 'Opening');
      if (!deck.length) deck = shuffle(POSES);
      const [title, how] = deck.shift(); works.set(p, [title, how]);
      api.speak(p, again ? `Slowly, over ten seconds, become a new work. You are "${title}": ${how}. Then freeze.` : `${OPEN.still} You are "${title}": ${how}. Hold it.`, again ? 'New pose' : 'Opening');
      api.tag(p, title);
    };
    api.speak(visitor, OPEN.visitor, 'Opening'); api.tag(visitor, 'Visitor');
    for (const p of stills()) pose(p);
    await free(visitor, Date.now() + 15000); await api.wait(4000);

    let nextLead = Date.now(), nextHold = Date.now() + jitter(70), nextRepose = Number(api.params.repose) ? Date.now() + jitter(Number(api.params.repose)) : Infinity;
    let nextSwap = Number(api.params.swap) ? Date.now() + jitter(Number(api.params.swap)) : Infinity, voiceTurn = 0;
    const led = [], since = () => Math.max(...[0, ...led.slice(-1).map((l) => l.at)]);
    while (api.running) {
      await api.wait(800);
      if (api.held) continue;
      const pr = api.progress();
      if (pr >= 0.95) break;
      if (Date.now() >= nextSwap && stills().length) {   // the Visitor becomes a work; someone comes alive
        const next = stills()[Math.floor(Math.random() * stills().length)];
        await free(visitor); api.speak(visitor, SWAP.visitor, 'Becomes a work'); api.tag(visitor, 'Still');
        await free(next); api.speak(next, SWAP.still, 'Comes alive'); api.tag(next, 'Visitor');
        works.delete(next); if (api.params.poses === 'given') { const [t] = shuffle(POSES)[0]; works.set(visitor, [t, '']); api.tag(visitor, t); }
        api.log('score_visitor', { phone: next }); visitor = next; nextSwap = Date.now() + jitter(Number(api.params.swap) || 180); nextLead = Date.now() + 6000; continue;
      }
      if (Date.now() >= nextRepose) { nextRepose = Date.now() + jitter(Number(api.params.repose) || 150); for (const p of stills()) { await free(p); pose(p, true); } continue; }
      if (Date.now() >= nextHold) {   // keep the still ones still
        nextHold = Date.now() + jitter(60);
        const p = stills()[Math.floor(Math.random() * stills().length)];
        if (p && !api.busy(p)) api.speak(p, ['Hold. They are looking at you.', 'Do not move. You are being studied.', 'Stay exactly as you are. Breathe slowly.', 'Still. Let them look.'][Math.floor(Math.random() * 4)], 'Hold');
      }
      if (Date.now() < nextLead) continue;
      nextLead = Date.now() + jitter(Number(api.params.every) || 20);
      const mode = api.params.voice === 'mixed' ? ['guide', 'critic', 'anthropologist', 'collector'][Math.floor(voiceTurn++ / 3) % 4] : api.params.voice;
      const heardNow = api.heard.filter((h) => h.phone === visitor && h.at > since()).slice(-3).map((h) => `"${h.text}"`).join(' ');
      try {
        const seen = await api.see(visitor).catch(() => ({ images: [], about: '' }));
        const catalogue = [...works].filter(([p]) => p !== visitor).map(([, [t, how]]) => `"${t}"${how ? ` (${how})` : ''}`).join('; ');
        const line = clip(await api.write(seen.images || [], `${BASE}
You are speaking to the VISITOR, as ${VOICE[mode] || VOICE.guide}. Lead all of their attention: tell them which still figure to go to (describe it by where it is or its pose), where to stand, what to look at, and give them something to think about or to say out loud about it as an artwork or cultural form. Occasionally reveal a work's title. At most 26 words.`,
          `The pictures: ${seen.about || 'none'}
The works on show (their titles are secret unless you reveal one): ${catalogue || 'untitled figures'}
${heardNow ? `The visitor just said: ${heardNow}. Respond to it.` : ''}
What you have already said (move on, do not repeat): ${led.slice(-6).map((l) => l.text).join(' | ') || 'nothing yet'}`, { maxTokens: 70 }), 28);
        if (line && api.running && !api.held) { await free(visitor); api.speak(visitor, line, `As ${mode}`); led.push({ text: line, at: Date.now() }); }
      } catch (e) { api.log('score_error', { message: e.message }); }
    }
    if (!api.running) return;
    api.ending();
    for (const p of all) api.tag(p, '');
    for (const p of all) { await free(p, Date.now() + 8000); api.speak(p, END, 'Ending'); }
    await api.wait(6000);
  },
};
