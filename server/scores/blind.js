// Blind Control. A group score for 2 or 4 people, in pairs.
//
// Helpers take blindfolds from the drawer (the drawer holds things we hand people in the room) and blindfold the
// others. Mother then directs the blindfolded around the room from the cameras; each helper stays with one
// blindfolded person and is responsible for keeping them safe, and Mother whispers to the helpers too. Optionally
// the pairs swap halfway. Mother speaks only: it can run before the session starts.

const SAFE = 'Safety first: slow movements only, never running, never towards stairs, edges, glass or anything that could fall; a helper is always with them.';
const BASE = `You are Mother, a voice that speaks privately into earpieces in a gallery, during a performance called "Blind Control". Some people are blindfolded; each has a sighted helper keeping them safe. You speak to one person at a time. ${SAFE} Never mention race, ethnicity, religion, health, disability, sexuality, body size or age.
Short and clear, as said in someone's ear. Reply with the line only.`;
const STYLE = {
  gentle: 'Keep it simple and gentle: a few slow steps, turning, reaching out, touching a surface, standing still and listening.',
  adventurous: 'Be more adventurous but still safe: find a sculpture by touch and explore it, find the other blindfolded person, pick something up and carry it somewhere, follow a sound.',
};
const OPEN = {
  blind: 'Mother here. Stand still where you are, and raise one hand. Someone will blindfold you. Keep it on until I tell you otherwise.',
  helper: 'Mother here. Go to the drawer and take out a blindfold. Put it gently on someone who has a hand raised, then stay with that person. From now on you keep them safe.',
};
const START = { blind: 'You will hear my directions now. Move slowly. Your helper is with you.', helper: 'I will direct them now. Stay close. Keep them safe, help them if they need it, and stop them if anything is in the way.' };
const SWAP = {
  blind: 'Stop. Take off your blindfold, and put it gently on the person who has been helping you. Now you keep them safe.',
  helper: 'Stand still. Your partner will blindfold you now. Keep it on until I tell you otherwise.',
};
const END = {
  blind: 'Stop and stand still. Your helper will take off your blindfold. Then take out your earpiece and leave the room.',
  helper: 'Gently take off their blindfold, and put it back in the drawer. Thank you. Then take out your earpiece and leave the room.',
};
const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.85 + Math.random() * 0.3);

