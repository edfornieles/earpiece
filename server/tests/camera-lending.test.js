const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CameraLending } = require('../camera-lending');

function setup() {
  const moves = [], saved = [];
  const ctl = { nudge: async (dx, dy) => { moves.push([dx, dy]); }, savePreset: async (n) => { saved.push(n); return 'tok'; }, goto: async (t) => { moves.push(['goto', t]); } };
  const views = { ctl: () => ctl, st: () => ({ available: true }), exclusive: async (cam, why, fn) => fn(), nap: 0 };
  const lending = new CameraLending({ views, cameras: [{ id: 'cam3' }], faces: async () => [], log() {}, changed() {} });
  clearInterval(lending.timer);
  return { lending, moves, saved };
}

test('a camera that has lost everyone sweeps around where it last saw them, never drifting off, then stops', async () => {
  const { lending, moves } = setup();
  lending.deskFollow('cam3');
  const l = lending.loans.get('cam3'); l.seenAt = 0;
  let t = 10000;
  for (let i = 0; i < 40; i++) { await lending.follow('cam3', l, t); t += 1500; }   // 60 s of sweeping
  const pan = moves.filter((m) => typeof m[0] === 'number').reduce((a, m) => a + m[0], 0);
  assert.ok(Math.abs(pan) < 0.25, `stays near where it started (pan ${pan.toFixed(2)})`);
  const before = moves.length;
  for (let i = 0; i < 10; i++) { await lending.follow('cam3', l, t + 70000 + i * 1500); }   // after a minute: back to the start and still
  const after = moves.slice(before).filter((m) => typeof m[0] === 'number').reduce((a, m) => a + m[0], 0);
  assert.ok(Math.abs(pan + after) < 1e-9, 'it ends where it last saw them');
  assert.ok(moves.slice(before).length <= 1, 'and then it waits');
});

test('stopping face follow from the desk turns the camera back to where it pointed before', async () => {
  const { lending, moves, saved } = setup();
  lending.deskFollow('cam3'); await new Promise(setImmediate);
  assert.deepEqual(saved, ['Mother before follow cam3']);
  lending.deskStop('cam3'); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(moves.at(-1), ['goto', 'tok']);
});
