// Directors. A group score for 2–4 people.
//
// One person at a time leads: a high beep in their earpiece (nobody else hears it) means "you lead now: tell the
// others what to do, out loud". Everyone follows whoever is leading. Every so often the lead passes on: the old
// leader hears a low tone (follow again), someone new hears the beep. Everyone leads before anyone leads twice.
// Now and then Mother whispers: to the leader, an idea for a direction; to one follower, how to follow
// (cooperative, mixed, or subversive). Mother hears the leader through their earbud mic, so visits must be started.

const SAFE = 'Nothing unsafe or humiliating; no touching anyone unless they have clearly agreed; nothing that damages the room or the artworks.';
const BASE = `You are Mother, a voice that speaks privately into people's earpieces in a gallery, during a performance called "Directors".
One participant at a time is the leader and directs the others out loud; everyone else follows the leader. You speak privately to one person at a time; nobody else hears you. Never mention or guess race, ethnicity, nationality, religion, health, disability, sexuality, body size, attractiveness or age. ${SAFE}
Speak as you would in someone's ear: short, plain, at most 18 words. Reply with the line only.`;

const FOLLOW = {
  cooperative: 'Encourage them to follow fully and generously: commit to the direction, help the others do it, make it work.',
  subversive: 'Give them a private twist on following: do it too slowly, too eagerly, a little wrong, hesitate first, copy someone else instead, or quietly ask the leader a question back. Never refuse outright and never break the safety rules.',
};

const OPENING = `Mother here. Listen carefully. When you hear two high beeps, you lead: tell the others what to do, out loud. When you hear a low tone, you stop leading and follow. Whoever leads, everyone follows.`;
const STOP = 'Stop. Stand still where you are.';
const END = 'Thank you. Take out your earpiece and leave the room.';
const clip = (t, n) => String(t || '').replace(/^["“]|["”]$/g, '').trim().split(/\s+/).slice(0, n).join(' ');
const jitter = (s) => s * 1000 * (0.8 + Math.random() * 0.4);

module.exports = {
  id: 'directors',
  card: 'When you hear the beep, you lead. Everyone follows whoever leads.',
  theme: 'Power & control',
  props: [],
  title: 'Directors',
  about: 'One person at a time leads: a beep only they hear means "you lead now". Everyone follows whoever leads; the lead passes on. Mother now and then whispers ideas to the leader and twists to the followers.',
  roles: [{ key: 'p', label: 'Participant', min: 2, max: 4 }],
  params: [
    { key: 'minutes', label: 'Length', type: 'select', options: [5, 10, 15, 20, 30].map((m) => ({ value: m, label: `${m} min` })), default: 15 },
    { key: 'turn', label: 'Lead passes on', type: 'select', options: [{ value: 60, label: 'every ~1 min' }, { value: 90, label: 'every ~90 s' }, { value: 150, label: 'every ~2½ min' }, { value: 240, label: 'every ~4 min' }], default: 90, live: true },
    { key: 'nudge', label: 'Mother whispers', type: 'select', options: [{ value: 0, label: 'never' }, { value: 90, label: 'rarely (~90 s)' }, { value: 45, label: 'sometimes (~45 s)' }, { value: 25, label: 'often (~25 s)' }], default: 45, live: true },
    { key: 'follow', label: 'Followers nudged to be', type: 'select', options: [{ value: 'cooperative', label: 'Cooperative' }, { value: 'mixed', label: 'Mixed' }, { value: 'subversive', label: 'Subversive' }], default: 'mixed', live: true },
  ],
  movements: () => [
    { name: 'opening', label: 'Opening', until: 0.05 },
    { name: 'leading', label: 'Leading', until: 0.94 },
    { name: 'ending', label: 'Ending', until: 1 },
  ],

  async run(api) {
    const all = api.phones.slice();
    const free = async (p, until = Date.now() + 12000) => { while (api.running && api.busy(p) && Date.now() < until) await api.wait(300); };
    for (const p of all) api.speak(p, OPENING, 'Opening');
    for (const p of all) await free(p, Date.now() + 25000);
    await api.wait(2500);

    let order = [], leader = null, ledAt = 0, nextTurn = 0, nextNudge = Date.now() + jitter(Number(api.params.nudge) || 45) + 15000, turns = 0;
    const said = [];   // nudges so far, so they don't repeat
    const pickNext = () => { if (!order.length) order = all.filter((p) => p !== leader).sort(() => Math.random() - 0.5).concat(leader ? [leader] : []); return order.shift(); };
    const handOver = async () => {
      const next = pickNext(); if (next === leader && all.length > 1) return handOver();
      if (leader != null) { api.tag(leader, ''); await api.tone(leader, 'low'); }
      leader = next; ledAt = Date.now(); turns++;
      await api.tone(leader, 'high'); api.tag(leader, 'Leading');
      api.log('score_leader', { phone: leader, turn: turns });
      nextTurn = Date.now() + jitter(Number(api.params.turn) || 90);
    };
    await handOver();

    while (api.running) {
      await api.wait(1000);
      if (api.held) continue;
      const p = api.progress();
      if (p >= 0.94) break;
      if (Date.now() >= nextTurn) { await handOver(); continue; }
      const every = Number(api.params.nudge) || 0;
      if (!every || Date.now() < nextNudge || Date.now() - ledAt < 12000) continue;
      nextNudge = Date.now() + jitter(every);
      // whisper to the leader, or to one follower
      const followers = all.filter((x) => x !== leader), toLeader = Math.random() < 0.5 || !followers.length, target = toLeader ? leader : followers[Math.floor(Math.random() * followers.length)];
      const style = api.params.follow === 'mixed' ? (Math.random() < 0.5 ? 'cooperative' : 'subversive') : api.params.follow;
      const heardLeader = api.heard.filter((h) => h.phone === leader && h.at >= ledAt).slice(-6).map((h) => `"${h.text}"`).join(' ') || '(nothing heard yet)';
      try {
        const seen = await api.see(target).catch(() => ({ images: [], about: '' }));
        const system = toLeader
          ? `${BASE}\nYou are speaking to the LEADER. Give them one concrete idea for a direction to give the others next, built on the room, the people and what has happened so far. Push them to be bolder, stranger or more precise than they have been. Say it to them as "Tell them to …" or "Make them …".`
          : `${BASE}\nYou are speaking to a FOLLOWER. ${FOLLOW[style]}`;
        const user = `The leader has led for ${Math.round((Date.now() - ledAt) / 1000)} s. What the leader has said (through their mic, may have errors): ${heardLeader}
The pictures: ${seen.about || 'none'}
Your earlier whispers (do not repeat): ${said.slice(-6).join(' | ') || 'none'}`;
        const line = clip(await api.write(seen.images || [], system, user, { maxTokens: 60 }), 20);
        if (line && api.running && !api.held) { await free(target); api.speak(target, line, toLeader ? 'To the leader' : `To a follower (${style})`); said.push(line); }
      } catch (e) { api.log('score_error', { message: e.message }); }
    }
    if (!api.running) return;
    api.ending();
    if (leader != null) api.tag(leader, '');
    for (const p of all) { await free(p, Date.now() + 8000); api.speak(p, STOP, 'Ending'); }
    await api.wait(5000);
    for (const p of all) { await free(p, Date.now() + 8000); api.speak(p, END, 'Ending'); }
    await api.wait(6000);
  },
};
