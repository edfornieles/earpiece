// Holding you holding me. A group score for 2 or 4 people, in pairs.
//
// Partners hold hands. In each pair one leads and one follows; they move around the room at the whim of the
// leader. Halfway the lead flips and the roles are reversed. Mother whispers ideas to the leaders (where to take
// them, how fast, how close) and ways of following to the followers. Mother speaks only: it can run any time.

const BASE = `You are Mother, a voice that speaks privately into earpieces in a gallery during a performance called "Holding you holding me". People are in pairs, holding hands; one leads and moves them around the room, the other follows. You speak to one person at a time. Nothing unsafe: no running, no pulling hard, mind sculptures and walls. Never mention race, ethnicity, religion, health, disability, sexuality, body size or age.
Short, as said in someone's ear, at most 16 words. Reply with the line only.`;
const LEAD = 'You are LEADING. Give one idea for where to take your partner and how: a speed, a path, a place, a closeness, a stillness. Build on what the pictures show.';
const FOLLOW = {
  trust: 'You are FOLLOWING. Encourage them to follow completely: soft hand, no resistance, trust.',
  resist: 'You are FOLLOWING. Give them one small way to resist or test the leader: a heavier hand, a slower step, a pause, a glance elsewhere. Never let go.',
};
const OPEN = {
  lead: 'Mother here. Raise one hand. Someone will take it. Hold on. You lead: move them around the room however you want. Don\'t let go.',
  follow: 'Mother here. Take the hand of someone who has a hand raised, and hold on. They lead. Go wherever they take you. Don\'t let go.',
};
const FLIP = { lead: 'Stop. Now the lead changes. From now on, you follow. Keep holding hands.', follow: 'Stop. Now the lead changes. From now on, you lead. Take them somewhere.' };
const END = 'Stop. Stand still, still holding hands. Now let go. Thank you. Take out your earpiece and leave the room.';
const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.85 + Math.random() * 0.3);

module.exports = {
  id: 'holding',
  card: 'Hold hands. One leads, one follows. Halfway, it flips.',
  theme: 'Care & trust',
  props: [],
  title: 'Holding you holding me',
  about: 'Partners hold hands; one leads and moves the other around the room, the other follows. Halfway the lead flips. Mother whispers ideas to the leaders and ways of following to the followers.',
  roles: [
    { key: 'lead', label: 'Leads first', min: 1, max: 2 },
    { key: 'follow', label: 'Follows first', min: 1, max: 2 },
  ],
  listens: false,
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [3, 5, 8, 10, 15].map((m) => ({ value: m, label: `${m} min` })), default: 8 },
    { key: 'every', label: 'Mother whispers', type: 'select', options: [{ value: 0, label: 'never' }, { value: 45, label: 'sometimes (~45 s)' }, { value: 25, label: 'often (~25 s)' }], default: 45, live: true },
    { key: 'follow', label: 'Followers nudged to', type: 'select', options: [{ value: 'trust', label: 'trust' }, { value: 'mixed', label: 'mixed' }, { value: 'resist', label: 'resist a little' }], default: 'mixed', live: true },
  ],
  movements: () => [
    { name: 'first', label: 'First lead', until: 0.5 },
    { name: 'flipped', label: 'Lead flipped', until: 0.96 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice();
    let leads = all.filter((p) => api.roles[p] === 'lead'), follows = all.filter((p) => api.roles[p] === 'follow');
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(250); };
    const tags = () => { for (const p of leads) api.tag(p, 'Leading'); for (const p of follows) api.tag(p, 'Following'); };
    for (const p of leads) api.speak(p, OPEN.lead, 'Opening');
    for (const p of follows) api.speak(p, OPEN.follow, 'Opening');
    tags();
    let flipped = false, next = Date.now() + 25000, turn = 0;
    const told = new Map();
    while (api.running) {
      await api.wait(800);
      if (api.held) continue;
      const pr = api.progress();
      if (pr >= 0.96) break;
      if (!flipped && pr >= 0.5) {
        flipped = true;
        for (const p of leads) { await free(p); api.speak(p, FLIP.lead, 'Flip'); }
        for (const p of follows) { await free(p); api.speak(p, FLIP.follow, 'Flip'); }
        [leads, follows] = [follows, leads]; tags(); api.log('score_flip', { leads, follows });
        next = Date.now() + 20000; continue;
      }
      const every = Number(api.params.every) || 0;
      if (!every || Date.now() < next) continue;
      next = Date.now() + jitter(every);
      const pool = [...leads, ...follows], p = pool[turn++ % pool.length], isLead = leads.includes(p);
      const style = api.params.follow === 'mixed' ? (Math.random() < 0.5 ? 'trust' : 'resist') : api.params.follow;
      try {
        const seen = await api.see(p).catch(() => ({ images: [], about: '' }));
        const line = clip(await api.write(seen.images || [], `${BASE}\n${isLead ? LEAD : FOLLOW[style]}`,
          `The pictures: ${seen.about || 'none'}\nWhat you already told them (do not repeat): ${(told.get(p) || []).slice(-5).join(' | ') || 'nothing'}`, { maxTokens: 45 }), 18);
        if (line && api.running && !api.held) { await free(p); api.speak(p, line, isLead ? 'To a leader' : `To a follower (${style})`); told.set(p, [...(told.get(p) || []), line]); }
      } catch (e) { api.log('score_error', { message: e.message }); }
    }
    if (!api.running) return;
    api.ending();
    for (const p of all) api.tag(p, '');
    for (const p of all) { await free(p, Date.now() + 8000); api.speak(p, END, 'Ending'); }
    await api.wait(6000);
  },
};