module.exports = {
  id: 'blind',
  card: 'Blindfold the others with what is in the drawer. Keep them safe while they are led.',
  theme: 'Care & trust',
  props: ['drawer: 2 blindfolds'],
  title: 'Blind Control',
  about: 'Helpers take blindfolds from the drawer and blindfold the others. Mother directs the blindfolded around the room; the helpers keep them safe, with whispers from Mother. The pairs can swap halfway.',
  roles: [
    { key: 'helper', label: 'Helper', min: 1, max: 2 },
    { key: 'blind', label: 'Blindfolded', min: 1, max: 2 },
  ],
  listens: false,
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [5, 8, 10, 15, 20].map((m) => ({ value: m, label: `${m} min` })), default: 10 },
    { key: 'setup', label: 'Time to blindfold', type: 'select', options: [30, 45, 60, 90].map((s) => ({ value: s, label: `${s} s` })), default: 45 },
    { key: 'every', label: 'Directions', type: 'select', options: [{ value: 12, label: 'every ~12 s' }, { value: 20, label: 'every ~20 s' }, { value: 35, label: 'every ~35 s' }], default: 20, live: true },
    { key: 'style', label: 'Directions are', type: 'select', options: [{ value: 'gentle', label: 'Gentle' }, { value: 'adventurous', label: 'Adventurous' }], default: 'gentle', live: true },
    { key: 'helpers', label: 'Whispers to helpers', type: 'select', options: [{ value: 0, label: 'never' }, { value: 60, label: 'sometimes (~1 min)' }, { value: 30, label: 'often (~30 s)' }], default: 60, live: true },
    { key: 'swap', label: 'Swap halfway', type: 'select', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }], default: 'yes' },
  ],
  movements: () => [
    { name: 'blindfolding', label: 'Blindfolding', until: 0.08 },
    { name: 'first', label: 'Directing', until: 0.5 },
    { name: 'second', label: 'Directing (swapped)', until: 0.95 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice();
    let helpers = all.filter((p) => api.roles[p] === 'helper'), blinds = all.filter((p) => api.roles[p] === 'blind');
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(250); };
    const tags = () => { for (const p of helpers) api.tag(p, 'Helper'); for (const p of blinds) api.tag(p, 'Blindfolded'); };
    for (const p of blinds) api.speak(p, OPEN.blind, 'Opening');
    for (const p of helpers) api.speak(p, OPEN.helper, 'Opening');
    tags();
    // time to fetch blindfolds and put them on (the desk's Next moves on sooner)
    for (const until = Date.now() + (Number(api.params.setup) || 45) * 1000 + 8000; api.running && Date.now() < until && !api.skipped();) await api.wait(500);
    for (const p of blinds) { await free(p); api.speak(p, START.blind, 'Start'); }
    for (const p of helpers) { await free(p); api.speak(p, START.helper, 'Start'); }

    let swapped = api.params.swap !== 'yes', nextDir = Date.now() + 6000, nextHelp = Date.now() + jitter(Number(api.params.helpers) || 60), turn = 0;
    const said = new Map();   // phone -> earlier lines
    const line = async (p, system, extra = '') => {
      const seen = await api.see(p).catch(() => ({ images: [], about: '' }));
      return clip(await api.write(seen.images || [], system, `The pictures: ${seen.about || 'none'}${extra}\nWhat you already told them (do not repeat): ${(said.get(p) || []).slice(-6).join(' | ') || 'nothing'}`, { maxTokens: 50 }), 18);
    };
    while (api.running) {
      await api.wait(800);
      if (api.held) continue;
      const pr = api.progress();
      if (pr >= 0.95) break;
      if (!swapped && pr >= 0.5) {   // the pairs change over
        swapped = true;
        for (const p of blinds) { await free(p); api.speak(p, SWAP.blind, 'Swap'); }
        for (const p of helpers) { await free(p); api.speak(p, SWAP.helper, 'Swap'); }
        [helpers, blinds] = [blinds, helpers]; tags(); api.log('score_swap', { helpers, blinds });
        nextDir = Date.now() + 25000; continue;
      }
      if (Date.now() >= nextDir) {
        nextDir = Date.now() + jitter(Number(api.params.every) || 20);
        const p = blinds[turn++ % blinds.length];
        try {
          const text = await line(p, `${BASE}\nYou are directing a BLINDFOLDED person (the one in the close-up). ${STYLE[api.params.style] || STYLE.gentle} Use what the pictures show about where they are and what is near them. One direction, at most 16 words.`);
          if (text && api.running && !api.held) { await free(p); api.speak(p, text, 'Direction'); said.set(p, [...(said.get(p) || []), text]); }
        } catch (e) { api.log('score_error', { message: e.message }); }
      }
      const every = Number(api.params.helpers) || 0;
      if (every && Date.now() >= nextHelp) {
        nextHelp = Date.now() + jitter(every);
        const h = helpers[Math.floor(Math.random() * helpers.length)];
        try {
          const text = await line(h, `${BASE}\nYou are speaking to a HELPER, who is sighted and keeping a blindfolded partner safe. Tell them one thing about how to help: give them more freedom, guide them by the elbow, warn them about something near them, let them find something alone, or make them laugh. At most 16 words.`,
            `\nThe directions their partner has had: ${blinds.flatMap((b) => (said.get(b) || []).slice(-2)).join(' | ') || 'none yet'}`);
          if (text && api.running && !api.held) { await free(h); api.speak(h, text, 'To the helper'); said.set(h, [...(said.get(h) || []), text]); }
        } catch (e) { api.log('score_error', { message: e.message }); }
      }
    }
    if (!api.running) return;
    api.ending();
    for (const p of blinds) { await free(p, Date.now() + 8000); api.speak(p, END.blind, 'Ending'); }
    for (const p of helpers) { await free(p, Date.now() + 8000); api.speak(p, END.helper, 'Ending'); }
    for (const p of all) api.tag(p, '');
    await api.wait(6000);
  },
};
