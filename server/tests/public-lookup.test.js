const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { PublicLookup, cleanLinks, parse, PROMPT } = require('../public-lookup');
const { Signups } = require('../signups');
const { rulesFor } = require('../signup-voice');

test('links they give are tidied; anything that is not a link or a handle is dropped', () => {
  assert.deepEqual(cleanLinks('yourname.com, @someone  https://x.org/a  hello there <script>'), ['https://yourname.com', '@someone', 'https://x.org/a']);
});
test('the answer is read even when wrapped in text, and kept short', () => {
  const r = parse('Here you go:\n```json\n{"found":true,"confidence":"high","who":"An artist.","items":[{"text":"You make films.","source":"a.com"},{"text":""}]}\n```');
  assert.equal(r.found, true); assert.deepEqual(r.items, [{ text: 'You make films.', source: 'a.com' }]);
  assert.equal(parse('{"found":true,"items":[]}').found, false, 'found with nothing listed counts as not found');
});
test('the search asks only for public work, never private life, and sends no email address', async () => {
  const p = PROMPT('Ann Example', ['https://ann.example']);
  assert.match(p, /Never include/); assert.match(p, /health, sexuality, religion/); assert.match(p, /https:\/\/ann.example/);
  let sent = null;
  const lookup = new PublicLookup({ key: () => 'k', fetchFn: async (url, o) => { sent = JSON.parse(o.body); return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"found":false,"items":[],"note":"common name"}' }] } }] }) }; } });
  const r = await lookup.search({ name: 'Ann Example', links: [] });
  assert.equal(r.found, false); assert.deepEqual(sent.tools, [{ google_search: {} }]); assert.doesNotMatch(JSON.stringify(sent), /@/);
});
test('only lines they keep are confirmed; "not me" uses nothing; Mother is told only what they confirmed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mother-lk-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = new Signups(dir);
  const { signup } = s.add({ name: 'Ann Example', email: 'ann@example.com', adult: true, agree: true, contact: true });
  s.setLookup(signup.id, { asked: true, status: 'ready', found: { items: [{ text: 'You make films.' }, { text: 'You teach.' }] } });
  assert.equal(rulesFor(null, null, s.get(signup.id).lookup).includes('You make films'), false, 'nothing is used before they confirm');
  s.confirmLookup(signup.id, { keep: ['You make short films.'] });
  const l = s.get(signup.id).lookup; assert.equal(l.status, 'confirmed'); assert.deepEqual(l.confirmed.items, ['You make short films.']);
  assert.match(rulesFor(null, null, l), /public work .*confirmed.*You make short films\./);
  s.confirmLookup(signup.id, { reject: 'notme' });
  assert.equal(s.get(signup.id).lookup.status, 'rejected'); assert.equal(s.get(signup.id).lookup.confirmed, null);
  assert.doesNotMatch(rulesFor(null, null, s.get(signup.id).lookup), /public work/);
  s.add({ name: 'Ann Example', email: 'ann@example.com', adult: true, agree: true, contact: true });
  assert.equal(s.get(signup.id).lookup, null, 'signing up again starts the lookup afresh');
});
