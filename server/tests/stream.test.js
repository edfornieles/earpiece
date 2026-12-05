const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { EventEmitter } = require('events');
const { Stream } = require('../stream');

const env = { CF_ACCOUNT_ID: 'acc', CF_STREAM_TOKEN: 'tok' };
function fakeFetch(calls) {
  return async (url, opts) => {
    calls.push({ url, method: opts.method || 'GET', auth: opts.headers.authorization });
    if (url.endsWith('/stream/live_inputs')) return { ok: true, json: async () => ({ success: true, result: { uid: 'live1', rtmps: { url: 'rtmps://live.cloudflare.com:443/live/', streamKey: 'SECRETKEY' } } }) };
    return { ok: true, json: async () => ({ success: true, result: { uid: 'vid' + calls.length, playback: { hls: 'https://customer-abc123.cloudflarestream.com/x/manifest/video.m3u8' } } }) };
  };
}

test('not set up: says so, and nothing is sent', async () => {
  const s = new Stream({ env: {} });
  assert.strictEqual(s.view().ready, false);
  await assert.rejects(s.startLive('cam2', 'rtsp://x'), /not set up/);
});

test('live: one live input, a camera copied out, the key never shown', async () => {
  const calls = [], spawned = [], saved = [];
  const spawnFn = (cmd, args) => { const p = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => p.emit('close'); spawned.push(args); return p; };
  const s = new Stream({ env: { ...env, CF_STREAM_CUSTOMER: 'abc123' }, fetchFn: fakeFetch(calls), spawnFn, save: (c) => saved.push(c) });
  await assert.rejects(s.startLive('cam1', 'mac:0'), /network cameras/);
  await s.startLive('cam2', 'rtsp://cam/stream1');
  await s.startLive('cam3', 'rtsp://cam3/stream1');   // the live input is made once
  assert.strictEqual(calls.filter((c) => c.url.endsWith('/live_inputs')).length, 1);
  assert.strictEqual(calls[0].auth, 'Bearer tok');
  assert.ok(spawned.at(-1).includes('-c:v') && spawned.at(-1)[spawned.at(-1).indexOf('-c:v') + 1] === 'copy');
  assert.strictEqual(spawned.at(-1).at(-1), 'rtmps://live.cloudflare.com:443/live/SECRETKEY');
  assert.strictEqual(s.liveUrl(), 'https://customer-abc123.cloudflarestream.com/live1/manifest/video.m3u8');
  assert.ok(!JSON.stringify(s.view()).includes('SECRETKEY'));
  s.stopLive();
  assert.strictEqual(s.liveUrl(), null); assert.strictEqual(s.cfg.on, false);
});

test('recorded: upload a camera once, then the screen gets playable addresses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  fs.mkdirSync(path.join(dir, 'catalogue', 'proxies', 'cam1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'catalogue', 'proxies', 'cam1', 'a.mp4'), 'x'); fs.writeFileSync(path.join(dir, 'catalogue', 'proxies', 'cam1', 'b.mp4'), 'x');
  const calls = [], s = new Stream({ env, fetchFn: fakeFetch(calls) });
  const video = [{ name: 'cam1', file: 'video/cam1/b.mp4', offset: 600, duration: 300 }, { name: 'cam1', file: 'video/cam1/a.mp4', offset: 0, duration: 600 }, { name: 'cam2', file: 'video/cam2/a.mp4', offset: 0, duration: 900 }];
  await s.upload('rec', dir, 'cam1', video);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(s.cfg.customer, 'abc123');   // learnt from the upload
  const v = s.screenVideo(dir, 'cam1');
  assert.deepStrictEqual(v.map((g) => g.offset), [0, 600]);
  assert.match(v[0].hls, /^https:\/\/customer-abc123\.cloudflarestream\.com\/vid1\/manifest\/video\.m3u8$/);
  assert.strictEqual(s.screenVideo(dir, 'cam2'), null);
});
