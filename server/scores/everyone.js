// Everyone but you. A group score for 2–4 people.
//
// Everyone is given directions through their earpiece, except one person, who is only told: nobody will direct you;
// make sure no one finds out. The directions range across conversations, moving round the room, moving objects,
// playing with the sculptures, and things to think about. They can be the same for every directed person (easier
// to copy), different for each, or mixed. It can end with everyone pointing at who they think was not directed.
// Mother speaks only: it can run before the session starts.

const KINDS = {
  talk: 'a conversation: go to someone and talk with them about something specific (give the topic)',
  move: 'moving around the room: where to go and how to move',
  objects: 'moving an object: pick up or move something that is not an artwork (unless it is a sculpture they may play with), and where to put it',
  sculpture: 'playing with one of the sculptures: touch it, lean on it, arrange yourself with it, carefully',
  think: 'something to think about, silently, while staying where they are (and let it show, or not)',
};
const BASE = `You are Mother, a voice that gives private directions through earpieces in a gallery during a performance called "Everyone but you". Directions must be doable in a room with a few people, sculptures (which may be played with, gently) and some loose objects. Nothing unsafe, humiliating or damaging; no touching people unless they agree. Never mention race, ethnicity, religion, health, disability, sexuality, body size or age.
Give ONE direction, said to the person as "you", plainly, at most 20 words. Reply with the direction only.`;
const OPEN = {
  none: 'Mother here. Listen. I will not give you any directions. The others will get them. Make sure no one finds out that you are not being directed.',
  p: 'Mother here. I will give you directions. Follow each one as soon as you hear it, and keep going until the next.',
};
const REMIND = ['Keep it up. Do what they do.', 'Nobody knows yet. Stay with it.', 'Look as if you are listening to something.', 'Someone is watching you. Stay calm.'];
const GUESS = 'Stop. Without speaking, point at the person you think was not being given directions. Keep pointing.';
const END = { none: 'Thank you. You can stop pretending now. Take out your earpiece and leave the room.', p: 'Thank you. Take out your earpiece and leave the room.' };
const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.85 + Math.random() * 0.3);

module.exports = {
  id: 'everyone',
  card: 'Everyone is directed except one. That one must make sure nobody finds out.',
  theme: 'Power & control',
  props: ['loose objects', 'sculptures'],
  title: 'Everyone but you',
  about: 'Everyone is given directions, except one person, who is only told to make sure nobody finds out. Directions range from conversations and moving around to moving objects, playing with the sculptures and things to think about.',
  roles: [
    { key: 'none', label: 'The undirected one', min: 1, max: 1 },
    { key: 'p', label: 'Directed', min: 1, max: 3 },
  ],
  listens: false,
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [5, 8, 10, 15, 20].map((m) => ({ value: m, label: `${m} min` })), default: 10 },
    { key: 'every', label: 'New direction', type: 'select', options: [{ value: 20, label: 'every ~20 s' }, { value: 35, label: 'every ~35 s' }, { value: 60, label: 'every ~1 min' }, { value: 90, label: 'every ~90 s' }], default: 35, live: true },
    { key: 'same', label: 'Directions are', type: 'select', options: [{ value: 'same', label: 'the same for everyone' }, { value: 'different', label: 'different for each' }, { value: 'mixed', label: 'mixed' }], default: 'mixed', live: true },
    { key: 'kinds', label: 'Kinds', type: 'select', options: [{ value: 'all', label: 'All kinds' }, { value: 'body', label: 'Movement, objects, sculptures' }, { value: 'social', label: 'Conversations and thinking' }], default: 'all', live: true },
    { key: 'remind', label: 'The undirected one hears', type: 'select', options: [{ value: 'nothing', label: 'nothing more' }, { value: 'reminders', label: 'occasional reminders' }], default: 'nothing', live: true },
    { key: 'guess', label: 'At the end', type: 'select', options: [{ value: 'guess', label: 'everyone points at who it was' }, { value: 'none', label: 'just end' }], default: 'guess' },
  ],
  movements: () => [
    { name: 'opening', label: 'Opening', until: 0.04 },
    { name: 'directing', label: 'Directing', until: 0.93 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice(), none = all.find((p) => api.roles[p] === 'none'), directed = all.filter((p) => p !== none);
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(250); };
    api.tag(none, 'Undirected');
    api.speak(none, OPEN.none, 'Opening');
    for (const p of directed) api.speak(p, OPEN.p, 'Opening');
    for (const p of all) await free(p, Date.now() + 20000);

    const given = [];   // directions so far, so they vary
    let next = Date.now() + 1500, nextRemind = Date.now() + jitter(75);
    const pickKind = () => { const set = api.params.kinds === 'body' ? ['move', 'objects', 'sculpture'] : api.params.kinds === 'social' ? ['talk', 'think'] : Object.keys(KINDS);
      const recent = given.slice(-2).map((g) => g.kind); const pool = set.filter((k) => !recent.includes(k)); return (pool.length ? pool : set)[Math.floor(Math.random() * (pool.length || set.length))]; };
    const write = async (kind, p) => {
      const seen = await api.see(p).catch(() => ({ images: [], about: '' }));
      return clip(await api.write(seen.images || [], `${BASE}\nThis direction is ${KINDS[kind]}.`,
        `The pictures: ${seen.about || 'none'}\nDirections already given (do not repeat or closely echo): ${given.slice(-8).map((g) => g.text).join(' | ') || 'none'}`, { maxTokens: 50 }), 22);
    };
    while (api.running) {
      await api.wait(800);
      if (api.held) continue;
      const pr = api.progress();
      if (pr >= 0.93) break;
      if (api.params.remind === 'reminders' && Date.now() >= nextRemind) { nextRemind = Date.now() + jitter(80); if (!api.busy(none)) api.speak(none, REMIND[Math.floor(Math.random() * REMIND.length)], 'Reminder'); }
      if (Date.now() < next) continue;
      next = Date.now() + jitter(Number(api.params.every) || 35);
      const same = api.params.same === 'same' || (api.params.same === 'mixed' && Math.random() < 0.5);
      try {
        if (same) {
          const kind = pickKind(), text = await write(kind, directed[0]);
          if (text) { given.push({ kind, text }); for (const p of directed) { await free(p); api.speak(p, text, `All: ${kind}`); } }
        } else {
          for (const p of directed) {
            const kind = pickKind(), text = await write(kind, p);
            if (text && api.running) { given.push({ kind, text }); await free(p); api.speak(p, text, `Own: ${kind}`); }
          }
        }
      } catch (e) { api.log('score_error', { message: e.message }); }
    }
    if (!api.running) return;
    api.ending();
    if (api.params.guess === 'guess') { for (const p of all) { await free(p, Date.now() + 8000); api.speak(p, GUESS, 'Guess'); } await api.wait(9000); }
    api.tag(none, '');
    for (const p of all) { await free(p, Date.now() + 8000); api.speak(p, END[api.roles[p]], 'Ending'); }
    await api.wait(6000);
  },
};
