export { Talk } from './talk.js';
export { Listen } from './listen.js';
// Mother's public sign-up on Cloudflare. See wrangler.jsonc for how it fits with the studio Mac.
// Pages: /signup/ (sign-up), /signup/book (their sessions). API: /signup/api/*. The conversation: /signup/voice (to the Mac).
// The Mac syncs through /signup/sync/* with the shared SYNC_KEY.

const ORIGIN_DEFAULT = 'https://earpiece.edfornieles.com';   // the Mac, through the tunnel (not routed to this Worker)
const MAX_PHOTO = 3e6, MIN_PHOTO = 2000;
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const now = () => new Date().toISOString();
const clean = (s, n) => String(s ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim().slice(0, n);
const line = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function cfg(env, key, fallback = null) { const r = await env.DB.prepare('SELECT value FROM config WHERE key = ?').bind(key).first(); return r ? JSON.parse(r.value) : fallback; }
const setCfg = (env, key, value) => env.DB.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, JSON.stringify(value));
async function person(env, token) { if (!token || typeof token !== 'string') return null; const r = await env.DB.prepare('SELECT data FROM people WHERE token = ?').bind(token).first(); return r ? JSON.parse(r.data) : null; }
const savePerson = (env, p, imported = null) => imported == null
  ? env.DB.prepare('INSERT INTO people (token, id, email, data, imported, updated) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT(token) DO UPDATE SET data = excluded.data, email = excluded.email, updated = excluded.updated').bind(p.token, p.id, p.email || '', JSON.stringify(p), now())
  : env.DB.prepare('INSERT INTO people (token, id, email, data, imported, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET data = excluded.data, email = excluded.email, imported = excluded.imported, updated = excluded.updated').bind(p.token, p.id, p.email || '', JSON.stringify(p), imported, now());
const event = (env, token, type, data) => env.DB.prepare('INSERT INTO events (token, type, data, at) VALUES (?, ?, ?, ?)').bind(token, type, JSON.stringify(data), now());

// Is the Mac reachable (for the conversation with Mother)? Asked at most every 20 s per Worker instance.
let macCheck = { at: 0, ok: false, voice: false };
async function mac(env, token) {
  const origin = env.ORIGIN || ORIGIN_DEFAULT;
  if (Date.now() - macCheck.at < 20000 && !token) return macCheck;
  try {
    const r = await fetch(`${origin}/signup/api/ping${token ? '?t=' + encodeURIComponent(token) : ''}`, { signal: AbortSignal.timeout(4000) });
    const d = r.ok ? await r.json() : null;
    macCheck = { at: Date.now(), ok: !!d?.ok, voice: !!d?.voice }; return { ...macCheck, known: !!d?.known };
  } catch { macCheck = { at: Date.now(), ok: false, voice: false }; return { ...macCheck, known: false }; }
}

