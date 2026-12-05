const test = require('node:test');
const assert = require('node:assert');
const { Listen, muLaw, encode, label } = require('../listen');

const pcm = (n, v) => { const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(v, i * 2); return b; };
const make = (feeds, cfg = {}) => {
  const sent = []; const l = new Listen({ settings: { enabled: true, delay: 15, ...cfg }, feeds: () => feeds });
  l.sender = (d) => sent.push(d); return { l, sent };
};

test('mu-law: silence and the extremes', () => {
  assert.strictEqual(muLaw(0), 0xff);
  assert.strictEqual(muLaw(32767), 0x80);
  assert.strictEqual(muLaw(-32768), 0x00);
  assert.strictEqual(encode(new Int16Array(2400)).length, 1600);   // 100 ms at 16 kHz
});

test('a brief mute, cut or ended visit discards delayed and unencoded sound', () => {
  for (const interruption of ['mute', 'cut', 'end']) {
    const feed = { id: 1, cut: false }, feeds = [feed, { id: 2 }];
    const { l, sent } = make(feeds);
    l.mic(1, pcm(4800, 1000));
    l.tick(0);
    if (interruption === 'mute') l.set({ mute: { id: 1, on: true } });
    if (interruption === 'cut') feed.cut = true;
    if (interruption === 'end') feeds.shift();
    l.tick(100);
    l.heard(1, pcm(2400, 2000));
    if (interruption === 'mute') l.set({ mute: { id: 1, on: false } });
    if (interruption === 'cut') feed.cut = false;
    if (interruption === 'end') feeds.unshift(feed);
    l.tick(200);
    l.tick(15100);
    assert.deepStrictEqual(sent.map(frame => frame[0]), [2, 2]);
    l.tick(15200);
    assert.ok(sent.find(frame => frame[0] === 1).subarray(1).every(sample => sample === muLaw(0)));
  }
});

test('a feed is held back by the delay, then sent with its phone number', () => {
  const { l, sent } = make([{ id: 2, cut: false }]);
  l.mic(2, pcm(2400, 1000));
  l.tick(1000);
  assert.strictEqual(sent.length, 0);
  l.tick(1000 + 14900); assert.strictEqual(sent.length, 0);
  l.tick(1000 + 15000);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0][0], 2);
  assert.strictEqual(sent[0].length, 1601);
});

test('both sides are in the feed: the voice in the ear and the performer', () => {
  const { l, sent } = make([{ id: 1, cut: false }], { delay: 0 });
  l.heard(1, pcm(2400, 2000)); l.tick(0);
  assert.notStrictEqual(sent[0][800], muLaw(0));
});

test('muting or a cut withholds what was still waiting in the delay', () => {
  const feeds = [{ id: 1, cut: false }, { id: 3, cut: false }];
  const { l, sent } = make(feeds);
  l.tick(0);
  l.set({ mute: { id: 1, on: true } });
  feeds[1].cut = true;
  l.tick(15000);
  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(l.status().feeds.map((f) => f.on), [false, false]);
  l.set({ mute: { id: 1, on: false } }); feeds[1].cut = false;
  l.tick(15100); l.tick(30100);
  assert.deepStrictEqual([...new Set(sent.map((b) => b[0]))].sort(), [1, 3]);   // both back once unmuted and cleared
});

test('nothing is made when listening is off, and only phones in a visit are listed', () => {
  const { l, sent } = make([{ id: 4, cut: false }], { enabled: false, delay: 0 });
  l.mic(4, pcm(2400, 500)); l.tick(0);
  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(l.status(), { type: 'status', video: null, live: false, delay: 0, feeds: [] });
  l.set({ enabled: true });
  assert.deepStrictEqual(l.status().feeds, [{ id: 4, label: '4 Yellow', colour: 'Yellow', on: true }]);
  assert.strictEqual(label(1), '1 Red');
  assert.throws(() => l.set({ delay: 7 }));
});
