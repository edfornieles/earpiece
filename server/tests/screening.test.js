const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const { Screening } = require('../screening');

function fakeSession() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scr-')), dir = path.join(root, '2026-12-01-10-00-00');
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ title: 'Test', start_iso: '2026-12-01T10:00:00Z', end_iso: '2026-12-01T10:00:03Z',
    participants: [{ phone: 2, name: 'A' }], video: [{ name: 'cam1', file: 'video/cam1/a.mp4', offset: 0.5, duration: 2 }] }));
  for (const t of ['mic', 'heard']) spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=440:d=3', '-ar', '24000', path.join(dir, 'audio', `phone2-${t}.wav`)]);
  return { name: path.basename(dir), dirOf: (n) => (n === path.basename(dir) ? dir : null), dir };
}
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('a screening: prepare the sound, then report the position to the phones', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const { name, dirOf, dir } = fakeSession(), sent = [];
  const s = new Screening({ dirOf, send: (t) => sent.push(JSON.parse(t)) });
  assert.throws(() => s.set({ on: true }), /Choose a recording/);
  assert.throws(() => s.set({ session: '_next' }), /No such session/);
  s.set({ session: name });
  assert.strictEqual(s.info().duration, 3);
  assert.deepStrictEqual(s.info().cameras, ['cam1']);
  await s.prepare(name);
  assert.ok(fs.statSync(path.join(dir, 'listen', 'phone2.m4a')).size > 1000);
  assert.strictEqual(s.message().live, false);   // not on, no screen yet
  s.set({ on: true }); s.position({ t: 1.25, playing: true });
  const m = sent.at(-1);
  assert.strictEqual(m.live, true); assert.strictEqual(m.session, name);
  assert.deepStrictEqual(m.feeds.map((f) => [f.id, f.label]), [[2, '2 Blue']]);
  assert.match(m.feeds[0].url, new RegExp(`/signup/listen/audio/${name}/phone2\\.m4a$`));
  // Only the screened session's files are public, and only the sound files.
  assert.ok(s.file(name, 'phone2.m4a'));
  assert.strictEqual(s.file(name, 'session.json'), null);
  assert.strictEqual(s.file(name, '../session.json'), null);
  assert.strictEqual(s.file('other', 'phone2.m4a'), null);
  s.set({ session: null });
  assert.strictEqual(s.file(name, 'phone2.m4a'), null);
  assert.strictEqual(s.cfg.on, false);
});
