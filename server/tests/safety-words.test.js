const { test } = require('node:test');
const assert = require('node:assert/strict');
const { safetyWord } = require('../safety-words');

test('cut and break are heard on their own or in a short phrase, not inside longer talk', () => {
  for (const t of ['Cut.', 'cut', 'CUT!', 'Cut, cut.', 'I said cut', 'Stop.', 'stop please']) assert.equal(safetyWord(t), 'cut', t);
  for (const t of ['Break.', 'break', 'Brake!', 'break please']) assert.equal(safetyWord(t), 'break', t);
  for (const t of ['I got a haircut yesterday', 'Can we take a short break from talking about my week now', 'cutting', 'okay', '', 'Where do I go?'])
    assert.equal(safetyWord(t), null, t);
});
