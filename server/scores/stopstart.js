// Stop start. A group score for 1–4 people.
//
// Rounds. In each, everyone gets the same action at the same moment, but each person a private variation of it:
// they hear their own instruction, then one shared count-in ("One. Two. Three. Four.") reaches every earpiece at
// the same instant; on "four" they all begin (for Dance, each hears different music); a shared "Stop." cuts it,
// everyone freezes, and after a held silence the next round begins. Music: tracks from the sound library, a different
// one each, or generated beats at different tempos if there aren't enough. Mother only speaks; no listening needed.

const ACTIONS = {
  dance: { label: 'Dance', music: true, all: 'When I count to four, dance, by yourself, to what you hear.', vary: ['Small: only your hands and shoulders.', 'Big: take up as much space as you can.', 'As if nobody is watching.', 'As if everyone is watching.'] },
  laugh: { label: 'Laugh', all: 'When I count to four, laugh.', vary: ['Quietly, to yourself, as if remembering something.', 'Helplessly, as if at the best joke you have ever heard.', 'Politely, falsely, as if at a boss\'s joke.', 'At nothing. Keep going even when it feels strange.'] },
  cry: { label: 'Cry', all: 'When I count to four, cry.', vary: ['Silently, trying to hide it.', 'Like a child who has lost something.', 'With relief, as if something is finally over.', 'Quietly, facing the wall.'] },
  slow: { label: 'Slow motion', all: 'When I count to four, move in slow motion.', vary: ['Walk across the room as slowly as you can.', 'Turn all the way round, very slowly.', 'Reach for something that isn\'t there, very slowly.', 'Sit down on the floor, very slowly, and stay there.'] },
  walk: { label: 'Speed walk', all: 'When I count to four, speed walk. Fast, but never run, and never touch anyone.', vary: ['Touch every wall, one after another.', 'Walk in a tight circle.', 'Follow one other person, close behind them.', 'Walk to the far corner, then back, again and again.'] },
  hug: { label: 'Hug', all: 'When I count to four, hug.', vary: ['Hug yourself, tightly.', 'Hug the air, as if someone is there.', 'Offer someone a hug, arms open; only hug if they accept.', 'Hug yourself, and rock slowly.'] },
};
const SETS = {
  all: ['dance', 'laugh', 'cry', 'slow', 'walk', 'hug'],
  untouched: ['dance', 'laugh', 'cry', 'slow', 'walk'],
  quiet: ['laugh', 'cry', 'slow'],
  moving: ['dance', 'slow', 'walk'],
};
const OPENING = 'Mother here. Before each round, I will tell you what to do. Then I count to four, and you start. When you hear "Stop", freeze completely, until I speak again.';
const COUNT = 'One. Two. Three. Four.';
const STOP = 'Stop.';
const END = 'Stay as you are, a moment longer. Thank you. Take out your earpiece and leave the room.';
const shuffle = (a) => a.slice().sort(() => Math.random() - 0.5);

