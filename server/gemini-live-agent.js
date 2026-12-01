// Live mode on Google's Gemini Live API, as an alternative to OpenAI Realtime (live-agent.js).
// Same constructor and methods as LiveAgent, so server.js can use either. The phone's microphone
// streams straight in (24 kHz PCM); Gemini decides when the person has finished, answers in speech
// (24 kHz PCM), and stops by itself when they talk over it.
// Differences from the OpenAI version: no camera pictures and no camera tool (text notes only), and the
// instructions are fixed for the session (room changes arrive as notes instead).
// Free tier: Google may use what is sent to improve its products. Check before using it with the public.
const WebSocket = require('ws');

const HOST = 'generativelanguage.googleapis.com';
const EVENT_GAP_MS = 8000;

// The newest model that can hold a live audio conversation, unless GEMINI_LIVE_MODEL names one.
async function pickModel(key, fetchFn = fetch) {
  if (process.env.GEMINI_LIVE_MODEL) return process.env.GEMINI_LIVE_MODEL;
  const r = await fetchFn(`https://${HOST}/v1beta/models?pageSize=1000&key=${encodeURIComponent(key)}`);
  if (!r.ok) throw new Error(`Gemini: could not list models (${r.status}). Check GEMINI_API_KEY.`);
  // conversation models only (not transcribe / translate / robotics / extended thinking), newest version first, previews last
  const live = ((await r.json()).models || []).filter(m => (m.supportedGenerationMethods || []).includes('bidiGenerateContent') &&
    !/transcribe|translate|robotics|thinking/.test(m.name));
  const version = m => parseFloat((m.name.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1]) || 0;
  const stable = m => /preview|exp/.test(m.name) ? 0 : 1;
  live.sort((a, b) => version(b) - version(a) || stable(b) - stable(a) || b.name.localeCompare(a.name));
  if (!live.length) throw new Error('Gemini: this key has no model that supports live audio.');
  return live[0].name.replace(/^models\//, '');
}

class GeminiLiveAgent {
  constructor({ key, model, voice, instructions, hooks, WS = WebSocket, fetchFn }) {
    Object.assign(this, { key, model, voice: voice || 'Kore', instructions, h: hooks, WS, fetchFn });
    this.ws = null; this.ready = false; this.responding = false; this.userSpeaking = false; this.busy = false;
    this.closed = false; this.cancelled = false; this.generation = 0; this.lastEventAt = 0; this.doneAt = 0;
    this.heardText = ''; this.saidText = ''; this.handle = null;
  }
  async open() {
    try { if (!this.model) this.model = await pickModel(this.key, this.fetchFn); }
    catch (e) { return this.fail(e.message); }
    if (this.closed) return;
    const ws = new this.WS(`wss://${HOST}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(this.key)}`);
    this.ws = ws;
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.fail('Gemini live voice did not become ready.', true), 10000);
    ws.on('open', () => {
      this.send({ setup: {
        model: `models/${this.model}`,
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } } },
        systemInstruction: { parts: [{ text: this.instructions || '' }] },
        inputAudioTranscription: {}, outputAudioTranscription: {},
        realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500, prefixPaddingMs: 300 } },
        contextWindowCompression: { slidingWindow: {} },   // lets a session run past the usual audio limit
        sessionResumption: this.handle ? { handle: this.handle } : {},
        ...(this.h.functions?.length ? { tools: [{ functionDeclarations: this.h.functions }] } : {}),
      } });
      this.h.log('live_open', { provider: 'gemini', model: this.model, voice: this.voice });
    });
    ws.on('message', (d) => { let m; try { m = JSON.parse(d.toString()); } catch { return; } this.onMessage(m); });
    ws.on('close', (code, why) => { if (!this.closed && this.ws === ws) this.fail(`Gemini live voice disconnected (${code}${why?.length ? ': ' + why : ''}).`, true); });
    ws.on('error', (error) => { if (!this.closed && this.ws === ws) this.fail(error.message, true); });
  }
  send(o) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(o)); }
  close() { this.closed = true; clearTimeout(this.watchdog); try { this.ws?.close(); } catch {} }
  fail(message, retry = false) {
    if (this.closed) return;
    if (retry && this.wasReady && (this.reconnects || 0) < 3) {
      this.reconnects = (this.reconnects || 0) + 1;
      this.h.log('live_reconnect', { provider: 'gemini', why: message, attempt: this.reconnects });
      clearTimeout(this.watchdog);
      const old = this.ws; this.ws = null; try { old?.removeAllListeners?.(); old?.close(); } catch {}
      Object.assign(this, { ready: false, responding: false, busy: false, userSpeaking: false, reconnecting: true });
      setTimeout(() => { if (!this.closed) this.open(); }, 500);
      return;
    }
    this.h.log('live_error', { provider: 'gemini', error: message });
    this.close();
    this.h.fallback?.(message);
  }

  get talking() { if (this.userSpeaking && Date.now() - (this.heardAt || 0) > 2500) this.userSpeaking = false; return this.userSpeaking; }
  append(pcm) { if (this.ready) this.send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=24000', data: Buffer.from(pcm).toString('base64') } } }); }
  text(text, respond = true) { this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: respond } }); }

  onMessage(m) {
    if (this.closed) return;
    if (m.setupComplete) {
      clearTimeout(this.watchdog); this.ready = true; this.wasReady = true; this.h.log('live_ready', { provider: 'gemini' });
      if (this.reconnecting) { this.reconnecting = false; this.nextTurn(); } else this.onReady?.();
      return;
    }
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) this.handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) { this.h.log('live_goaway', { provider: 'gemini', timeLeft: m.goAway.timeLeft }); return; }
    if (m.usageMetadata) this.h.log('live_usage', { provider: 'gemini', tokens: m.usageMetadata.totalTokenCount });
    if (m.toolCall?.functionCalls?.length) {   // Mother signalled something (e.g. moving on to the next part)
      const functionResponses = m.toolCall.functionCalls.map(c => {
        let response; try { response = this.h.call?.(c.name, c.args || {}) || { ok: true }; } catch (e) { response = { error: e.message }; }
        return { id: c.id, name: c.name, response };
      });
      this.send({ toolResponse: { functionResponses } });
      return;
    }
    const c = m.serverContent;
    if (!c) return;
    if (c.inputTranscription?.text) { this.heardText += c.inputTranscription.text; this.userSpeaking = !this.responding; this.heardAt = Date.now(); }
    if (c.interrupted) {   // they talked over Mother: Gemini has already stopped; drop what is still queued
      this.generation++;
      this.flushSaid(); this.responding = false; this.cancelled = false;
      this.h.speechStarted();
      this.h.responseDone();
      return;
    }
    for (const part of c.modelTurn?.parts || []) {
      if (!part.inlineData?.data || !/^audio\//.test(part.inlineData.mimeType || '')) continue;
      if (!this.responding) { this.responding = true; this.userSpeaking = false; this.flushHeard(); }
      if (!this.cancelled) this.h.audio(Buffer.from(part.inlineData.data, 'base64'));
    }
    if (c.outputTranscription?.text && !this.cancelled) this.saidText += c.outputTranscription.text;
    if (c.turnComplete) {
      this.flushHeard(); this.flushSaid();
      this.responding = false; this.userSpeaking = false; this.cancelled = false; this.doneAt = Date.now();
      this.h.responseDone();
      this.nextTurn();
    }
  }
  flushHeard() { const t = this.heardText.replace(/\s+/g, ' ').trim(); this.heardText = ''; if (t) this.h.heard(t); }
  flushSaid() { const t = this.saidText.replace(/<no speech>|\{pause\}/gi, '').replace(/\s+/g, ' ').trim(); this.saidText = ''; if (t) this.h.said(t); }   // Gemini sometimes transcribes silence as markup

  // Ask for a reply now (play started, or something happened). Uses the tracking note but no pictures.
  async respond(reason, note = '') {
    if (this.closed || !this.ready || this.talking || this.h.canSpeak?.() === false) return;
    if (this.responding || this.busy) return;
    const generation = this.generation;
    this.busy = true;
    try {
      const seen = this.h.see ? await this.h.see().catch(() => null) : null;
      if (this.closed || this.talking || generation !== this.generation || this.h.canSpeak?.() === false) return;
      const text = [seen?.note && `[What you see right now (camera tracking): ${seen.note}]`, note].filter(Boolean).join('\n') || '[Continue.]';
      this.responding = true;
      this.text(text);
      this.h.log('live_turn', { provider: 'gemini', reason });
    } finally { this.busy = false; }
  }
  nextTurn() {
    if (this.closed || this.talking || this.responding || this.busy) return;
    if (this.pendingSay) { const text = this.pendingSay; this.pendingSay = null; this.say(text); return; }
    if (this.pendingEvent) { const event = this.pendingEvent; this.pendingEvent = null; if (Date.now() - this.doneAt >= 6000) this.event(event); }
  }
  event(text) {
    if (!this.ready) return;
    if (this.responding || this.talking || this.busy) { this.pendingEvent = text; return; }
    if (Date.now() - this.lastEventAt < EVENT_GAP_MS || Date.now() - this.doneAt < 6000) return;
    this.lastEventAt = Date.now();
    this.respond('event', `[${text}]`);
  }
  // A line typed at the desk, in Mother's live voice. Cuts in if Mother is mid-sentence.
  say(text) {
    if (!this.ready || this.closed) return;
    if (this.responding || this.busy) { this.pendingSay = text; this.cancel(); return; }
    this.responding = true;
    this.text(`[Say exactly this, and nothing else: ${text}]`);
  }
  // Gemini has no "stop" message: mute the rest of this reply; the next turn starts when it ends.
  cancel() { this.generation++; if (this.responding) this.cancelled = true; }
  // Instructions are fixed per session; pass the change on as a note without asking for a reply.
  setInstructions(text) { if (text === this.instructions) return; this.instructions = text; if (this.ready) this.text(`[Updated briefing, for the rest of this session:]\n${text}`, false); }
}
module.exports = { GeminiLiveAgent, pickModel };
