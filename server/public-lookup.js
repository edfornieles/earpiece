// "Look me up" (optional, at the end of the sign-up's consent page): with the person's say-so, Gemini searches the web
// for their public work, using only their name and the links they gave us. They then see what was found and confirm,
// change or remove each line, or say "that's not me". Only what they confirm reaches their profile and Mother.
// Never their email; never private life: the prompt keeps to work and leaves out sensitive things.

const PROMPT = (name, links) => `Search the web for the public work of this person, who has just agreed to be looked up for an artwork they are taking part in.

Name: ${name}
${links.length ? `Links they gave us (start here; these are certainly them):\n${links.map((l) => '- ' + l).join('\n')}` : 'They gave no links.'}

Find what they do and make: their work, projects, writing, exhibitions, roles, and the subjects and ideas they return to, as they present them publicly.
Only include something if you are confident it is this person (the links they gave are certain; a common name is not). If there are several people with this name and nothing ties one to the links, say so and list nothing.

Never include, even if it is public: health, sexuality, religion, political views or affiliations, ethnicity, family, relationships, children, home address or location below city level, money, legal matters, or anything about other people.

Reply with JSON only, no other text:
{"found": true|false, "confidence": "high"|"medium"|"low", "who": "one plain sentence on who they are publicly", "items": [{"text": "one short plain sentence, written to them as 'you' (e.g. 'You write about…')", "source": "the website it came from, e.g. dazeddigital.com"}], "note": "if not found or unsure, one sentence on why"}
At most 8 items, each under 200 characters.`;

const MODELS = () => [process.env.GEMINI_SEARCH_MODEL || 'gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest'];

function cleanLinks(raw) {
  return String(raw || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 6)
    .map((x) => /^@[\w.]{1,40}$/.test(x) ? x : /^(https?:\/\/)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(x) ? (x.startsWith('http') ? x : 'https://' + x) : null)
    .filter(Boolean).map((x) => x.slice(0, 200));
}
// Their answer, as JSON, from text that may be wrapped in ``` fences or sentences.
function parse(text) {
  const t = String(text || ''), a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw Error('No answer came back.');
  const d = JSON.parse(t.slice(a, b + 1));
  const items = (Array.isArray(d.items) ? d.items : []).map((x) => ({ text: String(x?.text || '').replace(/\s+/g, ' ').trim().slice(0, 240), source: String(x?.source || '').trim().slice(0, 80) })).filter((x) => x.text).slice(0, 8);
  return { found: !!d.found && items.length > 0, confidence: ['high', 'medium', 'low'].includes(d.confidence) ? d.confidence : 'low', who: String(d.who || '').trim().slice(0, 300), items, note: String(d.note || '').trim().slice(0, 300) };
}

class PublicLookup {
  constructor({ key = () => process.env.GEMINI_API_KEY, fetchFn = fetch, log = () => {} } = {}) { Object.assign(this, { key, fetchFn, log }); }
  available() { return !!this.key(); }
  async search({ name, links = [] }) {
    if (!this.key()) throw Error('Searching is not switched on.');
    let last = null;
    for (let round = 0; round < 2; round++) for (const model of MODELS()) {
      try {
        const r = await this.fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(this.key())}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(90000),
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: PROMPT(name, links) }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.2 } }),
        });
        const d = await r.json();
        if (!r.ok) throw Error(d.error?.message || `Gemini ${r.status}`);
        const out = parse(d.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join(''));
        out.sources = (d.candidates?.[0]?.groundingMetadata?.groundingChunks || []).map((c) => c.web?.title).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).slice(0, 10);
        out.model = model;
        return out;
      } catch (e) { last = e; await new Promise((res) => setTimeout(res, round ? 4000 : 800)); }
    }
    throw last;
  }
}

module.exports = { PublicLookup, cleanLinks, parse, PROMPT };
