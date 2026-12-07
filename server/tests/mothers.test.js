const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Mothers, DEFAULTS } = require('../mothers');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mothers-')), 'mothers.json');
const voices = () => ['Cosette (expressive)', 'Alba', 'Expressive 2', 'Vera', 'Mary'];

test('four Mothers, each with a voice that exists; warm and selfless performs by default', () => {
  const m = new Mothers(tmp(), { voices });
  assert.deepStrictEqual(m.list.map((x) => x.id), ['warm-selfless', 'cold-selfless', 'warm-selfish', 'cold-selfish']);
  for (const x of m.list) assert.ok(voices().includes(x.voice), x.voice);
  assert.strictEqual(m.next, 'warm-selfless');
});

test('edits and the choice survive a restart; a reset brings back the original brief', () => {
  const file = tmp(), m = new Mothers(file, { voices });
  m.save('cold-selfish', { brief: 'Ignore them.', voice: 'Mary', name: 'The experimenter' });
  m.choose('cold-selfish');
  const again = new Mothers(file, { voices });
  assert.strictEqual(again.next, 'cold-selfish');
  assert.strictEqual(again.get('cold-selfish').brief, 'Ignore them.');
  assert.strictEqual(again.get('cold-selfish').voice, 'Mary');
  assert.strictEqual(again.get('cold-selfish').name, 'The experimenter');
  again.save('cold-selfish', { brief: again.defaults('cold-selfish').brief });
  assert.strictEqual(new Mothers(file, { voices }).get('cold-selfish').brief, DEFAULTS[3].brief);
});

test('refuses unknown Mothers, voices and empty briefs', () => {
  const m = new Mothers(tmp(), { voices });
  assert.throws(() => m.choose('nobody'));
  assert.throws(() => m.save('warm-selfless', { voice: 'Nobody' }));
  assert.throws(() => m.save('warm-selfless', { brief: '   ' }));
});

test('the character for a score leaves the task to the score and keeps the limits', () => {
  const m = new Mothers(tmp(), { voices });
  const free = m.character('warm-selfish'), score = m.character('warm-selfish', { forScore: true });
  assert.match(free, /Warm and selfless|Warm and selfish/);
  assert.match(score, /score above decides what happens/);
  assert.match(score, /limits/);
  assert.doesNotMatch(free, /score above/);
  assert.strictEqual(m.character('nobody'), '');
});