module.exports = {
  id: 'stopstart',
  card: 'On four: laugh, cry, dance, each a little differently. On “Stop”, freeze.',
  theme: 'Talk & action',
  props: ['sound library (optional music)'],
  title: 'Stop start',
  about: 'Rounds of one action for everyone at once: dance, laugh, cry, slow motion, speed walk, hug. Each person gets a private variation (and, to dance, different music); a shared count-in starts it and a shared "Stop." freezes everyone.',
  roles: [{ key: 'p', label: 'Participant', min: 1, max: 4 }],
  listens: false,   // Mother only speaks: it can run before the session starts, like Describing
  params: [
    { key: 'set', label: 'Actions', type: 'select', options: [{ value: 'all', label: 'All six' }, { value: 'untouched', label: 'All but hugging' }, { value: 'quiet', label: 'Quiet ones (laugh, cry, slow)' }, { value: 'moving', label: 'Moving ones (dance, slow, walk)' }], default: 'all' },
    { key: 'rounds', label: 'Rounds', type: 'select', options: [3, 4, 6, 8, 12].map((n) => ({ value: n, label: `${n}` })), default: 6 },
    { key: 'order', label: 'Order', type: 'select', options: [{ value: 'shuffle', label: 'Shuffled' }, { value: 'listed', label: 'As listed' }], default: 'shuffle' },
    { key: 'act', label: 'Each action lasts', type: 'select', options: [15, 20, 30, 45, 60].map((s) => ({ value: s, label: `${s} s` })), default: 30, live: true },
    { key: 'freeze', label: 'Freeze for', type: 'select', options: [3, 5, 10, 15].map((s) => ({ value: s, label: `${s} s` })), default: 5, live: true },
  ],
  minutesOf: (p) => Math.max(1, Math.round(((Number(p.rounds) || 6) * (14 + (Number(p.act) || 30) + (Number(p.freeze) || 5)) + 30) / 60)),
  movements: (p) => { const n = Number(p.rounds) || 6; return Array.from({ length: n }, (_, i) => ({ name: `round${i + 1}`, label: `Round ${i + 1}`, until: (i + 1) / n })); },

  async run(api) {
    const all = api.phones.slice(), n = Number(api.params.rounds) || 6, set = SETS[api.params.set] || SETS.all;
    const free = async (ps, until = Date.now() + 20000) => { while (api.running && ps.some((p) => api.busy(p)) && Date.now() < until) await api.wait(200); };
    const pause = async (ms) => { for (const until = Date.now() + ms; api.running && Date.now() < until;) { await api.wait(200); if (api.held) await waitResume(); } };
    const waitResume = async () => { while (api.running && api.held) await api.wait(300); };
    let order = []; const next = () => { if (!order.length) order = api.params.order === 'listed' ? set.slice() : shuffle(set); return order.shift(); };

    const [count, stop] = await Promise.all([api.render(COUNT), api.render(STOP)]);
    for (const p of all) api.speak(p, OPENING, 'Opening');
    await free(all); await pause(1500);

    for (let r = 0; r < n && api.running; r++) {
      await waitResume();
      if (api.skipped() >= 1) break;   // End performance: straight to the ending
      const a = ACTIONS[next()], vary = shuffle(a.vary);
      // each person: the action, then their own variation, privately
      all.forEach((p, i) => api.speak(p, `${a.all} ${vary[i % vary.length]}`, `Round ${r + 1}: ${a.label}`));
      api.log('score_round', { round: r + 1, action: a.label, variations: Object.fromEntries(all.map((p, i) => [p, vary[i % vary.length]])) });
      const music = a.music ? await api.music(all.length, (Number(api.params.act) || 30) + 5) : null;
      await free(all); await pause(1200);
      if (!api.running) break;
      // the count-in, to every earpiece at once; for Dance the music follows "four" without a gap
      all.forEach((p, i) => { const audio = music ? Buffer.concat([count, music[i].pcm]) : count; api.pcm(p, audio, music ? `count-in + ${music[i].label}` : 'count-in', 3000); });
      const startAt = Date.now() + (count.length / 2 / 24000) * 1000;
      for (const until = startAt + (Number(api.params.act) || 30) * 1000; api.running && Date.now() < until;) {
        await api.wait(200);
        if (api.skipped() >= (r + 1) / n - 1e-6) break;   // "Next" from the desk: stop this round now
        if (api.held) { all.forEach((p) => api.hush(p)); await waitResume(); break; }
      }
      if (!api.running) break;
      all.forEach((p) => api.hush(p));
      all.forEach((p) => api.pcm(p, stop, 'Stop', 1000));
      await pause((Number(api.params.freeze) || 5) * 1000 + 800);
    }
    if (!api.running) return;
    api.ending();
    for (const p of all) api.speak(p, END, 'Ending');
    await free(all, Date.now() + 15000); await api.wait(1500);
  },
};