const slotEnd = (x) => { const m = +x.start.slice(0, 2) * 60 + +x.start.slice(3) + x.minutes; return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const pickSlot = (x) => ({ id: x.id, date: x.date, start: x.start, minutes: x.minutes, note: x.note || '' });

// What their own sessions page may see (as on the Mac: never other people).
async function publicView(env, p) {
  const slots = await cfg(env, 'slots', []), page = await cfg(env, 'page', {}), slot = (id) => slots.find((x) => x.id === id);
  const mine = p.booking && slot(p.booking.slot), asked = p.offer && slot(p.offer.slot);
  return { name: p.name, note: p.note || '', page, booking: mine ? pickSlot(mine) : null, offer: asked ? pickSlot(asked) : null, free: p.free || [],
    slots: slots.filter((x) => !x.closed || x.id === p.booking?.slot).map((x) => ({ ...pickSlot(x), left: Math.max(0, x.places - (x.held || 0)), mine: x.id === p.booking?.slot })),
    mail: !!(await cfg(env, 'mail', false)) };
}

function decodePhotos(d, required) {
  const source = d.photos || { front: d.photo }, out = {};
  for (const angle of ['front', 'left', 'right']) {
    const v = source?.[angle]; if (v == null || v === '') continue;
    if (typeof v !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(v)) throw Error('Please provide JPEG photos.');
    const bin = atob(v.split(',')[1]), bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (bytes.length < MIN_PHOTO || bytes.length > MAX_PHOTO || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw Error('A photo is invalid or too large. Please take it again.');
    out[angle] = bytes;
  }
  if (!out.front && required) throw Error('Please take a front photo.');
  return out;
}

async function submit(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || '?', hour = Date.now() - 3600e3;
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM hits WHERE ip = ? AND at > ?').bind(ip, hour).first();
  if ((n?.n || 0) >= 15) return json({ error: 'Too many sign-ups from this connection. Please try again later.' }, 429);
  let d; try { d = await request.json(); } catch { return json({ error: 'Something went wrong. Please try again.' }, 400); }
  if (d.website) return json({ ok: true, name: String(d.name || '') });   // a bot filled the hidden field
  const name = line(d.name, 80), email = line(d.email, 120).toLowerCase(), signature = line(d.signature, 80), consent = await cfg(env, 'consent', null);
  if (name.length < 2) throw Error('Please give your name.');
  if (!isEmail(email)) throw Error('Please give a valid email address.');
  if (d.adult !== true) throw Error('You need to be 18 or over to take part.');
  if (d.agree !== true) throw Error('Please read what taking part involves and tick to agree.');
  if (d.contact !== true) throw Error('Please agree that we can email you about the schedule.');
  if (!consent) throw Error('Sign-up is being set up. Please try again in a few minutes.');
  if (d.version !== consent.version) throw Error('The information about taking part has just been updated. Please reload the page and read it again.');
  if (signature.length < 2) throw Error('Please type your full name to sign.');
  if (typeof d.face !== 'boolean') throw Error('Please say whether you agree to face matching.');
  const photos = decodePhotos(d, d.face === true);
  const slots = await cfg(env, 'slots', []), free = [...new Set((Array.isArray(d.free) ? d.free : []).map(String))].filter((x) => slots.some((y) => y.id === x)).slice(0, 300);
  // Signing up again with the same email keeps their link (as on the Mac), and starts safety and the conversation afresh.
  const old = await env.DB.prepare('SELECT data FROM people WHERE email = ? ORDER BY updated DESC LIMIT 1').bind(email).first();
  const prev = old ? JSON.parse(old.data) : null;
  const id = prev?.id || crypto.randomUUID(), token = prev?.token || b64url(crypto.getRandomValues(new Uint8Array(18)));
  const keys = {};
  for (const [angle, bytes] of Object.entries(photos)) { keys[angle] = `photos/${token}/${Date.now()}-${angle}.jpg`; await env.FILES.put(keys[angle], bytes, { httpMetadata: { contentType: 'image/jpeg' } }); }
  const p = { ...(prev || {}), id, token, name, email, free, note: clean(d.availability, 1000), safety: null, talked: false, finished: false, booking: prev?.booking || null, offer: prev?.offer || null };
  await env.DB.batch([
    savePerson(env, p),
    event(env, token, 'submit', { id, token, name, email, phone: line(d.phone, 40), pronouns: line(d.pronouns, 40), adult: true, agree: true, contact: true, version: d.version,
      signature, face: d.face, free, availability: clean(d.availability, 1000), photos: keys, ip }),
    env.DB.prepare('INSERT INTO hits (ip, at) VALUES (?, ?)').bind(ip, Date.now()),
    env.DB.prepare('DELETE FROM hits WHERE at < ?').bind(hour),
  ]);
  const m = env.GEMINI_API_KEY ? { ok: true, voice: true } : await mac(env);
  return json({ ok: true, name, token, voice: m.ok && m.voice });
}

function ics(p, x, page, origin) {
  const t = (d, hm) => d.replace(/-/g, '') + 'T' + hm.replace(':', '') + '00', where = page.where || '';
  const esc = (v) => String(v).replace(/[\\;,]/g, (c) => '\\' + c).replace(/\n/g, '\\n');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Mother//Sign-up//EN', 'BEGIN:VTIMEZONE', 'TZID:Europe/London',
    'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0000', 'TZOFFSETTO:+0100', 'TZNAME:BST', 'DTSTART:19700329T010000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT',
    'BEGIN:STANDARD', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0000', 'TZNAME:GMT', 'DTSTART:19701025T020000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT',
    `UID:${x.id}-${p.id}@mother`, `DTSTAMP:${now().replace(/[-:]/g, '').slice(0, 15)}Z`, `DTSTART;TZID=Europe/London:${t(x.date, x.start)}`, `DTEND;TZID=Europe/London:${t(x.date, slotEnd(x))}`,
    `SUMMARY:${esc('Mother' + (x.note ? ' (' + x.note + ')' : ''))}`, ...(where ? [`LOCATION:${esc(where)}`] : []),
    `DESCRIPTION:${esc('Your session of Mother. Please arrive a few minutes early. Your page: ' + origin + '/signup/book?t=' + p.token)}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}

async function booking(request, env, url) {
  const p = await person(env, url.searchParams.get('t'));
  if (!p) return json({ error: 'This link does not work any more. Reply to our email and we will send you a new one.' }, 404);
  if (request.method === 'POST') {
    const d = await request.json().catch(() => ({})), slots = await cfg(env, 'slots', []);
    if (d.op === 'free') {
      p.free = [...new Set((Array.isArray(d.slots) ? d.slots : []).map(String))].filter((x) => slots.some((y) => y.id === x)).slice(0, 300);
      if (typeof d.note === 'string') p.note = clean(d.note, 1000);
    } else if (d.op === 'confirm' || d.op === 'decline') {
      if (!p.offer) throw Error('There is nothing to confirm right now.');
      const x = slots.find((y) => y.id === p.offer.slot); if (!x) throw Error('That session has been taken off the schedule. We will be in touch.');
      if (d.op === 'confirm') { p.booking = { slot: x.id, at: now(), by: 'confirmed' }; p.offer = null; }
      else { p.free = (p.free || []).filter((y) => y !== x.id); (p.declined ||= []).push({ slot: x.id, at: now() }); p.offer = null; }
    } else if (d.op === 'cancel') { p.booking = null; }
    else throw Error('Something went wrong. Please reload the page.');
    await env.DB.batch([savePerson(env, p), event(env, p.token, 'booking', { op: d.op, slots: p.free, note: p.note })]);
  }
  return json(await publicView(env, p));
}

async function sync(request, env, url, path) {
  if (!env.SYNC_KEY || request.headers.get('x-sync-key') !== env.SYNC_KEY) return json({ error: 'no' }, 403);
  if (path === '/signup/sync/events') {   // the Mac: everything after its last applied event (which acknowledges the ones before)
    const after = Number(url.searchParams.get('after')) || 0;
    if (after > 0) {   // forget what the Mac has: the photos (now on the Mac) and the events
      const done = await env.DB.prepare("SELECT data FROM events WHERE seq <= ? AND type = 'submit'").bind(after).all();
      for (const r of done.results || []) for (const key of Object.values(JSON.parse(r.data).photos || {})) await env.FILES.delete(key);
      await env.DB.prepare('DELETE FROM events WHERE seq <= ?').bind(after).run();
      await setCfg(env, 'applied', after).run();
    }
    const rows = await env.DB.prepare('SELECT seq, token, type, data, at FROM events WHERE seq > ? ORDER BY seq LIMIT 50').bind(after).all();
    return json({ events: (rows.results || []).map((r) => ({ ...r, data: JSON.parse(r.data) })) });
  }
  if (path === '/signup/sync/file') {   // a photo, for the Mac to keep with their registration
    const key = url.searchParams.get('key') || ''; if (!/^photos\/[\w-]+\/[\w.-]+\.jpg$/.test(key)) return json({ error: 'no' }, 400);
    const o = await env.FILES.get(key); if (!o) return json({ error: 'gone' }, 404);
    return new Response(o.body, { headers: { 'content-type': 'image/jpeg' } });
  }
  if (path === '/signup/sync/state' && request.method === 'POST') {   // the Mac: page, consent, schedule, and everyone's state
    const d = await request.json(), applied = Number(d.applied) || 0, ops = [];
    for (const k of ['page', 'consent', 'principles', 'limits', 'explain', 'slots', 'mail', 'guide', 'brief', 'voice', 'model']) if (d.config?.[k] !== undefined) ops.push(setCfg(env, k, d.config[k]));
    // Someone who has done something here the Mac hasn't applied yet keeps their version until the next sync.
    const waiting = new Set(((await env.DB.prepare('SELECT DISTINCT token FROM events WHERE seq > ?').bind(applied).all()).results || []).map((r) => r.token));
    const seen = new Set();
    for (const p of d.people || []) {
      if (!p?.token || !p.id) continue; seen.add(p.token);
      if (!waiting.has(p.token)) { const here = await person(env, p.token); ops.push(savePerson(env, { ...p, talksOn: here?.talksOn, talksToday: here?.talksToday }, 1)); }
    }
    const known = (await env.DB.prepare('SELECT token FROM people WHERE imported = 1').all()).results || [];
    for (const r of known) if (!seen.has(r.token) && !waiting.has(r.token)) ops.push(env.DB.prepare('DELETE FROM people WHERE token = ?').bind(r.token));   // removed on the Mac
    for (let i = 0; i < ops.length; i += 50) await env.DB.batch(ops.slice(i, i + 50));
    return json({ ok: true, people: seen.size, waiting: waiting.size });
  }
  return json({ error: 'no' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname, asset = (p, headers = {}) => env.ASSETS.fetch(new Request(new URL(p, url), request)).then((r) => { const h = new Headers(r.headers); for (const [k, v] of Object.entries(headers)) h.set(k, v); return new Response(r.body, { status: r.status, headers: h }); });
    // The route (mother.edfornieles.com/signup*) also catches Mother's own pages that start with "signup",
    // such as the desk's /signups list: pass those straight through to the Mac.
    if (path !== '/signup' && !path.startsWith('/signup/') && !path.startsWith('/signup-api/')) return fetch(request);
    try {
      if (path === '/signup') return Response.redirect(new URL('/signup/' + url.search, url), 301);
      if (path === '/signup/') return asset('/signup.html', { 'cache-control': 'no-store' });
      if (path === '/signup/book') return asset('/book.html', { 'cache-control': 'no-store' });
      if (path === '/signup/listen' || path === '/signup/listen/') return path.endsWith('/') ? asset('/listen.html', { 'cache-control': 'no-cache' }) : Response.redirect(new URL('/signup/listen/' + url.search, url), 301);
      // The screened recording's sound files come from the Mac; Cloudflare keeps a copy so many phones don't load the studio's connection.
    if (path.startsWith('/signup/listen/audio/')) return fetch(request, { cf: { cacheEverything: true, cacheTtl: 86400 } });
    if (path === '/signup/listen/ws' || path === '/signup/listen/source') return env.LISTEN.get(env.LISTEN.idFromName('gallery')).fetch(request);   // public listening relay (listen.js)
      if (['/signup/audio.js', '/signup/worklets.js', '/signup/stendig.css'].includes(path)) return asset(path.replace('/signup', ''), { 'cache-control': 'no-cache' });
      if (path === '/signup/voice') {   // the spoken conversation: here (one Durable Object per person), or on the Mac if no Gemini key is set here
        if (request.headers.get('upgrade') !== 'websocket') return json({ error: 'no' }, 400);
        if (!env.GEMINI_API_KEY) return fetch(new Request((env.ORIGIN || ORIGIN_DEFAULT) + path + url.search, request));
        const token = url.searchParams.get('t') || ''; if (!/^[\w-]{16,40}$/.test(token)) return json({ error: 'no' }, 400);
        return env.TALK.get(env.TALK.idFromName(token)).fetch(request);
      }
      if (path.startsWith('/signup/sync/')) return sync(request, env, url, path);
      if (path === '/signup/api/info') {
        const today = now().slice(0, 10), m = env.GEMINI_API_KEY ? { ok: true, voice: true } : await mac(env), consent = await cfg(env, 'consent', null);
        if (!consent) return json({ error: 'Sign-up is being set up. Please try again in a few minutes.' }, 503);
        const slots = await cfg(env, 'slots', []);
        return json({ page: await cfg(env, 'page', {}), consent: consent.text, version: consent.version, voice: m.ok && m.voice, principles: await cfg(env, 'principles', []), limits: await cfg(env, 'limits', []),
          explain: await cfg(env, 'explain', null), slots: slots.filter((x) => !x.closed && x.date >= today).map((x) => ({ id: x.id, date: x.date, start: x.start, minutes: x.minutes, note: x.note || '', left: Math.max(0, x.places - (x.held || 0)) })) });
      }
      if (path === '/signup/api/me') {
        const p = await person(env, url.searchParams.get('t')); if (!p) return json({ error: 'This link is not valid. Please sign up again.' }, 404);
        const m = env.GEMINI_API_KEY ? { ok: true, voice: true, known: true } : await mac(env, p.token);
        return json({ name: p.name, talked: !!p.talked, finished: !!p.finished, voice: m.ok && m.voice && m.known, safety: p.safety || null });
      }
      if (path === '/signup/api/safety' && request.method === 'POST') {
        const p = await person(env, url.searchParams.get('t')); if (!p) return json({ error: 'This link is not valid.' }, 404);
        const d = await request.json().catch(() => ({})), principles = await cfg(env, 'principles', []), limitsList = await cfg(env, 'limits', []);
        p.safety ||= { principles: {}, limits: {}, allergies: '' };
        const ev = {};
        if (d.principle && principles.some((x) => x.id === d.principle)) { p.safety.principles = { ...(p.safety.principles || {}), [d.principle]: now() }; ev.principle = d.principle; }
        if (d.limits && typeof d.limits === 'object') {
          const limits = {}; for (const x of limitsList) if (['yes', 'ask', 'no'].includes(d.limits[x.id])) limits[x.id] = d.limits[x.id];
          p.safety.limits = limits; p.safety.allergies = String(d.allergies || '').slice(0, 300).trim(); p.safety.limitsAt = now(); ev.limits = limits; ev.allergies = p.safety.allergies;
        }
        await env.DB.batch([savePerson(env, p), event(env, p.token, 'safety', ev)]);
        return json({ ok: true, safety: p.safety });
      }
      if (path === '/signup/api/submit' && request.method === 'POST') return submit(request, env);
      if (path === '/signup/api/booking' || path === '/signup-api/booking') return booking(request, env, url);
      if (path === '/signup/api/calendar') {
        const p = await person(env, url.searchParams.get('t')), slots = await cfg(env, 'slots', []), x = p?.booking && slots.find((y) => y.id === p.booking.slot);
        if (!x) return new Response('No confirmed session.', { status: 404 });
        return new Response(ics(p, x, await cfg(env, 'page', {}), url.origin), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="mother.ics"' } });
      }
      if (path === '/signup/api/explain') {   // Mother's voice explaining a safety principle: made on the Mac, shipped with these pages
        const id = url.searchParams.get('id') || ''; if (!/^[a-z]+$/.test(id)) return json({ error: 'no' }, 404);
        return asset(`/explain/${id}.mp3`, { 'cache-control': url.searchParams.get('v') ? 'public, max-age=31536000, immutable' : 'no-cache', 'content-type': 'audio/mpeg' });
      }
      return new Response('Not found', { status: 404 });
    } catch (e) { return json({ error: e.message || 'Something went wrong. Please try again.' }, 400); }
  },
};
