const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GeminiLiveAgent, pickModel } = require('../gemini-live-agent');

function setup(t) {
  const sent = [], audio = [], heard = [], said = [], events = [];
  const agent = new GeminiLiveAgent({ model: 'm', hooks: {
    audio: pcm => audio.push(pcm), heard: x => heard.push(x), said: x => said.push(x),
    speechStarted: () => events.push('speechStarted'), responseDone: () => events.push('done'),
    fallback: x => events.push('fallback:' + x), log() {},
  } });
  agent.ws = { readyState: 1, send: b => sent.push(JSON.parse(b)), close() {} };
  agent.ready = true;
  t.after(() => agent.close());
  return { agent, sent, audio, heard, said, events };
}

test('microphone audio goes to Gemini as 24 kHz PCM', t => {
  const { agent, sent } = setup(t);
  agent.append(Buffer.from([1, 0, 2, 0]));
  assert.deepEqual(sent[0], { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } } });
});

test('a reply plays, and what was heard and said reach the transcript in order', t => {
  const { agent, audio, heard, said, events } = setup(t);
  agent.onMessage({ serverContent: { inputTranscription: { text: 'Hello ' } } });
  agent.onMessage({ serverContent: { inputTranscription: { text: 'there' } } });
  agent.onMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } }] } } });
  assert.deepEqual(heard, ['Hello there']);
  agent.onMessage({ serverContent: { outputTranscription: { text: 'Hi, ' } } });
  agent.onMessage({ serverContent: { outputTranscription: { text: 'welcome.' } } });
  agent.onMessage({ serverContent: { turnComplete: true } });
  assert.deepEqual(audio, [Buffer.from([1, 0, 2, 0])]);
  assert.deepEqual(said, ['Hi, welcome.']);
  assert.deepEqual(events, ['done']);
  assert.equal(agent.responding, false);
});

test('talking over Mother stops her and clears what is queued', t => {
  const { agent, events } = setup(t);
  agent.onMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQA=' } }] } } });
  agent.onMessage({ serverContent: { interrupted: true } });
  assert.deepEqual(events, ['speechStarted', 'done']);
  assert.equal(agent.responding, false);
});

test('a desk line said mid-reply waits for the reply to be muted and finish, then is spoken', t => {
  const { agent, sent, audio } = setup(t);
  agent.onMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQA=' } }] } } });
  agent.say('Please stop there.');
  agent.onMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AgA=' } }] } } });
  assert.equal(audio.length, 1);   // the rest of the old reply is muted
  agent.onMessage({ serverContent: { turnComplete: true } });
  assert.match(sent.at(-1).clientContent.turns[0].parts[0].text, /Say exactly this, and nothing else: Please stop there\./);
});

test('the newest conversation model is picked when none is named', async () => {
  const fetchFn = async () => ({ ok: true, json: async () => ({ models: [
    { name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-live-2.5-flash', supportedGenerationMethods: ['bidiGenerateContent'] },
    { name: 'models/gemini-2.5-flash-native-audio-latest', supportedGenerationMethods: ['bidiGenerateContent'] },
    { name: 'models/gemini-3.1-flash-live-preview', supportedGenerationMethods: ['bidiGenerateContent'] },
    { name: 'models/gemini-3.8-live', supportedGenerationMethods: ['bidiGenerateContent'] },
    { name: 'models/gemini-3.8-live-extended-thinking', supportedGenerationMethods: ['bidiGenerateContent'] },
    { name: 'models/gemini-3.9-transcribe-live', supportedGenerationMethods: ['bidiGenerateContent'] },
  ] }) });
  const saved = process.env.GEMINI_LIVE_MODEL; delete process.env.GEMINI_LIVE_MODEL;
  try { assert.equal(await pickModel('k', fetchFn), 'gemini-3.8-live'); }
  finally { if (saved) process.env.GEMINI_LIVE_MODEL = saved; }
});

test('a function Mother calls reaches the hook, and its answer goes back to Gemini', t => {
  const calls = [], sent = [];
  const agent = new GeminiLiveAgent({ model: 'm', hooks: { call: (name, args) => { calls.push([name, args]); return { ok: true, part: args.part }; }, log() {} } });
  agent.ws = { readyState: 1, send: b => sent.push(JSON.parse(b)), close() {} }; agent.ready = true;
  t.after(() => agent.close());
  agent.onMessage({ toolCall: { functionCalls: [{ id: 'c1', name: 'move_to_part', args: { part: 'safety' } }] } });
  assert.deepEqual(calls, [['move_to_part', { part: 'safety' }]]);
  assert.deepEqual(sent[0], { toolResponse: { functionResponses: [{ id: 'c1', name: 'move_to_part', response: { ok: true, part: 'safety' } }] } });
});
