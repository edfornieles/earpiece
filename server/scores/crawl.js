// Crawl maggot. A group score for 2–4 people.
//
// Everyone except one is told to crawl around the room. That one person gets up on the cliff sculpture: privileged,
// they do not crawl. Mother talks to the person on the cliff in a range of styles, from telling them they are better
// to mocking them for not being part of the group; and to the crawlers, from encouraging them (they are doing
// great) to telling them they are lesser and should resent the one looking down on them. Each side's style is set
// separately and can shift as it runs. Mother speaks only: it can run any time.

const NEVER = 'Never mention race, ethnicity, nationality, religion, health, disability, sexuality, body size or weight, attractiveness, or age; it is about their position in this room, what they do, how they look at each other.';
const SAFE = 'Crawling is slow and careful: no crawling into each other, mind knees and hands, nothing under the sculptures.';
const BASE = `You are Mother, a voice that speaks privately into earpieces in a gallery during a performance called "Crawl maggot". Everyone crawls on the floor except one person, who stands on a sculpture called the cliff, above them. You speak to one person at a time. ${NEVER} ${SAFE}
Short, as said in someone's ear, at most 18 words. Reply with the line only.`;
const TOP = {
  better: 'Tell the person on the cliff they are better than the crawlers: chosen, superior, deserving of their view. Make them feel it.',
  mocked: 'Mock the person on the cliff for not being part of the group: alone, left out, ridiculous up there, the crawlers have each other.',
};
const LOW = {
  supported: 'Encourage this crawler warmly: they are doing a great job, push them on, praise how they move.',
  lesser: 'Tell this crawler they are lesser than the one on the cliff; make them notice being looked down on, and resent it.',
};
const OPEN = {
  top: 'Mother here. Go and stand on the cliff sculpture. You do not have to crawl. You are above them. Stay up there until I say.',
  low: 'Mother here. Get down on your hands and knees, and crawl around the room. Slowly, carefully, and keep going until I say.',
};
const END = { top: 'Come down now, carefully. Thank you. Take out your earpiece and leave the room.', low: 'Stop crawling. Stand up, slowly. Thank you. Take out your earpiece and leave the room.' };
const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.85 + Math.random() * 0.3);
const pick = (mode, a, b, p) => mode === 'mixed' ? (Math.random() < 0.5 ? a : b) : mode === 'turn' ? (p < 0.5 ? a : b) : mode;

module.exports = {
  id: 'crawl',
  card: 'All crawl but one, who stands above them on the cliff.',
  theme: 'Power & control',
  props: ['cliff sculpture'],
  title: 'Crawl maggot',
  about: 'Everyone crawls except one person, who stands above them on the cliff sculpture. Mother tells the one on the cliff they are better, or mocks them for being apart; it encourages the crawlers, or tells them they are lesser and should resent the one above.',
  roles: [
    { key: 'top', label: 'On the cliff', min: 1, max: 1 },
    { key: 'low', label: 'Crawler', min: 1, max: 3 },
  ],
  listens: false,
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [3, 5, 8, 10, 15].map((m) => ({ value: m, label: `${m} min` })), default: 8 },
    { key: 'top', label: 'The one on the cliff is', type: 'select', options: [{ value: 'better', label: 'told they are better' }, { value: 'mocked', label: 'mocked for being apart' }, { value: 'mixed', label: 'mixed' }, { value: 'turn', label: 'better, then mocked' }], default: 'turn', live: true },
    { key: 'low', label: 'The crawlers are', type: 'select', options: [{ value: 'supported', label: 'encouraged' }, { value: 'lesser', label: 'told they are lesser' }, { value: 'mixed', label: 'mixed' }, { value: 'turn', label: 'encouraged, then lesser' }], default: 'mixed', live: true },
    { key: 'every', label: 'Mother speaks', type: 'select', options: [{ value: 15, label: 'often (~15 s)' }, { value: 25, label: 'sometimes (~25 s)' }, { value: 45, label: 'rarely (~45 s)' }], default: 25, live: true },
  ],
  movements: () => [
    { name: 'crawl', label: 'Crawling', until: 0.96 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice(), top = all.find((p) => api.roles[p] === 'top'), low = all.filter((p) => p !== top);
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(250); };
    api.tag(top, 'On the cliff'); for (const p of low) api.tag(p, 'Crawling');
    api.speak(top, OPEN.top, 'Opening'); for (const p of low) api.speak(p, OPEN.low, 'Opening');
    let next = Date.now() + 20000, turn = 0;
    const told = new Map();
    while (api.running) {
      await api.wait(800);
      if (api.held) continue;
      const pr = api.progress();
      if (pr >= 0.96) break;
      if (Date.now() < next) continue;
      next = Date.now() + jitter(Number(api.params.every) || 25);
      const p = turn++ % (low.length + 1) === 0 ? top : low[(turn - 1) % low.length], isTop = p === top;
      const style = isTop ? pick(api.params.top, 'better', 'mocked', pr) : pick(api.params.low, 'supported', 'lesser', pr);
      try {
        const seen = await api.see(p).catch(() => ({ images: [], about: '' }));
        const line = clip(await api.write(seen.images || [], `${BASE}\n${isTop ? TOP[style] : LOW[style]} Build on what the pictures show of them and the others.`,
          `The pictures: ${seen.about || 'none'}\nWhat you already told them (do not repeat): ${(told.get(p) || []).slice(-5).join(' | ') || 'nothing'}`, { maxTokens: 50 }), 20);
        if (line && api.running && !api.held) { await free(p); api.speak(p, line, isTop ? `On the cliff: ${style}` : `Crawler: ${style}`); told.set(p, [...(told.get(p) || []), line]); }
      } catch (e) { api.log('score_error', { message: e.message }); }
    }
    if (!api.running) return;
    api.ending();
    for (const p of all) api.tag(p, '');
    await free(top, Date.now() + 8000); api.speak(top, END.top, 'Ending');
    for (const p of low) { await free(p, Date.now() + 8000); api.speak(p, END.low, 'Ending'); }
    await api.wait(6000);
  },
};
