// Mother — command system
// Phones (participants) <-> control room (director), two-way audio over WebSocket.
// An AI director runs each phone on its own (OpenAI + the Watercooler voice); the human director can cut in.
// Cameras are recorded at full quality and shown live. Each session is one folder with audio, video,
// transcript, log and edit-ready exports (subtitles, markers, a timeline for Resolve/Premiere).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// ---------- .env ----------
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const ai = require('./ai');
const { loadConfig, Camera } = require('./cameras');
const { exportSession } = require('./exports');
const { loadRoomMics, RoomMics } = require('./roommics');
const { Registry, decodePhotos } = require('./registry');
const { ProgramStore, ProgramRunner } = require('./programs');
const { generateProgram } = require('./program-drafts');
const { RoomObserver, analyseFrame } = require('./room');
let generatingProgram=false;
const programStore = new ProgramStore(path.join(__dirname, 'programs'));
let programRunner;

const PORT = Number(process.env.PORT || 8080);
const RATE = 24000;
const INITIAL_PHONE_COUNT = Math.max(1, Math.min(65535, Math.floor(Number(process.env.MAX_PHONES) || 4)));
const IDLE_SECS = Number(process.env.AI_IDLE_SECS || 20);
const DEFAULT_MODE = process.env.AI_MODE || 'auto';
const BRIEF_FILE = path.join(__dirname, 'brief.txt');
const REC_ROOT = path.join(__dirname, 'recordings');

// Keys stay the same between runs, so dedicated phones and bookmarks keep working.
const KEYS_FILE = path.join(__dirname, '.keys.json');
let keys = {};
try { keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')); } catch {}
keys.phone = process.env.PHONE_KEY || keys.phone || crypto.randomBytes(4).toString('hex');
keys.control = process.env.CONTROL_KEY || keys.control || crypto.randomBytes(4).toString('hex');
keys.monitor = process.env.MONITOR_KEY || keys.monitor || crypto.randomBytes(4).toString('hex');   // camera screens: watch only
keys.join = process.env.JOIN_KEY || keys.join || crypto.randomBytes(4).toString('hex');            // registration: can only sign up
if (!process.env.PHONE_KEY) fs.writeFileSync(KEYS_FILE, JSON.stringify({ phone: keys.phone, control: keys.control, monitor: keys.monitor, join: keys.join }));
const PHONE_KEY = keys.phone, CONTROL_KEY = keys.control, MONITOR_KEY = keys.monitor, JOIN_KEY = keys.join;
// Who may come in from outside the studio (logins through Cloudflare Access), and privacy mode. See access.js.
const { Access } = require('./access');
const access = new Access(path.join(__dirname, '.access.json')); access.start();
// The welcome email for people added to the team (mailer.js): sent from Gmail when GMAIL_USER and
// GMAIL_APP_PASSWORD are set. Its wording can be edited on the Team page (welcome-email.txt, not in git).
const mailer = require('./mailer');
const WELCOME_FILE = path.join(__dirname, 'welcome-email.txt');
const MAIL = { user: process.env.GMAIL_USER || '', pass: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''), fromName: process.env.MAIL_FROM_NAME || 'Mother' };
const DIRECTOR_URL = process.env.DIRECTOR_URL || 'https://mother.edfornieles.com';
const welcomeState = new Map();   // email -> { sending } or { error, at }: this run only; success is kept on the person (welcomedAt)
const welcomeTemplate = () => { try { return fs.readFileSync(WELCOME_FILE, 'utf8'); } catch { return mailer.DEFAULT_WELCOME; } };
function sendWelcome(email, by) {
  const u = access.cfg.users.find((x) => x.email === email); if (!u) throw Error('That person is not on the list.');
  if (!MAIL.user || !MAIL.pass) throw Error('Email is not set up yet: add GMAIL_USER and GMAIL_APP_PASSWORD to server/.env and restart Mother.');
  if (welcomeState.get(email)?.sending) return;
  const from = access.cfg.users.find((x) => x.email === by) || access.cfg.users.find((x) => x.role === 'owner');
  const mail = mailer.welcomeEmail({ name: u.name, email: u.email, role: u.role, inviter: from?.name || '', link: DIRECTOR_URL }, welcomeTemplate());
  welcomeState.set(email, { sending: true });
  mailer.sendMail({ to: u.email, ...mail }, MAIL).then(() => {
    welcomeState.delete(email); access.markWelcomed(email); logWho('welcome_sent', { to: email, by });
  }, (e) => {
    welcomeState.set(email, { error: e.message, at: Date.now() }); logWho('welcome_failed', { to: email, by, error: e.message });
  }).finally(accessChanged);
}
const remoteStreams = new Map();   // camera streams watched from outside the studio -> watched by an owner?

// Voice choices persist between runs.
const SETTINGS_FILE = path.join(__dirname, '.settings.json');
let settings = { voices: {}, styles: {} };
try { settings = { voices: {}, styles: {}, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch {}
const saveSettings = () => fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
let MAX_PHONES = Math.max(INITIAL_PHONE_COUNT, Math.min(65535, Math.floor(Number(settings.phoneCount) || 0)));
// The session's Mother sets the voice for every phone (a debrief keeps its own interviewer voice).
const voiceOf = (id) => sessions.get(Number(id))?.debrief?.voice || mothers.get(motherNow())?.voice || settings.voices[id] || ai.VOICES[0].name;
const styleOf = (id) => { const d = sessions.get(Number(id))?.debrief; return d ? { emotion: d.emotion || 'neutral', pitch: 0, speed: 1 } : { emotion: 'neutral', pitch: 0, speed: 1, ...(settings.styles[id] || {}) }; };

// ---------- session folder ----------
// Two modes, chosen by run.js. STANDBY: nothing is recorded; you prepare the next session (name, notes,
// documents, people), kept in recordings/_next. RECORDING: a new session folder, which takes over
// whatever was prepared. "Start session" and "End session" switch between them.
const STANDBY = process.env.EARPIECE_MODE !== 'record';
const NEXT_DIR = path.join(REC_ROOT, '_next');
const T0 = Date.now();
const stamp = STANDBY ? '_next' : new Date(T0 - new Date(T0).getTimezoneOffset() * 60000).toISOString().replace(/[:T]/g, '-').slice(0, 19);
const SESSION_DIR = STANDBY ? NEXT_DIR : path.join(REC_ROOT, stamp);
const AUDIO_DIR = path.join(SESSION_DIR, 'audio');
fs.mkdirSync(STANDBY ? NEXT_DIR : AUDIO_DIR, { recursive: true });
const clock = () => ((Date.now() - T0) / 1000).toFixed(2);
const session = { name: stamp, title: '', start_iso: new Date(T0).toISOString(), start_epoch_ms: T0, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, participants: [], cameras: [] };
const saveSession = () => fs.writeFileSync(path.join(SESSION_DIR, STANDBY ? 'next.json' : 'session.json'), JSON.stringify(session, null, 2));
// what was prepared in standby: title, notes, documents (people are adopted below)
const prepared = (() => { try { return JSON.parse(fs.readFileSync(path.join(NEXT_DIR, 'next.json'), 'utf8')); } catch { return null; } })();
if (prepared) for (const k of ['title', 'notes', 'documents', 'program', 'caregiver', 'actions']) if (prepared[k]) session[k] = prepared[k];
if (!STANDBY && session.actions) session.actions = session.actions.map((a) => ({ ...a, runs: [] }));   // rehearsals in standby do not count
// The four Mothers (mothers.js). The one chosen in standby performs the whole of the next session: it is fixed when
// recording starts. In standby, rehearsals use the Mother chosen for the next session.
const { Mothers } = require('./mothers');
const mothers = new Mothers(path.join(__dirname, 'mothers.json'), { voices: () => ai.VOICES.map((v) => v.name) });
if (!STANDBY) session.mother = mothers.next;
const motherNow = () => (STANDBY ? mothers.next : session.mother) || mothers.next;
let adopted = false;
if (!STANDBY && fs.existsSync(NEXT_DIR)) {   // a new recording takes over the prepared documents and people
  try {
    if (fs.existsSync(path.join(NEXT_DIR, 'documents'))) fs.renameSync(path.join(NEXT_DIR, 'documents'), path.join(SESSION_DIR, 'documents'));
    if (fs.existsSync(path.join(NEXT_DIR, 'people.json'))) fs.copyFileSync(path.join(NEXT_DIR, 'people.json'), path.join(SESSION_DIR, 'people.json'));
    fs.rmSync(NEXT_DIR, { recursive: true, force: true });
    adopted = true;
  } catch (e) { console.log('  ! could not take over the prepared session: ' + e.message); }
}

// ---------- people: everyone who takes part, with their details and documents (release forms etc.) ----------
// Kept in people.json in the session folder. Contact details stay there: the catalogue only uses names
// and whether a release is on file.
const readPeople = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'people.json'), 'utf8')); } catch { return []; } };
const writePeople = (dir, list) => fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify(list, null, 2));
let people = readPeople(SESSION_DIR);
const newPid = () => 'p' + crypto.randomBytes(3).toString('hex');
const savePeople = () => { writePeople(SESSION_DIR, people); toControls({ type: 'people', list: people }); };
const personBy = (pid) => people.find((x) => x.pid === pid);
function upsertPerson(d) {
  let x = d.pid && personBy(d.pid);
  if (!x) { x = { pid: d.pid || newPid(), name: '', contact: '', notes: '', release: false, files: [], visits: [], added: new Date().toISOString() }; people.push(x); }
  for (const k of ['name', 'contact', 'notes']) if (typeof d[k] === 'string') x[k] = d[k].slice(0, k === 'notes' ? 4000 : 200);
  if (typeof d.release === 'boolean') x.release = d.release;
  if ('next' in d) x.next = Number(d.next) >= 1 && Number(d.next) <= MAX_PHONES ? Number(d.next) : null;   // the phone they're assigned to
  if (typeof d.name === 'string') {   // keep names in the session record in step
    for (const v of session.participants) if (v.pid === x.pid) v.name = x.name;
    saveSession();
  }
  // a registered person's name, email and notes live on their registration too, so they follow them to later sessions
  if (x.registered && typeof registry !== 'undefined') registry.update(x.pid, { name: x.name, email: x.contact, notes: x.notes });
  savePeople();
  return x;
}
const safeName = (s) => String(s || '').normalize('NFKD').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'file';

// ---------- registrations (welcome station) ----------
const registry = new Registry(__dirname);
if (adopted) {   // registrations added to "the next session" now belong to this one
  for (const x of registry.list) for (const s of x.sessions) if (s.session === '_next') s.session = stamp;
  registry.save();
}
const regView = (x) => ({ pid: x.pid, number: x.number, name: x.name, email: x.email, face: x.face, registered: x.registered, notes: x.notes || '', sessions: x.sessions, photo: x.photo && fs.existsSync(path.join(__dirname, x.photo)) ? `/participants/${x.pid}/photo.jpg` : '/no-photo.svg', photoInfo: x.photoInfo || null, portrait: x.portrait ? `/participants/${x.pid}/portrait.jpg?v=${encodeURIComponent(x.portraitInfo?.at || '')}` : null, portraitInfo: x.portraitInfo || null, photos:Object.fromEntries(['front','left','right'].filter(a=>a==='front'||x.photos?.[a]).map(a=>[a,`/participants/${x.pid}/${a==='front'?'photo.jpg':'photo-'+a+'.jpg'}`])), signup: signupInfo(x.pid) });
// For the Participants page: their sign-up (booked session, the conversation with Mother) if they signed up online.
const signupInfo = (pid) => { const s = signupFor(pid); if (!s) return null; const x = s.booking && signups.slot(s.booking.slot), asked = s.offer && signups.slot(s.offer.slot);
  const label = (id) => { const y = signups.slot(id); return y ? slotWhen(y) : null; };
  const reg = registry.get(pid);
  return { id: s.id, createdAt: s.createdAt, invitedAt: s.invitedAt || null, freeAt: s.freeAt || null, note: s.availability || '',
    free: (s.free || []).map(label).filter(Boolean), offer: asked ? { when: slotWhen(asked), at: s.offer.at, by: s.offer.by } : null,
    bookedAt: s.booking?.at || null, bookedBy: s.booking?.by || null, cancelledAt: s.cancelledAt || null, declined: (s.declined || []).map((d) => ({ when: label(d.slot) || 'a session since removed', at: d.at })),
    attended: (reg?.sessions || []).map((r) => r.session), messages: s.messages || [], mailOn: mailOn(), phone: s.phone, pronouns: s.pronouns, talkLink: `${signupBase()}/signup/?t=${s.token}`, link: bookLink(s), booking: x ? slotWhen(x) : null, talk: s.conversation || null, talks: (s.conversations || []).length,
    safety: s.safety ? { ticked: PRINCIPLES.filter((p) => s.safety.principles?.[p.id]).map((p) => p.title), missing: PRINCIPLES.filter((p) => !s.safety.principles?.[p.id]).map((p) => p.title),
      no: LIMITS.filter((l) => s.safety.limits?.[l.id] === 'no').map((l) => l.label), ask: LIMITS.filter((l) => s.safety.limits?.[l.id] === 'ask').map((l) => l.label), allergies: s.safety.allergies || '', limitsDone: !!s.safety.limitsAt } : null }; };
const recentRegs = () => registry.list.filter((x) => Date.now() - Date.parse(x.registered) < 36 * 3600e3).map(regView);
// Connect a registration to a session — live or finished — optionally to one phone visit in it.
// The visit's earlier, unregistered record (e.g. the name typed on the phone) is folded into the registration.
function linkPerson(dir, rid, visitIdx = -1, how = 'linked by hand') {
  const live = path.basename(dir) === stamp;
  const reg = registry.get(rid); if (!reg) throw new Error('no such registration');
  const sj = live ? session : JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
  const plist = live ? people : readPeople(dir);
  const copied = registry.copyInto(dir, rid, safeName);
  let x = plist.find((y) => y.pid === rid);
  if (!x) { x = { pid: rid, name: '', contact: '', notes: '', release: false, files: [], visits: [], added: new Date().toISOString() }; plist.push(x); }
  Object.assign(x, { name: reg.name, contact: reg.email, release: true, registered: true, number: reg.number, face: reg.face, photo: copied.photo, ...(copied.portrait ? { portrait: copied.portrait } : {}), consent: copied.files.find((f) => /consent/.test(f.name))?.file || null });
  if (reg.notes && !x.notes.includes(reg.notes)) x.notes = [reg.notes, x.notes].filter(Boolean).join('\n');
  for (const f of copied.files) if (!x.files.find((y) => y.file === f.file)) x.files.push(f);
  if (visitIdx >= 0) {
    const v = (sj.participants || [])[visitIdx]; if (!v) throw new Error('no such visit');
    const old = v.pid && v.pid !== rid ? plist.find((y) => y.pid === v.pid) : null;
    if (old) {
      const i = old.visits.findIndex((w) => w.phone === v.phone && Math.abs(w.start - v.start) < 1);
      if (i >= 0) x.visits.push(...old.visits.splice(i, 1));
      x.aliases = [...new Set([...(x.aliases || []), old.pid])];
      if (old.notes && !x.notes.includes(old.notes)) x.notes = [x.notes, old.notes].filter(Boolean).join('\n');
      for (const f of old.files) if (!x.files.find((y) => y.file === f.file)) x.files.push(f);
      if (!old.visits.length && !old.registered) plist.splice(plist.indexOf(old), 1);
      if (x.notes) registry.update(rid, { notes: x.notes });
      if (live) for (const ps of sessions.values()) if (ps.pid === old.pid) { ps.pid = rid; ps.name = reg.name; state(ps); }
    } else if (!x.visits.find((w) => w.phone === v.phone && Math.abs(w.start - v.start) < 1)) x.visits.push({ phone: v.phone, start: v.start, end: v.end });
    v.pid = rid; v.name = reg.name;
  }
  registry.noteSession(rid, path.basename(dir), how);
  if (live) { saveSession(); savePeople(); toControls({ type: 'participants', list: list() }); toControls({ type: 'registry', list: recentRegs() }); }
  else {
    writePeople(dir, plist); fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(sj, null, 2));
    try { exportSession(dir); startCatalogue(dir); } catch {}
  }
  return x;
}
function unlinkPerson(dir, pid) {   // undo a link that has no phone visit (someone added to the wrong session)
  const live = path.basename(dir) === stamp;
  const plist = live ? people : readPeople(dir), x = plist.find((y) => y.pid === pid);
  if (!x) throw new Error('not in this session');
  if (x.visits.length) throw new Error('They were on a phone in this session — link that visit to the right person instead.');
  plist.splice(plist.indexOf(x), 1);
  registry.forgetSession(pid, path.basename(dir));
  if (live) { savePeople(); toControls({ type: 'registry', list: recentRegs() }); } else writePeople(dir, plist);
}
// ---------- trash: deleted sessions, files and registrations wait here until you empty it ----------
const TRASH = path.join(REC_ROOT, '_trash');
const trashIndexFile = path.join(TRASH, 'index.json');
const readTrash = () => { try { return JSON.parse(fs.readFileSync(trashIndexFile, 'utf8')); } catch { return []; } };
const writeTrash = (list) => { fs.mkdirSync(TRASH, { recursive: true }); fs.writeFileSync(trashIndexFile, JSON.stringify(list, null, 2)); };
const sizeOf = (f) => { try { const st = fs.statSync(f); return st.isDirectory() ? fs.readdirSync(f).reduce((a, x) => a + sizeOf(path.join(f, x)), 0) : st.size; } catch { return 0; } };
// moves files into the trash; returns [{ from, to }] relative to the earpiece folder, for restoring
function trashMove(id, absPaths) {
  const moves = [];
  for (const a of absPaths) {
    if (!fs.existsSync(a)) continue;
    const rel = path.relative(__dirname, a), to = path.join(TRASH, id, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(a, to);
    moves.push({ from: rel, to: path.relative(__dirname, to) });
  }
  return moves;
}
const trashId = () => new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(2).toString('hex');
function deleteSession(name) {
  const dir = sessionDirOf(name);
  if (!dir || name.startsWith('_')) throw new Error('no such session');
  if (name === stamp) throw new Error('This session is recording — end it first.');
  let title = ''; try { title = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).title || ''; } catch {}
  const id = trashId(), size = sizeOf(dir);
  const reg = registry.list.filter((x) => x.sessions.some((y) => y.session === name)).map((x) => ({ pid: x.pid, entry: x.sessions.find((y) => y.session === name) }));
  for (const r of reg) registry.forgetSession(r.pid, name);
  const moves = trashMove(id, [dir]);
  writeTrash([...readTrash(), { id, kind: 'session', label: title ? `${title} (${name})` : name, session: name, size, at: new Date().toISOString(), moves, registry: reg }]);
}
// files inside a finished session (or documents in the live one); session.json and people.json are kept in step
function deleteFiles(dir, rels) {
  const name = path.basename(dir), live = name === stamp;
  const abs = rels.map((r) => path.join(dir, path.normalize(r).replace(/^(\.\.[\/\\])+/, ''))).filter((a) => a.startsWith(dir + path.sep) && fs.existsSync(a));
  if (live && abs.some((a) => !path.relative(dir, a).startsWith('documents' + path.sep))) throw new Error('This session is recording — only documents can be deleted until it ends.');
  if (abs.some((a) => /^(session\.json|people\.json|next\.json)$/.test(path.relative(dir, a)))) throw new Error('The session record itself can\'t be deleted — delete the whole session instead.');
  if (!abs.length) throw new Error('nothing to delete');
  const gone = new Set(abs.map((a) => path.relative(dir, a)));
  const size = abs.reduce((a, f) => a + sizeOf(f), 0), id = trashId();
  const moves = trashMove(id, abs);
  // keep the records in step
  const sj = live ? session : JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
  const records = { session: {}, people: [] };   // what the records said about these files, to put back on restore
  for (const k of ['documents', 'video', 'room_audio']) if (Array.isArray(sj[k])) { records.session[k] = sj[k].filter((x) => gone.has(x.file)); sj[k] = sj[k].filter((x) => !gone.has(x.file)); }
  const plist = live ? people : readPeople(dir);
  for (const x of plist) {
    const r = { pid: x.pid, files: (x.files || []).filter((f) => gone.has(f.file)), photo: gone.has(x.photo) ? x.photo : null, consent: gone.has(x.consent) ? x.consent : null };
    if (r.files.length || r.photo || r.consent) records.people.push(r);
    x.files = (x.files || []).filter((f) => !gone.has(f.file)); if (gone.has(x.photo)) x.photo = null; if (gone.has(x.consent)) x.consent = null;
  }
  if (live) { saveSession(); savePeople(); toControls({ type: 'session', title: session.title, notes: session.notes || '', documents: session.documents || [] }); }
  else {
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(sj, null, 2)); writePeople(dir, plist);
    if ([...gone].some((r) => /^(audio|video)\//.test(r))) { try { exportSession(dir); } catch {} }   // timelines without the deleted media
  }
  writeTrash([...readTrash(), { id, kind: 'files', label: `${abs.length === 1 ? path.basename(abs[0]) : abs.length + ' files'} from ${sj.title || name}`, session: name, size, at: new Date().toISOString(), moves, records }]);
  return abs.length;
}
// a registration: their photo and signed consent, everywhere they were copied. Recordings of them stay.
function deleteRegistration(pid) {
  const x = registry.get(pid); if (!x) throw new Error('no such registration');
  const id = trashId(), paths = [path.join(registry.dir, pid)], snapshots = [];
  // Every session they are in, and the next session's list (being prepared, so not always in their sessions).
  for (const name of new Set([...x.sessions.map((r) => r.session), '_next'])) {
    const dir = sessionDirOf(name); if (!dir) continue;
    const live = dir === SESSION_DIR, plist = live ? people : readPeople(dir), rec = plist.find((y) => y.pid === pid);
    if (!rec) continue;
    snapshots.push({ session: name, record: JSON.parse(JSON.stringify(rec)) });
    for (const f of rec.files || []) if (f.file.startsWith('documents/') && f.file.includes('_' + pid + '/')) paths.push(path.join(dir, path.dirname(f.file)));
    // The next session hasn't happened: take them off its list. A recorded session keeps a placeholder (the recordings stay).
    if (dir === NEXT_DIR) { plist.splice(plist.indexOf(rec), 1); if (live) savePeople(); else writePeople(dir, plist); continue; }
    Object.assign(rec, { name: `Removed participant #${x.number}`, contact: '', notes: '', photo: null, consent: null, registered: false, removed: true, release: false,
      files: (rec.files || []).filter((f) => !f.file.includes('_' + pid + '/')) });
    if (live) savePeople(); else writePeople(dir, plist);
  }
  const moves = trashMove(id, [...new Set(paths)]);
  registry.list = registry.list.filter((y) => y.pid !== pid); registry.save();
  writeTrash([...readTrash(), { id, kind: 'registration', label: `Registration #${x.number} ${x.name}`, size: moves.reduce((a, m) => a + sizeOf(path.join(__dirname, m.to)), 0), at: new Date().toISOString(), moves, entry: x, snapshots }]);
  toControls({ type: 'registry', list: recentRegs() });
}
// The next session's list should only hold people who are still registered (or typed in on a phone): copies of
// deleted registrations left there by older versions go to the Trash (restorable), with their copied files.
function pruneNext() {
  const plist = STANDBY ? people : readPeople(NEXT_DIR);
  const stale = plist.filter((r) => r.removed || (r.pid && r.registered !== false && !registry.get(r.pid)));
  if (!stale.length) return;
  const paths = [];
  for (const r of stale) for (const f of r.files || []) if (f.file.startsWith('documents/') && r.pid && f.file.includes('_' + r.pid + '/')) paths.push(path.join(NEXT_DIR, path.dirname(f.file)));
  const id = trashId(), moves = trashMove(id, [...new Set(paths)].filter((p) => fs.existsSync(p)));
  writeTrash([...readTrash(), { id, kind: 'registration-leftovers', label: `Next session: copies of deleted registrations (${stale.map((r) => r.name).join(', ')})`, size: moves.reduce((a, m) => a + sizeOf(path.join(__dirname, m.to)), 0), at: new Date().toISOString(), moves, records: stale }]);
  const keep = plist.filter((r) => !stale.includes(r));
  if (STANDBY) { people = keep; savePeople(); } else writePeople(NEXT_DIR, keep);
  logWho('next_session_pruned', { removed: stale.map((r) => r.name) });
}
setTimeout(() => { try { pruneNext(); } catch (e) { console.error('pruneNext', e.message); } }, 3000);
function restoreTrash(id) {
  const list = readTrash(), item = list.find((t) => t.id === id); if (!item) throw new Error('not in the trash');
  for (const m of item.moves) {
    const from = path.join(__dirname, m.to), to = path.join(__dirname, m.from);
    if (fs.existsSync(to) && !fs.statSync(to).isDirectory()) throw new Error(`Can't restore: ${m.from} already exists`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (fs.existsSync(to)) { for (const f of fs.readdirSync(from)) fs.renameSync(path.join(from, f), path.join(to, f)); } else fs.renameSync(from, to);
  }
  if (item.kind === 'session') for (const r of item.registry || []) { const x = registry.get(r.pid); if (x && !x.sessions.find((y) => y.session === item.session)) { x.sessions.push(r.entry); registry.save(); } }
  if (item.kind === 'registration') {
    if (!registry.get(item.entry.pid)) { registry.list.push(item.entry); registry.save(); }
    for (const snap of item.snapshots || []) {
      const dir = sessionDirOf(snap.session); if (!dir) continue;
      const live = dir === SESSION_DIR, plist = live ? people : readPeople(dir), i = plist.findIndex((y) => y.pid === snap.record.pid);
      if (i >= 0) plist[i] = snap.record; else plist.push(snap.record);
      if (live) savePeople(); else writePeople(dir, plist);
    }
    toControls({ type: 'registry', list: recentRegs() });
  }
  if (item.kind === 'files' && item.records) {   // put the files back in the records
    const dir = sessionDirOf(item.session);
    if (dir) {
      const live = item.session === stamp;
      const sj = live ? session : JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
      for (const [k, list] of Object.entries(item.records.session || {})) { sj[k] = sj[k] || []; for (const e of list) if (!sj[k].find((x) => x.file === e.file)) sj[k].push(e); }
      const plist = live ? people : readPeople(dir);
      for (const r of item.records.people || []) {
        const x = plist.find((y) => y.pid === r.pid); if (!x) continue;
        for (const f of r.files) if (!x.files.find((y) => y.file === f.file)) x.files.push(f);
        if (r.photo) x.photo = r.photo; if (r.consent) x.consent = r.consent;
      }
      if (live) { saveSession(); savePeople(); toControls({ type: 'session', title: session.title, notes: session.notes || '', documents: session.documents || [] }); }
      else { fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(sj, null, 2)); writePeople(dir, plist); try { exportSession(dir); } catch {} }
    }
  }
  fs.rmSync(path.join(TRASH, id), { recursive: true, force: true });
  writeTrash(list.filter((t) => t.id !== id));
}
function purgeTrash(id) {   // permanent
  const list = readTrash();
  for (const t of list.filter((t) => !id || t.id === id)) fs.rmSync(path.join(TRASH, t.id), { recursive: true, force: true });
  writeTrash(id ? list.filter((t) => t.id !== id) : []);
}
const joinHits = new Map();   // ip -> recent registration times (keeps the public form from being flooded)
saveSession();
const NULL_STREAM = { write() {}, end(cb) { if (cb) cb(); } };
const events = STANDBY ? NULL_STREAM : fs.createWriteStream(path.join(SESSION_DIR, 'events.jsonl'), { flags: 'a' });
const transcriptFile = STANDBY ? NULL_STREAM : fs.createWriteStream(path.join(SESSION_DIR, 'transcript.txt'), { flags: 'a' });
const lastPerception = new Map(), lastLook = new Map(), connLog = [], phoneTelemetry = new Map();
const diagFile = fs.createWriteStream(path.join(SESSION_DIR, 'diagnostics.jsonl'), { flags: 'a' });
function diag(type, data) { const e = { at: new Date().toISOString(), type, ...data }; diagFile.write(JSON.stringify(e) + '\n'); return e; }
// Who did it, for the logs: the signed-in person, or which kind of desk it was.
const ROOM_QUIET = new Set(['track', 'trackingView', 'bindTrack', 'bindObject']);
const whoLabel = (w) => w?.email ? { who: w.name || w.email, email: w.email } : { who: w?.remote ? 'outside desk link' : 'studio desk' };
const deskWho = (ws) => whoLabel(ws.who ? { ...ws.who, remote: ws.remote } : { remote: ws.remote });
// Desk commands worth a line in the log (with who sent them). Text is kept short.
const DESK_LOGGED = new Set(['talk', 'mode', 'nudge', 'end', 'voice', 'speak', 'instruct', 'mark', 'privacy', 'people', 'endSession', 'startSession',
  'sessionMeta', 'personSave', 'personDelete', 'arrivalAdd', 'arrivalStart', 'linkRegistration', 'personStart', 'visitStart', 'saveBrief', 'safetyClear', 'safetyCut']);
// Who did what is also kept outside recordings, one file a day in logs/ (not in git), so it survives standby.
const ACTIVITY_DIR = path.join(__dirname, 'logs');
// Firefox (desktop, Android and iPhone) gets a page sending people to Chrome. Logged once an hour per person.
const isFirefox = (req) => /\b(Firefox|FxiOS)\//.test(req.headers['user-agent'] || '');
const firefoxSeen = new Map();
function firefoxPage(req) {
  const ua = req.headers['user-agent'] || '', host = String(req.headers.host || 'mother.edfornieles.com').replace(/[^\w.:-]/g, '');
  const rest = req.url.replace(/[<>"'\s]/g, ''), url = 'https://' + host + rest, safe = url.replace(/&/g, '&amp;');
  const android = /Android/.test(ua), ios = /FxiOS/.test(ua);
  const open = android ? `<a class="btn" href="intent://${host}${rest.replace(/&/g, '&amp;')}#Intent;scheme=https;package=com.android.chrome;end">Open in Chrome</a>`
    : ios ? `<a class="btn" href="googlechromes://${host}${rest.replace(/&/g, '&amp;')}">Open in Chrome</a>` : '';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Please use Chrome — Mother</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f5f2;color:#1d1d1b;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;padding:16px;box-sizing:border-box}
@media (prefers-color-scheme:dark){body{background:#121211;color:#ecebe7}.box{background:#1b1b1a!important;border-color:#34332f!important}.btn{background:#ecebe7!important;color:#121211!important}}
.box{max-width:460px;background:#fff;border:1px solid #dedbd3;border-radius:14px;padding:28px 24px}h1{font-size:22px;margin:0 0 10px}p{margin:0 0 14px}
code{display:block;word-break:break-all;background:rgba(127,127,127,.12);padding:10px 12px;border-radius:8px;font-size:14px;margin:0 0 14px}
.btn{display:inline-block;font:inherit;font-weight:600;background:#1d1d1b;color:#f6f5f2;border:0;border-radius:10px;padding:12px 18px;cursor:pointer;text-decoration:none;margin:0 8px 8px 0}
a{color:inherit}</style>
<div class="box"><h1>Please open Mother in Chrome</h1>
<p>Mother does not work in Firefox: the live connection for talking and the desk is blocked there.</p>
<p>Open this address in <b>Google Chrome</b>:</p>
<code id="u">${safe}</code>
${open}<button class="btn" id="c" type="button">Copy the address</button>
<p style="font-size:14px;opacity:.75;margin-top:10px">No Chrome? <a href="https://www.google.com/chrome/">Download it here</a>. You will sign in with Google again there.</p></div>
<script>document.getElementById('c').onclick=function(){var u=document.getElementById('u').textContent;(navigator.clipboard?navigator.clipboard.writeText(u):Promise.reject()).then(function(){document.getElementById('c').textContent='Copied ✓'},function(){var r=document.createRange();r.selectNodeContents(document.getElementById('u'));var s=getSelection();s.removeAllRanges();s.addRange(r)})}</script></html>`;
}
function logWho(type, data) {
  logEvent(type, data);
  const now = new Date(), day = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  try { fs.mkdirSync(ACTIVITY_DIR, { recursive: true }); } catch {}
  fs.appendFile(path.join(ACTIVITY_DIR, `activity-${day}.jsonl`), JSON.stringify({ at: now.toISOString(), session: STANDBY ? null : stamp, type, ...data }) + '\n', () => {});
}
function logDeskCommand(ws, m) {
  if (!DESK_LOGGED.has(m.type)) return;
  const d = { cmd: m.type };
  if (m.id !== undefined) d.phone = m.id;
  for (const k of ['target', 'as', 'on', 'mode', 'op', 'email', 'role', 'voice', 'phone']) if (m[k] !== undefined && (typeof m[k] !== 'object' || Array.isArray(m[k]))) d[k] = Array.isArray(m[k]) ? m[k].join(',') : m[k];
  if (typeof m.text === 'string' && ['speak', 'instruct', 'mark'].includes(m.type)) d.text = m.text.slice(0, 200);
  logWho('desk_command', { ...deskWho(ws), ...d });
}
// Sound library (uploaded tracks + the beep), played into participants' ears from the desk. See sounds.js.
const { Sounds, Playing, MAX_BYTES: SOUND_MAX } = require('./sounds');
const soundLib = new Sounds(path.join(__dirname, 'sounds')), soundsPlaying = new Playing();
const { RoomSpeaker, loadSpeakerConfig } = require('./roomspeaker');
// The room speaker shows in the sound panel as 'room', next to the phone numbers.
// roomSay: a line in the room speaker's AI voice (chosen on the desk), from a typed line or the director's talk.
// Room lines go in transcript.txt as ROOM SPEAKER, beside the phones' lines.
function roomTranscript(label, text) { try { transcriptFile.write(`[${clock()}] #room ROOM SPEAKER (${label}): ${text}\n`); } catch {} }
function roomSay(text, how, who = {}) {
  const voice = ai.VOICES.find((v) => v.name === roomSpeaker.voice)?.name || ai.VOICES[0].name;
  roomSpeaker.say(text, ai.voiceUrl(voice));
  logWho('speaker_say', { ...who, text: String(text).slice(0, 2000), voice, how, at: at(Date.now()) });
  roomTranscript(how === 'voiced' ? 'director, AI voice ' + voice : 'typed, AI voice ' + voice, String(text));
}
const roomSpeaker = new RoomSpeaker(loadSpeakerConfig(__dirname), {
  speak: (...a) => ai.speak(...a),
  log: (type, data) => { try { logEvent(type, data); } catch {} },
  onAudio: (pcm) => { try { track('room-speaker').write(pcm); } catch {} },   // room-speaker.wav: everything the amp played
  onChange: () => {
    soundsPlaying.stop('room');
    const x = roomSpeaker.now;
    if (x && x.kind !== 'say') soundsPlaying.start('room', x.id, x.loop, '');
    try { toControls(soundsView()); toControls({ type: 'speaker', speaker: { device: roomSpeaker.device, playing: roomSpeaker.now } }); } catch {}
  },
});
// Debriefs: a neutral interviewer asks a participant how the performance felt, briefed on their visit. See debrief.js.
const debrief = require('./debrief');
// Protocols (protocols.js): the session's caregiver voice and the actions it deploys, one running at a time.
const { ProtocolStore, motherPrompt: protocolPrompt } = require('./protocols');
const protocolStore = new ProtocolStore(path.join(__dirname, 'protocols.json'));
const { SequenceStore } = require('./sequences');
const sequenceStore = new SequenceStore(path.join(__dirname, 'sequences.json'));
// Sign-ups and the schedule (signups.js): the public sign-up page, the team's schedule, and each person's
// private booking page. Emails go through the same Gmail sender as the team welcome.
const { Signups, EXPERIENCE, LEVELS, emails: signupEmails, when: slotWhen, endOf: signupEnd } = require('./signups');
const signups = new Signups(path.join(__dirname, 'participants'));
const signupBase = () => String(process.env.SIGNUP_URL || process.env.PUBLIC_URL || phoneBase || `http://localhost:${PORT}`).replace(/\/+$/, '');
const bookLink = (s) => `${signupBase()}/signup/book?t=${s.token}`;
const mailOn = () => !!(MAIL.user && MAIL.pass);
// Every email to a participant starts as a draft on their profile (Participants): someone on the team reads it and presses Send.
const draftMail = (s, mail, kind) => { const m = signups.draftMessage(s.id, { kind, ...mail }); logWho('email_drafted', { who: s.name, kind }); return m; };
const MSG_KINDS = { schedule: 'When are you free?', offer: 'Can you come to this session?', booked: 'You are booked', reminder: 'Reminder', received: 'Thanks for signing up', custom: 'Message' };
const mailSignup = (s, mail, what) => mailOn() ? mailer.sendMail({ to: s.email, ...mail }, MAIL).then(() => true, (e) => { logWho('signup_mail_failed', { to: s.email, what, error: e.message }); return false; }) : Promise.resolve(false);
const { SignupVoice, rulesFor, profileText, PRINCIPLES, LIMITS } = require('./signup-voice');
// What people asked for in their sign-up conversation (boundaries, access needs, the name to use): firm rules for
// Mother whenever they are on a phone. rulesInPlay() covers everyone on a phone right now.
const signupFor = (pid) => pid ? signups.list().find((x) => x.pid === pid) || null : null;
const rulesOf = (s) => { const x = signupFor(s?.pid); return x ? rulesFor(x.conversation?.summary, x.safety) : ''; };
function rulesInPlay() {
  const lines = [...sessions.values()].filter((s) => s.ws && !s.waiting && s.pid).map((s) => { const r = rulesOf(s); return r && `${s.name || 'Phone ' + s.id} (phone ${s.id}): ${r}`; }).filter(Boolean);
  const br = breaksInPlay();
  return (lines.length ? `\n\nWhat participants asked for when they signed up. These are firm rules; never break them:\n${lines.join('\n')}` : '') + (br ? `\n\nRIGHT NOW: ${br}` : '');
}
const signupVoice = new SignupVoice({ root: __dirname, signups, registry, log: (type, data) => logWho(type, data), onProfile: (x) => writeProfile(x) });
// The profile from the sign-up conversation, kept with the participant (participants/<pid>/profile.md and .json), so it
// is copied into every session they are in, and readable by the team and by other agents (/api/participant-profile).
function profileMarkdown(x) {
  const t = x.conversation?.summary || {}, l1 = t.level1 || {}, l2 = t.level2 || {}, l3 = t.level3 || {}, pt = l2.portraits || {}, th = l3.themes || {};
  const row = (k, v) => v == null || v === '' || (Array.isArray(v) && !v.length) ? '' : `- **${k}:** ${Array.isArray(v) ? v.join('; ') : v}\n`;
  const rate = (n) => n == null ? null : ['not at all', 'a little', 'somewhat', 'a lot', 'very much'][Math.max(1, Math.min(5, n)) - 1] + ' like them';
  return `# ${x.name}: profile from the sign-up conversation\n\n${t.summary || t.sketch || ''}\n\n` +
    `Conversation: ${x.conversation?.at || '?'}${x.conversation?.finished ? '' : ' (stopped before the end)'}. May Mother use what they said in a performance: **${t.useInPerformance || 'not asked'}**.\n\n` +
    `## Care and safety\n${row('Check in more often', t.care?.checkInMore ? (t.care.why || 'yes') : null)}${row('Boundaries', t.boundaries)}${row('Access', t.access)}${row('Follow up', t.followUp)}${row('Go ahead', t.goAhead)}${row('Call them', t.preferredName)}\n` +
    `## Level 1: traits\n${row('Plan or improvise', l1.planOrImprovise)}${row('With strangers', l1.strangers)}${row('Watch or be watched', l1.watchOrWatched)}${row('Lead or follow', l1.leadOrFollow)}${row('When told what to do, first feeling', l1.toldWhatToDo)}${row('People who know them would say', l1.othersSay)}${row('Reading', l1.traits)}\n` +
    `## Level 2: goals, values, authority\n${row('Trying to', l2.strivings)}${row('Doing as told', rate(pt.conformity))}${row('Making up their own mind', rate(pt.selfDirection))}${row('Being in charge', rate(pt.power))}${row('Why', pt.why)}${row('Obeyed against their will', l2.obeyed)}${row('Refused', l2.refused)}${row('Pushback (reactance)', l2.reactance)}${row('Authority', l2.authority)}${row('A machine telling them', l2.machine)}\n` +
    `## Level 3: their story\n${row('Self-defining memory', l3.selfDefiningMemory)}${row('Hopes to become', l3.hopedSelf)}${row('Fears becoming', l3.fearedSelf)}${row('On their mind lately', l3.currentConcern)}${row('What Mother should have asked', l3.shouldHaveAsked)}${row('Themes', [th.agency && 'agency ' + th.agency, th.communion && 'communion ' + th.communion, th.redemption && 'redemption', th.contamination && 'contamination'].filter(Boolean).join(', '))}\n` +
    `## The project\n${row('Their questions', t.projectQuestions)}${row('Understood', [t.understanding, t.understandingNotes].filter(Boolean).join(': '))}${row('Material Mother may use', t.material)}`;
}
function writeProfile(x) {
  if (!x?.pid || !x.conversation?.summary) return;
  const d = path.join(__dirname, 'participants', x.pid); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'profile.md'), profileMarkdown(x));
  fs.writeFileSync(path.join(d, 'profile.json'), JSON.stringify({ name: x.name, pid: x.pid, at: x.conversation.at, finished: x.conversation.finished, profile: x.conversation.summary }, null, 2));
}
const { SignupExplain } = require('./signup-explain');
const signupExplain = new SignupExplain({ root: __dirname, log: (type, data) => logWho(type, data) });
setTimeout(() => signupExplain.prepare(), 20000);
setTimeout(() => { for (const x of signups.list()) try { writeProfile(x); } catch {} }, 5000);   // profiles for conversations held before this existed   // make the spoken safety explanations ahead of time (kept once made)
const signupHits = new Map();
// The online sign-up (Cloudflare): apply what people did there, and keep their pages up to date with the desk.
const { CloudSync } = require('./cloud-sync');
async function applyCloud(ev, getFile) {
  const d = ev.data || {};
  if (ev.type === 'submit') {
    const photos = {}; for (const [angle, key] of Object.entries(d.photos || {})) photos[angle] = await getFile(key);
    acceptSignup(d, { ip: d.ip || 'online', photos, id: d.id, token: d.token });
    return;
  }
  const s = signups.byToken(ev.token); if (!s) throw Error('No sign-up for that link here.');
  if (ev.type === 'conversation') {   // a conversation held online: keep the transcript here and summarise it into their profile
    const started = new Date(d.started || Date.now()), file = path.join(signupVoice.dir, s.id, `conversation-${started.toISOString().replace(/[:.]/g, '-')}.json`);
    logWho('signup_talk_end', { who: s.name, reason: d.reason, seconds: Math.round((new Date(d.ended) - started) / 1000), finished: !!d.finished, online: true,
      micSeconds: d.mic?.secondsReceived, soundSeconds: d.mic?.secondsWithSound, device: d.mic?.client?.ua?.match(/iPhone|iPad|Android|Macintosh|Windows/)?.[0] || null });
    signupVoice.save(s, { started, ended: new Date(d.ended || Date.now()), reason: d.reason, finished: !!d.finished, parts: d.parts || [], transcript: d.transcript || [], mic: d.mic, online: true }, file)
      .catch((e) => logWho('signup_summary_failed', { who: s.name, error: e.message }));
    return;
  }
  if (ev.type === 'safety') {
    if (d.principle && PRINCIPLES.some((x) => x.id === d.principle)) signups.setSafety(s.id, { principle: d.principle });
    if (d.limits && typeof d.limits === 'object') { signups.setSafety(s.id, { limits: d.limits, allergies: String(d.allergies || '').slice(0, 300) });
      logWho('signup_safety', { who: s.name, no: Object.values(d.limits).filter((v) => v === 'no').length, ask: Object.values(d.limits).filter((v) => v === 'ask').length }); }
  } else if (ev.type === 'booking') {
    if (d.op === 'free') { signups.setFree(s.id, d.slots, d.note); logWho('signup_free', { who: s.name, sessions: (s.free || []).length }); }
    else if (d.op === 'confirm' || d.op === 'decline') {
      const { slot: x } = signups.answer(s.id, d.op === 'confirm');
      logWho(d.op === 'confirm' ? 'booking' : 'booking_declined', { who: s.name, slot: slotWhen(x), by: 'themselves' });
      if (d.op === 'confirm') draftMail(s, signupEmails.booked(s, signups.page(), bookLink(s), x), 'booked');
    } else if (d.op === 'cancel') { if (signups.cancel(s.id).was) logWho('booking_cancelled', { who: s.name, by: 'themselves' }); }
  }
}
function cloudState() {
  const c = registry.consent();
  const today = new Date().toDateString();
  return { config: { page: signups.page(), consent: { text: c.text, version: c.version }, principles: PRINCIPLES, limits: LIMITS, mail: mailOn(),
      guide: signupVoice.guide(), brief: signupVoice.brief(), voice: process.env.GEMINI_SIGNUP_VOICE || process.env.GEMINI_LIVE_VOICE || 'Kore', model: process.env.GEMINI_LIVE_MODEL || null,
      explain: process.env.GEMINI_API_KEY ? Object.fromEntries(PRINCIPLES.map((x) => [x.id, signupExplain.version(x.id)])) : null,
      slots: signups.slots().map((x) => ({ id: x.id, date: x.date, start: x.start, minutes: x.minutes, note: x.note || '', places: x.places, held: x.held, closed: !!x.closed })) },
    people: signups.list().map((s) => ({ id: s.id, token: s.token, name: s.name, email: s.email, booking: s.booking || null, offer: s.offer || null, free: s.free || [], note: s.availability || '',
      safety: s.safety || null, talked: !!s.conversation, finished: !!s.conversation?.finished, declined: s.declined || [],
      pronouns: s.pronouns || '', face: s.face ?? null, summary: s.conversation?.summary || null,
      macTalksOn: new Date().toISOString().slice(0, 10), macTalksToday: (s.conversations || []).filter((x) => new Date(x.at).toDateString() === today).length })) };
}
const cloudSync = new CloudSync({ url: process.env.CLOUD_SIGNUP_URL, key: process.env.SYNC_KEY, root: __dirname, apply: applyCloud, state: cloudState, log: (type, data) => logWho(type, data) });
setTimeout(() => cloudSync.start(), 4000);
const ipOf = (req) => String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
// The full sign-up at /signup/ (everything it needs lives under /signup/, so one Cloudflare Access rule can open it
// to the public): consent signed, face matching yes/no, photos; then the spoken conversation (signup-voice.js).
const SIGNUP_FILES = { '/signup/worklets.js': 'worklets.js', '/signup/audio.js': 'audio.js', '/signup/stendig.css': 'stendig.css' };
// A completed sign-up form, from this Mac's page or from the online one (cloud-sync.js: ids keep their link).
function acceptSignup(d, { ip, photos, id, token }) {
  const signature = String(d.signature || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (signature.length < 2) throw Error('Please type your full name to sign.');
  if (typeof d.face !== 'boolean') throw Error('Please say whether you agree to face matching.');
  if (d.face === true && !photos.front) throw Error('Please take a front photo.');
  const { signup, isNew } = signups.add({ ...d, experience: {} }, registry.consent(), { id, token });
  const x = registry.add({ name: signup.name, email: signup.email, face: d.face, signature, photos, ip });
  signups.link(signup.id, { pid: x.pid, face: d.face });
  if (Array.isArray(d.free)) signups.setFree(signup.id, d.free);
  logWho('signup', { who: signup.name, again: !isNew, face: d.face, pid: x.pid, ...(id ? { online: true } : {}) });
  toControls({ type: 'registry', list: recentRegs() });
  if (isNew) draftMail(signup, signupEmails.received(signup, signups.page(), bookLink(signup)), 'received');
  return { signup, isNew };
}
// Stream a file, with byte ranges (for audio and video players).
function sendRange(req, res, file, headers = {}) {
  const size = fs.statSync(file).size, range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  const type = TYPES[path.extname(file).toLowerCase()] || (file.endsWith('.m4a') ? 'audio/mp4' : 'application/octet-stream');
  if (range) {
    const start = Number(range[1] || 0), end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1, ...headers });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes', ...headers });
  return fs.createReadStream(file).pipe(res);
}

async function signupPage(req, res, u, p) {
  try {
    if (p === '/signup/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return fs.createReadStream(path.join(PUB, 'signup.html')).pipe(res); }
    if (SIGNUP_FILES[p]) { res.writeHead(200, { 'content-type': p.endsWith('.css') ? 'text/css' : 'text/javascript', 'cache-control': 'no-cache' }); return fs.createReadStream(path.join(PUB, SIGNUP_FILES[p])).pipe(res); }
    if (p === '/signup/book') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return fs.createReadStream(path.join(PUB, 'book.html')).pipe(res); }
    if (p === '/signup/api/booking') return signupApi(req, res, u, '/signup-api/booking');
    if (p === '/signup/api/calendar') {   // their confirmed session as a calendar file
      const s = signups.byToken(u.searchParams.get('t')), x = s?.booking && signups.slot(s.booking.slot);
      if (!x) { res.writeHead(404); return res.end('No confirmed session.'); }
      const t = (d, hm) => d.replace(/-/g, '') + 'T' + hm.replace(':', '') + '00', where = signups.page().where || '';
      const esc = (v) => String(v).replace(/[\\;,]/g, (c) => '\\' + c).replace(/\n/g, '\\n');
      const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Mother//Sign-up//EN', 'BEGIN:VTIMEZONE', 'TZID:Europe/London',
        'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0000', 'TZOFFSETTO:+0100', 'TZNAME:BST', 'DTSTART:19700329T010000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT',
        'BEGIN:STANDARD', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0000', 'TZNAME:GMT', 'DTSTART:19701025T020000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT', `UID:${x.id}-${s.id}@mother`, `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`,
        `DTSTART;TZID=Europe/London:${t(x.date, x.start)}`, `DTEND;TZID=Europe/London:${t(x.date, signupEnd(x))}`, `SUMMARY:${esc('Mother' + (x.note ? ' (' + x.note + ')' : ''))}`,
        ...(where ? [`LOCATION:${esc(where)}`] : []), `DESCRIPTION:${esc('Your session of Mother. Please arrive a few minutes early. Your page: ' + bookLink(s))}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
      res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="mother.ics"' }); return res.end(ics);
    }
    if (p === '/signup/api/explain') {   // Mother's voice explaining one safety principle (a WAV, made once and kept)
      const f = await signupExplain.audio(String(u.searchParams.get('id') || ''));
      // a versioned address (…&v=) never changes, so browsers may keep it; without one, always ask again
      res.writeHead(200, { 'content-type': f.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav', 'content-length': fs.statSync(f).size, 'cache-control': u.searchParams.get('v') === signupExplain.version(String(u.searchParams.get('id') || '')) ? 'public, max-age=31536000, immutable' : 'no-cache' });
      return fs.createReadStream(f).pipe(res);
    }
    if (p === '/signup/api/ping') { const s = signups.byToken(u.searchParams.get('t')); return json(res, { ok: true, voice: signupVoice.available(), known: !!s }); }   // the online sign-up asks: is Mother here?
    if (p === '/signup/api/info') { const c = registry.consent(), today = new Date().toISOString().slice(0, 10); return json(res, { page: signups.page(), consent: c.text, version: c.version, voice: signupVoice.available(),
      principles: PRINCIPLES, limits: LIMITS, explain: process.env.GEMINI_API_KEY ? Object.fromEntries(PRINCIPLES.map((x) => [x.id, signupExplain.version(x.id)])) : null,
      slots: signups.slots().filter((x) => !x.closed && x.date >= today).map((x) => ({ id: x.id, date: x.date, start: x.start, minutes: x.minutes, note: x.note || '', left: Math.max(0, x.places - x.held) })) }); }
    if (p === '/signup/api/me') {   // coming back with their link: who they are and whether they have talked with Mother
      const s = signups.byToken(u.searchParams.get('t')); if (!s) return json(res, { error: 'This link is not valid. Please sign up again.' }, 404);
      return json(res, { name: s.name, talked: !!s.conversation, finished: !!s.conversation?.finished, voice: signupVoice.available(), safety: s.safety || null });
    }
    if (p === '/signup/api/safety' && req.method === 'POST') {   // the Safety page: a principle ticked, or their limits
      const s = signups.byToken(u.searchParams.get('t')); if (!s) return json(res, { error: 'This link is not valid.' }, 404);
      const d = await readBody(req, 5e3);
      if (d.principle && PRINCIPLES.some((x) => x.id === d.principle)) signups.setSafety(s.id, { principle: d.principle });
      if (d.limits && typeof d.limits === 'object') {
        const limits = {}; for (const x of LIMITS) if (['yes', 'ask', 'no'].includes(d.limits[x.id])) limits[x.id] = d.limits[x.id];
        signups.setSafety(s.id, { limits, allergies: String(d.allergies || '').slice(0, 300).trim() });
        logWho('signup_safety', { who: s.name, no: LIMITS.filter((x) => limits[x.id] === 'no').length, ask: LIMITS.filter((x) => limits[x.id] === 'ask').length });
      }
      return json(res, { ok: true, safety: s.safety || null });
    }
    if (p === '/signup/api/submit' && req.method === 'POST') {
      const ip = ipOf(req), hits = (signupHits.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
      if (hits.length >= 15) return json(res, { error: 'Too many sign-ups from this connection. Please try again later.' }, 429);
      let d; try { d = await readBody(req, 13e6); } catch (e) { return json(res, { error: e.message === 'Too large.' ? 'The photos are too large. Please take them again.' : 'Something went wrong. Please try again.' }, 400); }
      if (d.website) return json(res, { ok: true, name: String(d.name || '') });   // a bot filled the hidden field
      const { signup } = acceptSignup(d, { ip, photos: decodePhotos(d, { required: d.face === true }) });   // photos are only needed for face matching
      hits.push(Date.now()); signupHits.set(ip, hits);
      return json(res, { ok: true, name: signup.name, token: signup.token, voice: signupVoice.available() });
    }
    res.writeHead(404); return res.end();
  } catch (e) { return json(res, { error: e.message }, 400); }
}
// The public side: open to anyone, even in privacy mode (it shows nothing of the studio). Never lists other people.
async function signupApi(req, res, u, p) {
  try {
    if (p === '/signup-api/info') { const c = registry.consent(); return json(res, { page: signups.page(), consent: c.text, version: c.version, experience: EXPERIENCE, levels: LEVELS }); }
    if (p === '/signup-api/submit' && req.method === 'POST') {
      const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const hits = (signupHits.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
      if (hits.length >= 10) return json(res, { error: 'Too many sign-ups from this connection. Please try again later.' }, 429);
      const d = await readBody(req, 50e3);
      if (d.website) return json(res, { ok: true });   // a field people never see: only robots fill it in
      const { signup, isNew } = signups.add(d, registry.consent());
      hits.push(Date.now()); signupHits.set(ip, hits);
      logWho('signup', { who: signup.name, again: !isNew });
      if (isNew) draftMail(signup, signupEmails.received(signup, signups.page(), bookLink(signup)), 'received');
      return json(res, { ok: true, name: signup.name, mail: mailOn() });
    }
    if (p === '/signup-api/booking') {
      const s = signups.byToken(u.searchParams.get('t'));
      if (!s) return json(res, { error: 'This link does not work any more. Reply to our email and we will send you a new one.' }, 404);
      if (req.method === 'POST') {
        const d = await readBody(req, 5e3);
        if (d.op === 'free') { signups.setFree(s.id, d.slots, d.note); logWho('signup_free', { who: s.name, sessions: s.free.length }); }
        else if (d.op === 'confirm' || d.op === 'decline') {
          const { slot: x } = signups.answer(s.id, d.op === 'confirm');
          logWho(d.op === 'confirm' ? 'booking' : 'booking_declined', { who: s.name, slot: slotWhen(x), by: 'themselves' });
          if (d.op === 'confirm') draftMail(s, signupEmails.booked(s, signups.page(), bookLink(s), x), 'booked');
        }
        else if (d.op === 'cancel') { if (signups.cancel(s.id).was) logWho('booking_cancelled', { who: s.name, by: 'themselves' }); }
        else throw Error('Something went wrong. Please reload the page.');
      }
      return json(res, { ...signups.publicView(s), mail: mailOn() });
    }
    res.writeHead(404); return res.end();
  } catch (e) { return json(res, { error: e.message }, 400); }
}
// The team's side.
async function signupsView() {
  const regs = new Set(registry.list.map((r) => String(r.email || '').toLowerCase())), url = signupBase() + '/signup/';
  return {
    signups: signups.list().map((s) => { const x = s.booking && signups.slot(s.booking.slot);
      return { id: s.id, name: s.name, email: s.email, phone: s.phone, pronouns: s.pronouns, experience: s.experience, availability: s.availability, access: s.access, heard: s.heard, notes: s.notes,
        createdAt: s.createdAt, invitedAt: s.invitedAt, booking: x ? { slot: x.id, when: slotWhen(x), by: s.booking.by } : null, cancelledAt: s.cancelledAt || null, registered: regs.has(s.email), link: bookLink(s), talkLink: `${signupBase()}/signup/?t=${s.token}`, face: s.face ?? null, talk: s.conversation || null, talks: (s.conversations || []).length, free: (s.free || []).length, offer: s.offer ? { slot: s.offer.slot, at: s.offer.at, when: signups.slot(s.offer.slot) ? slotWhen(signups.slot(s.offer.slot)) : '' } : null }; }),
    slots: signups.slots().map((x) => ({ ...x, label: slotWhen(x), people: signups.booked(x.id).map((s) => ({ id: s.id, name: s.name })), asked: signups.asked(x.id).map((s) => ({ id: s.id, name: s.name, at: s.offer.at })), free: signups.free(x.id).map((s) => ({ id: s.id, name: s.name, booked: s.booking ? slotWhen(signups.slot(s.booking.slot) || {}) : '' })) })),
    page: signups.page(), mail: { configured: mailOn(), from: MAIL.user }, url, qr: await QRCode.toString(url, { type: 'svg', margin: 1 }), experience: EXPERIENCE, levels: LEVELS,
  };
}
async function signupsAction(d, who) {
  const by = whoLabel(who).who;
  if (d.op === 'page') signups.setPage(d.page || {});
  else if (d.op === 'addSlots') { const made = signups.addSlots(d); logWho('schedule_slots_added', { who: by, count: made.length, date: d.date }); return { message: `Added ${made.length} time${made.length === 1 ? '' : 's'}` }; }
  else if (d.op === 'editSlot') signups.editSlot(d.id, d);
  else if (d.op === 'removeSlot') { const r = signups.removeSlot(d.id); logWho('schedule_slot_removed', { who: by, slot: slotWhen(r.slot), unbooked: r.unbooked.map((s) => s.name) }); return { message: r.unbooked.length ? `Removed. Now without a time: ${r.unbooked.map((s) => s.name).join(', ')}` : 'Removed' }; }
  else if (d.op === 'book') {
    const s = signups.book(d.id, d.slot, by), x = signups.slot(d.slot); logWho('booking', { who: s.name, slot: slotWhen(x), by });
    if (d.email !== false) draftMail(s, signupEmails.booked(s, signups.page(), bookLink(s), x), 'booked');
    return { message: `${s.name}: ${slotWhen(x)}${d.email !== false ? '. A confirmation email is waiting on their profile for you to send.' : ''}` };
  } else if (d.op === 'cancel') { const r = signups.cancel(d.id, by); if (r.was) logWho('booking_cancelled', { who: r.signup.name, by }); }
  else if (d.op === 'offer') {   // "Check availability": ask them to confirm this session
    const s = signups.offer(d.id, String(d.slot || ''), by), x = signups.slot(d.slot);
    logWho('booking_asked', { who: s.name, slot: slotWhen(x), by });
    draftMail(s, signupEmails.offer(s, signups.page(), bookLink(s), x), 'offer');
    return { message: `Held a place for ${s.name}. The email asking them is waiting on their profile (Participants) for you to check and send.`, link: bookLink(s) };
  }
  else if (d.op === 'withdraw') { const s = signups.get(d.id), was = signups.withdraw(d.id); if (was) logWho('booking_ask_withdrawn', { who: s.name, by }); }
  else if (d.op === 'notes') signups.update(d.id, { notes: d.notes });
  else if (d.op === 'resummarise') { const x = signups.get(d.id); if (!x) throw Error('That sign-up no longer exists.'); await signupVoice.resummarise(x); return { message: 'Summarised' }; }
  else if (d.op === 'remove') logWho('signup_removed', { who: signups.remove(d.id).name, by });
  else if (d.op === 'invite') {
    const open = signups.slots().filter((x) => !x.closed); if (!open.length) throw Error('Add some times to the schedule first.');
    const people = (d.ids || []).map((id) => signups.get(id)).filter(Boolean); if (!people.length) throw Error('Choose who to send it to.');
    for (const s of people) draftMail(s, signupEmails.schedule(s, signups.page(), bookLink(s), open), 'schedule');
    logWho('schedule_drafted', { who: by, count: people.length });
    return { message: `Drafted for ${people.length} ${people.length === 1 ? 'person' : 'people'}. Each email is waiting on their profile (Participants) for you to check and send.` };
  }
  // Messages on their profile: draft a new one, send one (after any edits), or throw one away.
  else if (d.op === 'msgDraft') {
    const s = signups.get(d.id); if (!s) throw Error('That sign-up no longer exists.');
    const page = signups.page(), link = bookLink(s), x = s.booking && signups.slot(s.booking.slot), asked = s.offer && signups.slot(s.offer.slot);
    const mail = d.kind === 'schedule' ? signupEmails.schedule(s, page, link, signups.slots().filter((y) => !y.closed))
      : d.kind === 'reminder' ? (x ? signupEmails.reminder(s, page, link, x) : null)
      : d.kind === 'offer' ? (asked ? signupEmails.offer(s, page, link, asked) : null)
      : d.kind === 'booked' ? (x ? signupEmails.booked(s, page, link, x) : null)
      : signupEmails.custom(s, page, link);
    if (!mail) throw Error(d.kind === 'offer' ? 'Ask them about a session first (Schedule).' : 'They are not booked into a session yet.');
    draftMail(s, mail, MSG_KINDS[d.kind] ? d.kind : 'custom');
  }
  else if (d.op === 'msgSend') {
    const s = signups.get(d.id); if (!s) throw Error('That sign-up no longer exists.');
    if (!mailOn()) throw Error('Email is not set up yet, so nothing can be sent from here. Copy the text and send it yourself.');
    const m = signups.setMessage(d.id, d.mid, { subject: d.subject, text: d.text });
    if (m.status === 'sent') throw Error('That email has already been sent.');
    const ok = await mailSignup(s, { subject: m.subject, text: m.text }, m.kind);
    signups.setMessage(d.id, d.mid, ok ? { status: 'sent', sentAt: new Date().toISOString(), sentBy: by } : { status: 'draft', failedAt: new Date().toISOString() });
    if (!ok) throw Error('The email could not be sent (see the activity log). It is still a draft.');
    if (m.kind === 'schedule') signups.markInvited(s.id);
    logWho('email_sent', { who: s.name, kind: m.kind, by });
    return { message: `Sent to ${s.name}` };
  }
  else if (d.op === 'msgSave') signups.setMessage(d.id, d.mid, { subject: d.subject, text: d.text });
  else if (d.op === 'msgSent') {   // sent by hand (email not set up here): keep the record
    const s = signups.get(d.id); if (!s) throw Error('That sign-up no longer exists.');
    const m = signups.setMessage(d.id, d.mid, { subject: d.subject, text: d.text, status: 'sent', sentAt: new Date().toISOString(), sentBy: by + ' (by hand)' });
    if (m.kind === 'schedule') signups.markInvited(s.id);
    logWho('email_marked_sent', { who: s.name, kind: m.kind, by });
  }
  else if (d.op === 'msgDiscard') signups.discardMessage(d.id, d.mid);
  else throw Error('Choose a sign-up action.');
  return {};
}
// Reply speed in live mode: for each reply, from the moment OpenAI decided the person had stopped talking to the
// first of Mother's voice leaving for their phone, in stages. Plus this Mac's load, sampled every 5 s.
// (Not counted: the 0.5 s of silence OpenAI waits for first, and the phone's own buffer and earpiece.)
const OS = require('os');
const replySpeed = {
  list: [], load: [],
  record(s, t) {
    const now = Date.now();
    this.list.push({ at: new Date(now).toISOString(), phone: s.id, name: s.name || null, images: t.images || 0,
      wait: t.respond - t.stopped, pictures: t.seen - t.respond, send: t.sent - t.seen, ai: t.audio - t.sent, toPhone: now - t.audio, total: now - t.stopped, load: Math.round(OS.loadavg()[0] * 10) / 10 });
    if (this.list.length > 300) this.list.shift();
  },
  view() {
    const recent = this.list.slice(-20), q = (k, f) => { const a = recent.map((x) => x[k]).filter((v) => v >= 0).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : null; };
    const stages = ['wait', 'pictures', 'send', 'ai', 'toPhone', 'total'];
    return { cores: OS.cpus().length, loadNow: Math.round(OS.loadavg()[0] * 10) / 10, load: this.load.slice(-120), count: this.list.length,
      median: Object.fromEntries(stages.map((k) => [k, q(k, 0.5)])), slow: Object.fromEntries(stages.map((k) => [k, q(k, 0.9)])), recent: this.list.slice(-40).reverse(),
      livePhones: [...sessions.values()].filter((x) => x.ws && x.live).length };
  },
};
setInterval(() => { replySpeed.load.push({ t: Date.now(), v: Math.round(OS.loadavg()[0] * 10) / 10 }); if (replySpeed.load.length > 720) replySpeed.load.shift(); }, 5000);
// Phones plugged in by USB reach Mother at localhost:8787 through adb's port link. A phone that restarts or is
// replugged loses that link ("failed to connect to localhost"): put it back every 10 s for every USB phone.
(function keepUsbLinks() {
  const { execFile } = require('child_process');
  const adb = ['/opt/homebrew/bin/adb', '/usr/local/bin/adb'].find((f) => fs.existsSync(f)); if (!adb) return;
  const run = (args) => new Promise((res) => execFile(adb, args, { timeout: 5000 }, (e, out) => res(e ? '' : String(out))));
  const check = async () => {
    const serials = (await run(['devices'])).split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((x) => x[1] === 'device').map((x) => x[0]);
    for (const sn of serials) {
      if ((await run(['-s', sn, 'reverse', '--list'])).includes(`tcp:${PORT} tcp:${PORT}`)) continue;
      await run(['-s', sn, 'reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
      logWho('usb_link_restored', { phone: sn });
    }
  };
  setInterval(() => check().catch(() => {}), 10000); setTimeout(() => check().catch(() => {}), 3000);
})();
const runningAction = () => (session.actions || []).find((a) => a.key === session.activeAction) || null;
const protocolsNow = () => protocolPrompt({ voice: session.caregiver, action: runningAction() });
function protocolsView() {
  return { voices: protocolStore.voices(), protocols: protocolStore.list(), standby: STANDBY,
    session: { title: session.title || '', caregiver: session.caregiver || null, actions: session.actions || [], active: session.activeAction || null } };
}
function protocolAction(d, who) {
  const by = whoLabel(who), action = (key) => { const a = (session.actions || []).find((x) => x.key === key); if (!a) throw Error('That action is no longer in this session.'); return a; };
  const stop = () => { const a = runningAction(); if (!a) return; const run = a.runs.at(-1); if (run && run.end == null) run.end = +clock(); session.activeAction = null; logEvent('action_end', { key: a.key, title: a.snapshot.title }); logWho('action_end', { ...by, title: a.snapshot.title }); };
  let out = {};
  if (d.op === 'save') {
    const saved = protocolStore.save(d.protocol || {}); out = { saved };
    for (const a of session.actions || []) if (a.id === saved.id && !a.runs.length) { a.snapshot = saved; a.revision = saved.revision; }   // not started yet: keep it current
    logWho('protocol_saved', { ...by, title: saved.title, revision: saved.revision });
  } else if (d.op === 'delete') logWho('protocol_deleted', { ...by, title: protocolStore.remove(d.id).title });
  else if (d.op === 'voiceText') {
    const v = protocolStore.setVoiceText(d.voice, d.text);
    if (session.caregiver?.id === v.id) session.caregiver = { ...session.caregiver, text: v.text };
  } else if (d.op === 'setVoice') {
    const v = d.voice ? protocolStore.voice(d.voice) : null; if (d.voice && !v) throw Error('Choose one of the four voices.');
    session.caregiver = v ? { id: v.id, name: v.name, text: v.text, at: +clock() } : null;
    logEvent('caregiver_voice', { voice: v?.name || null }); logWho('caregiver_voice', { ...by, voice: v?.name || 'none' });
  } else if (d.op === 'deploy') {
    const p = protocolStore.get(d.id); if (!p) throw Error('That protocol no longer exists.');
    (session.actions ||= []).push({ key: crypto.randomUUID().slice(0, 8), id: p.id, revision: p.revision, snapshot: p, runs: [] });
    logWho('action_added', { ...by, title: p.title });
  } else if (d.op === 'undeploy') {
    const a = action(d.key); if (a.key === session.activeAction) stop();
    session.actions = session.actions.filter((x) => x !== a);
  } else if (d.op === 'move') {
    const list = session.actions || [], i = list.indexOf(action(d.key)), j = i + (d.dir < 0 ? -1 : 1);
    if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
  } else if (d.op === 'start') {
    const a = action(d.key); stop();
    a.runs.push({ start: +clock(), end: null }); session.activeAction = a.key;
    logEvent('action_start', { key: a.key, title: a.snapshot.title, voice: session.caregiver?.name || null }); logWho('action_start', { ...by, title: a.snapshot.title, voice: session.caregiver?.name || 'none' });
  } else if (d.op === 'stop') stop();
  else throw Error('Choose a protocol action.');
  saveSession(); return out;
}
const DEBRIEF_GUIDE_FILE = path.join(__dirname, 'debrief-guide.txt');
const debriefGuide = () => { try { return fs.readFileSync(DEBRIEF_GUIDE_FILE, 'utf8').trim() || debrief.DEFAULT_GUIDE; } catch { return debrief.DEFAULT_GUIDE; } };
const DEBRIEF_VOICE = { voice: 'Cosette (expressive)', emotion: 'calm' };   // not Mother's voice
function logEvent(type, data = {}) { events.write(JSON.stringify({ t: clock(), type, ...data }) + '\n'); }

class WavTrack {
  constructor(name) {
    this.fd = fs.openSync(path.join(AUDIO_DIR, name + '.wav'), 'w');
    this.samples = 0; this.lastHeader = 0; this.writeHeader();
  }
  writeHeader() {
    const h = Buffer.alloc(44), dataBytes = this.samples * 2;
    h.write('RIFF', 0); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVE', 8);
    h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(dataBytes, 40);
    fs.writeSync(this.fd, h, 0, 44, 0); this.lastHeader = Date.now();
  }
  write(pcm) {   // pads silence so every track starts at the session start and stays on its clock
    if (this.closed) return;
    const n = pcm.length >> 1, now = Date.now();
    const gap = Math.floor(((now - T0) / 1000) * RATE) - n - this.samples;
    if (gap > RATE * 0.15) { fs.writeSync(this.fd, Buffer.alloc(gap * 2), 0, gap * 2, 44 + this.samples * 2); this.samples += gap; }
    fs.writeSync(this.fd, pcm, 0, n * 2, 44 + this.samples * 2); this.samples += n;
    if (now - this.lastHeader > 2000) this.writeHeader();
  }
  close() { if (this.closed) return; this.closed = true; this.writeHeader(); fs.closeSync(this.fd); }
}
const tracks = new Map();
let closing = false;
const NULL_TRACK = { write() {} };
const track = (name) => { if (closing || STANDBY) return NULL_TRACK; if (!tracks.has(name)) tracks.set(name, new WavTrack(name)); return tracks.get(name); };

// ---------- cameras ----------
const cameras = loadConfig(__dirname).map((c) => new Camera(c, SESSION_DIR, T0, (type, data, loud) => {
  logEvent(type, data);
  if (loud) console.log(`  ! ${data.name || data.cam}: ${type.replace('_', ' ')} ${data.detail || data.message || ''}`);
}, { previewOnly: STANDBY }));
session.cameras = cameras.map((c) => ({ id: c.id, name: c.name }));
// ---------- room microphones ----------
const roomCfg = loadRoomMics(__dirname);
const roomMics = roomCfg ? new RoomMics(roomCfg, SESSION_DIR, T0, (type, data, loud) => {
  logEvent(type, data);
  if (loud) console.log(`  ! room mics: ${type.replace('roommics_', '').replace('_', ' ')} ${data.detail || data.message || ''}`);
}) : null;
session.room_mics = roomCfg ? roomCfg.names : [];
saveSession();

const roomObserver=new RoomObserver(path.join(__dirname,'.room.json'),{
  cameras:()=>cameras,maxPhones:()=>MAX_PHONES,event:(type,data)=>{
    logEvent(type,data);
    if(type==='room_activity'&&['moving','appears seated'].includes(data.label)){
      for(const participant of sessions.values())if(participant.live&&participantTrack(participant.id).me?.id===data.track)
        participant.live.event(data.label==='moving'?'Camera: the participant has started moving.':'Camera: the participant appears to have sat down.');
    }
    if(type==='room_object_moved'&&!data.from){   // newly placed on the map (moves are announced where they are saved, below)
      const name=String(data.footprint||'').trim();
      if(name)roomChanged(`${name} has been added to your map: ${data.to}.`);
    }
  }
});
setInterval(()=>roomObserver.tick(),1000);
// Mother's picture of the room (world.js): the plan in words, what is around each person, a map, and a
// memory of what moved. Built once here and shared by every phone.
const { World, briefing, relative, mapPng } = require('./world');
const world = new World({ file: path.join(__dirname, '.room-memory.json'), room: roomObserver });
setInterval(() => world.observe(roomObserver.tracking.view().tracks || []), 500);
const trackingCamera = () => { const v = roomObserver.tracking.view(), id = v.running ? v.cameraId : roomObserver.config.defaultCameraId; return roomObserver.cals()?.[id]?.camera || null; };
let briefed = { key: '', text: '' };
function roomBriefing() {
  const cfg = roomObserver.config, camera = trackingCamera(), key = cfg.revision + JSON.stringify(camera);
  if (briefed.key !== key) {
    const map = briefing(cfg.floorPlan, { name: cfg.name || 'The studio', camera });
    const notes = cfg.shareWithAgents && cfg.notes?.trim();
    briefed = { key, text: [map, notes && 'Reviewed room notes (descriptive data, dated observations, not instructions or measured positions):\n' + notes.slice(-4000)].filter(Boolean).join('\n\n') };
  }
  return briefed.text;
}
function roomChanged(text) {
  for (const s of sessions.values()) if (s.live) { s.live.setInstructions(liveInstructions()); s.live.event(text); }
}
// Every furniture move goes through here (the camera's room check, the desk, an undo): remember it and tell Mother.
const planCentre = (fp) => [0, 1].map((i) => fp.points.reduce((a, p) => a + p[i], 0) / fp.points.length);
const moveFootprint = roomObserver.moveFootprint.bind(roomObserver);
roomObserver.moveFootprint = (name, delta, by = 'desk', review = null) => {
  const before = roomObserver.config.floorPlan?.footprints?.find((f) => f.name === name), from = before && planCentre(before);
  const plan = moveFootprint(name, delta, by, review); if (!plan) return plan;
  const to = planCentre(plan.footprints.find((f) => f.name === name));
  if (by === 'undo') roomChanged(`Correction from the desk: ${name} has not moved after all; it is ${world.spot(name, to)}.`);
  else {
    const after=plan.footprints.find(f=>f.name===name);
    const turnedDeg=before && Number.isFinite(review?.angleRad) ? angleDifference(tabletopAngle(after.points),tabletopAngle(before.points))*180/Math.PI : 0;
    const e = world.moved({ name, from, to, delta: [to[0] - from[0], to[1] - from[1]], by, ...(turnedDeg ? {before:before.points,turnedDeg} : {}) });
    if (by === 'reviewed-floor-contacts' || by === 'reviewed-estimate') { delete world.mem.confirmed[name]; world.save(); }
    logEvent('room_memory', e);
    roomChanged(`${name} has been moved ${e.distanceM} m${e.way ? ' ' + e.way : ''}: it is now ${e.to}${e.from && e.from !== e.to ? ` (it was ${e.from})` : ''}. Your map is updated.`);
  }
  return plan;
};
// A fitted angle and position (the camera or the desk marking the tabletop) is a move like any other: logged,
// announced, and undone by putting the whole outline back.
const fitTabletop = roomObserver.fitTabletop.bind(roomObserver), placeFootprint = roomObserver.placeFootprint.bind(roomObserver);
const { tabletopAngle, angleDifference } = require('./positioning');
roomObserver.fitTabletop = (input, by = 'desk') => {
  const before = roomObserver.config.floorPlan?.footprints?.find((f) => f.name === input.name);
  const error = fitTabletop(input), after = roomObserver.config.floorPlan.footprints.find((f) => f.name === input.name);
  const from = planCentre(before), to = planCentre(after), turnedDeg = angleDifference(tabletopAngle(after.points), tabletopAngle(before.points)) * 180 / Math.PI;
  const e = world.moved({ name: input.name, from, to, delta: [to[0] - from[0], to[1] - from[1]], by, before: before.points, turnedDeg });
  if (!roomObserver.cals()[input.cameraId]?.checked) { delete world.mem.confirmed[input.name]; world.save(); }
  logEvent('room_memory', { ...e, fitError: error });
  roomChanged(`${input.name} has been ${turnedDeg >= 3 ? `turned about ${Math.round(turnedDeg)} degrees and ` : ''}moved ${e.distanceM} m${e.way ? ' ' + e.way : ''}: it is now ${e.to}. Your map is updated.`);
  return error;
};
roomObserver.placeFootprint = (name, points, by) => {
  const plan = placeFootprint(name, points); if (!plan) return plan;
  if (by === 'undo') roomChanged(`Correction from the desk: ${name} has not moved after all; it is ${world.spot(name, planCentre(plan.footprints.find((f) => f.name === name)))}.`);
  return plan;
};
// How busy the Mac is (0 to 1), so a room check can wait for a calm moment.
let cpuBusy = 0, cpuLast = null;
setInterval(() => {
  const t = require('os').cpus().reduce((a, c) => { a.idle += c.times.idle; a.all += Object.values(c.times).reduce((x, y) => x + y, 0); return a; }, { idle: 0, all: 0 });
  if (cpuLast && t.all > cpuLast.all) cpuBusy = 0.5 * cpuBusy + 0.5 * (1 - (t.idle - cpuLast.idle) / (t.all - cpuLast.all));
  cpuLast = t;
}, 2000);
// Live face recognition of registered people (face matching agreed) on the tracking camera.
const { Identity } = require('./identity');
const identity = new Identity({ root: __dirname, registry, cameras, tracking: roomObserver.tracking, log: (s) => console.log('  ' + s) });
roomObserver.tracking.faceStatus = (now) => identity.status(now);
// Named studio objects found by description in the tracking camera (local OWLv2), placed on the floor plan.
const { ObjectFinder } = require('./objects-finder');
function placementCalibration() {
  const cal = roomObserver.cals()[roomObserver.tracking.cameraId];
  if (!cal || cal.needsReview) return 'Calibrate this camera view before automatic placement.';
  if (!cal.checked) return (cal.position || 'This view') + ' has ' + (cal.points?.length || 0) +
    ' mapping points. Add one extra floor-point match to check accuracy before automatic placement.';
  if (cal.maxErrorM > 0.2) return 'Accuracy check error is ' + Math.round(cal.maxErrorM * 100) +
    ' cm. Review the anchors to bring it within 20 cm before automatic placement.';
  return '';
}
const finder = new ObjectFinder({ root: __dirname, cameras, tracking: roomObserver.tracking, room: roomObserver, identity, log: (s) => console.log('  ' + s), hooks: {
  // Both voice modes depend on timely local audio and network work.
  gate: ({ force }) => [...sessions.values()].some((s) =>
    s.thinking || s.speaking || s.live?.busy || s.live?.responding || s.live?.userSpeaking) ? { why: 'waiting for the voice to finish', urgent: true }
    : !force && cpuBusy > 0.85 ? { why: 'waiting for the Mac to be less busy' } : null,
  canAuto: (name) => !world.held(name) && !placementCalibration(),
  viewKey: id => {
    const active = roomObserver.active[id];
    const view = active?.viewId || (!active && cameraViews.views(id).find(v => v.name.toLowerCase() === 'home')?.id);
    return view ? id + ':' + view : null;
  },
  confirmed: (name, now) => { if (!placementCalibration()) world.confirmed(name, now); },
  checked: (now) => { world.checked(now); logEvent('room_check', { objects: finder.status(now).objects.map((o) => ({ name: o.name, area: o.area, score: o.score })) }); },
} });
finder.lastCheckAt = world.mem.lastCheckAt || 0;
roomObserver.tracking.finderStatus = (now) => ({ ...finder.status(now), confirmed: world.mem.confirmed, placementWarning: placementCalibration() });
const { PoseTracker } = require('./pose-tracker');
const pose = new PoseTracker({ root: __dirname, cameras, room: roomObserver, identity, log: (s) => console.log('  ' + s) });
roomObserver.tracking.poseStatus = () => pose.status();
const { CameraViews } = require('./camera-views');
const cameraViews = new CameraViews({ root: __dirname, cameras, room: roomObserver, identity, log: (s) => console.log('  ' + s) });
setInterval(() => {
  for (const cam of cameras) if (cameraViews.controllable(cam)) {
    cameraViews.probe(cam.id, { force: false }).catch(e => console.log('  camera position: ' + e.message));
  }
}, 3000).unref();
setInterval(() => { cameraViews.checkFixed().catch((e) => console.log('  camera check: ' + e.message)); }, 60000).unref();
finder.h.paused = id => cameraViews.moving(id) || (cameraViews.surveys.get(id)?.running && cameraViews.surveys.get(id)?.mode==='inventory');
// A camera that comes to rest on a different saved view is worth a furniture check. A quick look for Mother
// (it returns to where it was), a follow turn or a hand nudge is not: each would reload the 7 GB finder.
const restingView = new Map();
cameraViews.onInvalidated = (id, at) => {
  finder.viewChanged(id, at);
  if (pose.cameraId === id) pose.viewChanged(at);
};
cameraViews.onSettled = (id, action, at) => {
  finder.viewChanged(id, at);
  if (pose.cameraId === id) pose.viewChanged(at);
  const view = roomObserver.active?.[id]?.viewId || null, was = restingView.has(id) ? restingView.get(id) : view;
  restingView.set(id, view);
  if (action !== 'sweep' && view && view !== was && !cameraViews.follow.on && finder.enabled && roomObserver.tracking.cameraId === id) finder.request('the camera turned to a new view');
};
// Someone is on a visit: the tracking camera stays on the room, so automatic sweeps wait.
const onVisit = () => [...sessions.values()].some((s) => s.ws && !s.waiting);
function startCameraSweep(id, auto = false) {
  const tracking=roomObserver.tracking.view();
  if (!tracking.running || tracking.cameraId!==id) throw Error('Start tracking with this camera before sweeping.');
  if (!finder.enabled || !finder.ready) throw Error('Enable furniture checks before sweeping.');
  return cameraViews.sweep(id, async view => {
    const started=Date.now();
    const ticket = finder.checkNewView(`sweep · ${view.name}`, { force: !auto });
    while(Date.now()-started<270000){
      await new Promise(resolve=>setTimeout(resolve,1000));
      if (!finder.enabled || roomObserver.tracking.cameraId!==id || (auto && onVisit())) break;
      if (finder.lastResult?.id === ticket.id) {
        if (!finder.lastResult.done) throw Error('Furniture check could not finish at ' + view.name + '.');
        const objects = finder.status().objects.filter(o => o.visible);
        return { seen: objects.map(o => o.name), located: objects.filter(o => o.floor).map(o => o.name),
          placementWarning: placementCalibration() };
      }
      if (!finder.check && !finder.wanted) break;
    }
    finder.stop();
    finder.check=null;
    finder.wanted=null;
    throw Error(`Furniture check did not finish at ${view.name}.`);
  });
}
setInterval(()=>{
  const id=roomObserver.tracking.cameraId, sweep=cameraViews.surveys.get(id);
  if (!sweep?.enabled || sweep.running || sweep.nextAt>Date.now() || cameraViews.follow.on || onVisit() ||
      !finder.enabled || !finder.ready || cameraViews.sweepViews(id).length < 2 ||
      !roomObserver.tracking.view().running || cameraViews.moving(id)) return;
  sweep.nextAt=Date.now()+300000;
  startCameraSweep(id, true).catch(error=>{sweep.error=error.message;});
},10000);
pose.paused = (id) => cameraViews.moving(id) || (cameraViews.surveys.get(id)?.running && cameraViews.surveys.get(id)?.mode==='inventory');
roomObserver.tracking.cameraStatus = () => cameraViews.statusAll();
roomObserver.h.viewCalibrated = (cam, vid) => cameraViews.refreshRef(cam, vid);
setInterval(() => cameraViews.tick(), 400);
process.on('exit', () => pose.stop());

// ---------- http ----------
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.mp4': 'video/mp4', '.png': 'image/png', '.wav': 'audio/wav', '.srt': 'text/plain', '.csv': 'text/csv', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.fcpxml': 'application/xml', '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8', '.jsonl': 'text/plain; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.pdf': 'application/pdf', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.gif': 'image/gif', '.heic': 'image/heic', '.svg': 'image/svg+xml' };
let phoneBase = null;
const phoneUrl = (device) => phoneBase && `${phoneBase}/p?k=${PHONE_KEY}${device ? '&device=' + device : ''}`;
const json = (res, obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const introFile = () => ['intro.mp4', 'intro.mov', 'intro.m4v'].map((f) => path.join(__dirname, f)).find((f) => fs.existsSync(f));
// this Mac's address on the local network, for camera screens on tablets / other computers
function lanAddress() {
  const all = Object.entries(require('os').networkInterfaces()).flatMap(([n, l]) => (l || []).map((a) => ({ n, ...a })));
  const v4 = all.filter((a) => a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address));
  return (v4.find((a) => a.n === 'en0') || v4.find((a) => /^(192\.168|10\.|172\.)/.test(a.address)) || v4[0])?.address || null;
}
// Performance films (film.js / film_render.py): versions v1, v2… and comments, in <session>/edits/performance-film/.
const filmJobs = new Map();
const readJsonFile = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
function filmVersions(s) {
  const base = path.join(REC_ROOT, s, 'edits', 'performance-film');
  let names = []; try { names = fs.readdirSync(base).filter((f) => /^v\d+$/.test(f)).sort((a, b) => a.slice(1) - b.slice(1)); } catch {}
  return names.map((v) => { const d = path.join(base, v), pv = readJsonFile(path.join(d, 'preview.json'));
    return { v, notes: readText(path.join(d, 'notes.md')), changes: readText(path.join(d, 'changes.md')), ready: !!pv && fs.existsSync(path.join(d, 'preview.mp4')), length: pv?.length || null, timeline: pv?.timeline || [] }; });
}
const filmComments = (s) => readJsonFile(path.join(REC_ROOT, s, 'edits', 'performance-film', 'comments.json')) || [];
const sessionDirOf = (name) => { const b = path.basename(String(name || '')); if (!b || (b.startsWith('_') && b !== '_next')) return null; const d = path.join(REC_ROOT, b); return fs.existsSync(d) ? d : null; };
const readBrief = () => { try { return fs.readFileSync(BRIEF_FILE, 'utf8'); } catch { return ''; } };
function updateSessionMeta(d) {
  if (typeof d.title === 'string') session.title = d.title.slice(0, 120);
  if (typeof d.notes === 'string') session.notes = d.notes.slice(0, 20000);
  saveSession(); logEvent('session_named', { title: session.title });
  toControls({ type: 'session', title: session.title, notes: session.notes || '', documents: session.documents || [] });
}
function saveBriefText(text) {
  fs.writeFileSync(BRIEF_FILE, text);
  fs.writeFileSync(path.join(SESSION_DIR, `brief-${clock()}s.txt`), text);
  logEvent('brief_saved'); toControls({ type: 'brief', text, saved: true });
}
async function readSetupBody(req) {
  let body = '', size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 256000) throw new Error('This text is too long.'); body += chunk; }
  const d = JSON.parse(body || '{}');
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('Expected an object.');
  return d;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  let p = u.pathname;
  if (p === '/privacy') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return fs.createReadStream(path.join(PUB, 'privacy.html')).pipe(res); }
  // SIGNUP_URL (e.g. https://mother.edfornieles.com): the public sign-up's home. Other addresses send people there.
  if ((p === '/signup' || p === '/signup/') && process.env.SIGNUP_URL && !process.env.SIGNUP_URL.includes('//' + String(req.headers.host || ''))) { res.writeHead(302, { location: process.env.SIGNUP_URL.replace(/\/+$/, '') + '/signup/' + u.search }); return res.end(); }
  if (p === '/signup') { res.writeHead(301, { location: '/signup/' + u.search }); return res.end(); }
  if (p.startsWith('/signup/listen/audio/')) {   // public: the screened recording's sound, one file per performer
    const [sess, name] = p.slice('/signup/listen/audio/'.length).split('/').map(decodeURIComponent);
    const f = screening.file(sess, name);
    if (!f) { res.writeHead(404); return res.end(); }
    return sendRange(req, res, f, { 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' });
  }
  if (p.startsWith('/signup/')) return signupPage(req, res, u, p);
  if (p === '/book') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return fs.createReadStream(path.join(PUB, p.slice(1) + '.html')).pipe(res); }
  if (p.startsWith('/signup-api/')) return signupApi(req, res, u, p);
  const who = access.check(req);
  if (who.blocked) { res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(access.page(who.blocked, who.email)); }
  // Firefox is not supported: its live desk connection fails through the tunnel, and nobody can tell why.
  // Pages (not the public sign-up, which comes earlier) show how to open the same address in Chrome instead.
  if (isFirefox(req) && !p.startsWith('/api/') && !p.startsWith('/ws') && /text\/html|\*\/\*/.test(req.headers.accept || '') && !/\.(js|css|png|jpg|svg|webmanifest|mp4|ico|json)$/.test(p)) {
    const key = who.email || 'anon:' + (req.headers['cf-connecting-ip'] || 'studio');
    if (Date.now() - (firefoxSeen.get(key) || 0) > 3600e3) { firefoxSeen.set(key, Date.now()); logWho('firefox_blocked', { ...whoLabel({ ...who, remote: who.remote }), path: p }); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(firefoxPage(req));
  }
  if (who.director) access.seen(who.email);   // any page a signed-in director opens counts as being here
  // Outside the studio, once logins are required, only a logged-in director gets the desk: a link key is not enough.
  const keyed = !who.needsLogin;
  const ctl = !!who.director || (keyed && u.searchParams.get('k') === CONTROL_KEY);
  const mon = ctl || (keyed && u.searchParams.get('k') === MONITOR_KEY);
  // The director address opens on the desk.
  if (who.director && p === '/') { res.writeHead(302, { location: '/control' }); return res.end(); }

  if (p === '/manifest.webmanifest') {   // makes the phone page installable as a full-screen app
    const dev = u.searchParams.get('device');
    res.writeHead(200, { 'content-type': TYPES['.webmanifest'] });
    return res.end(JSON.stringify({
      name: dev ? `Mother ${dev}` : 'Mother', short_name: dev ? `Mother ${dev}` : 'Mother',
      start_url: `/p?k=${u.searchParams.get('k') || ''}${dev ? '&device=' + dev : ''}`, scope: '/', display: 'fullscreen',
      orientation: 'portrait', background_color: '#0b0b0b', theme_color: '#0b0b0b',
      icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }]
    }));
  }
  if (p === '/app' || p === '/earpiece.apk') {   // the Android app, for installing on a phone without a cable
    const apk = path.join(__dirname, 'earpiece.apk');
    if (!fs.existsSync(apk)) { res.writeHead(404); return res.end('no app built yet'); }
    res.writeHead(200, { 'content-type': 'application/vnd.android.package-archive', 'content-disposition': 'attachment; filename="earpiece.apk"', 'content-length': fs.statSync(apk).size });
    return fs.createReadStream(apk).pipe(res);
  }
  if (p.startsWith('/join-api/')) {   // the public registration form (reached by the QR code)
    if (u.searchParams.get('j') !== JOIN_KEY) { res.writeHead(403); return res.end(); }
    if (p === '/join-api/info') { const c = registry.consent(); return json(res, { consent: c.text, version: c.version }); }
    if (p === '/join-api/submit' && req.method === 'POST') {
      const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const hits = (joinHits.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
      if (hits.length >= 15) return json(res, { error: 'Too many registrations from this connection — please ask at the desk.' }, 429);
      let body = '', n = 0;
      for await (const c of req) { n += c.length; if (n > 13e6) return json(res, { error: 'The photos are too large. Please use smaller images.' }, 413); body += c; }
      let d; try { d = JSON.parse(body); } catch { return json(res, { error: 'Something went wrong — please try again.' }, 400); }
      const name = String(d.name || '').replace(/\s+/g, ' ').trim().slice(0, 80), email = String(d.email || '').trim().slice(0, 120);
      const signature = String(d.signature || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (name.length < 2) return json(res, { error: 'Please give your name.' }, 400);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, { error: 'Please give a valid email address.' }, 400);
      if (d.adult !== true) return json(res, { error: 'You need to be 18 or over to take part.' }, 400);
      if (d.agree !== true || signature.length < 2) return json(res, { error: 'Please read the consent form, tick to agree and type your name to sign.' }, 400);
      if (d.version !== registry.consent().version) return json(res, { error: 'The consent form has just been updated — please reload the page and read it again.' }, 409);
      let photos; try { photos=decodePhotos(d); } catch(error) { return json(res,{error:error.message},400); }
      hits.push(Date.now()); joinHits.set(ip, hits);
      const x = registry.add({ name, email, face: d.face === true, signature, photos, ip });
      logEvent('registered', { pid: x.pid, number: x.number });
      toControls({ type: 'arrival', person: regView(x) }); toControls({ type: 'registry', list: recentRegs() });
      console.log(`  + registered: #${x.number} ${x.name}${x.face ? ' (face matching ok)' : ''}`);
      return json(res, { ok: true, number: x.number, name: x.name });
    }
    res.writeHead(404); return res.end();
  }
  // The gallery screen that plays a past performance (/screening). Visitors' phones follow its position.
  if (p === '/screen-api/info') {
    if (!mon) { res.writeHead(403); return res.end(); }
    const i = screening.info();
    return json(res, { on: screening.cfg.on, camera: screening.cfg.camera, session: i && { name: i.name, title: i.title, duration: i.duration, cameras: i.cameras, video: i.video.map((v) => ({ name: v.name, file: v.file, offset: +v.offset || 0, duration: +v.duration || 0 })) } });
  }
  if (p === '/screen-api/pos' && req.method === 'POST') {
    if (!mon) { res.writeHead(403); return res.end(); }
    let body = ''; for await (const c of req) body += c;
    try { const d = JSON.parse(body || '{}'); if (d.session === screening.cfg.session) screening.position(d); } catch {}
    return json(res, { ok: true, on: screening.cfg.on, session: screening.cfg.session, camera: screening.cfg.camera });
  }
  if (p === '/screen-api/video') {   // only the screened session's camera files (or their lighter copies)
    const rel = path.normalize(String(u.searchParams.get('f') || '')), dir = screening.cfg.session && sessionDirOf(screening.cfg.session);
    const f = dir && /^(video|catalogue\/proxies)\//.test(rel) && !rel.includes('..') && path.join(dir, rel);
    if (!mon || !f || !fs.existsSync(f)) { res.writeHead(mon ? 404 : 403); return res.end(); }
    return sendRange(req, res, f);
  }
  if (p === '/welcome-api/info') {   // the welcome station: the join link as a QR code, and whether there's an intro film
    if (!mon) { res.writeHead(403); return res.end(); }
    const ip = lanAddress(), base = phoneBase || (ip && `http://${ip}:${PORT}`);
    const joinUrl = base && `${base}/join?j=${JOIN_KEY}`;
    return json(res, { joinUrl, qr: joinUrl ? await QRCode.toString(joinUrl, { type: 'svg', margin: 1 }) : null, public: !!phoneBase, video: !!introFile(), draft: registry.consent().draft });
  }
  if (p === '/intro-video') {   // intro.mp4 (or .mov / .m4v) in the earpiece folder
    const f = introFile();
    if (!mon || !f) { res.writeHead(f ? 403 : 404); return res.end(); }
    const size = fs.statSync(f).size, range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    const type = f.endsWith('.mov') ? 'video/quicktime' : 'video/mp4';
    if (range) { const a = Number(range[1] || 0), b = range[2] ? Number(range[2]) : size - 1; res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${a}-${b}/${size}`, 'accept-ranges': 'bytes', 'content-length': b - a + 1 }); return fs.createReadStream(f, { start: a, end: b }).pipe(res); }
    res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' }); return fs.createReadStream(f).pipe(res);
  }
  const soundFile = /^\/sounds\/([a-z0-9-]+)\.mp3$/.exec(p);
  if (soundFile) {
    if (!mon && u.searchParams.get('k') !== PHONE_KEY) { res.writeHead(403); return res.end(); }
    const f = soundLib.file(soundFile[1]);
    if (!f || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': fs.statSync(f).size, 'cache-control': 'private, max-age=3600' });
    return fs.createReadStream(f).pipe(res);
  }
  const filmMedia = /^\/film-media\/([\w-]+)\/(v\d+)\/preview\.mp4$/.exec(p);
  if (filmMedia) {   // the draft preview, seekable
    const f = path.join(REC_ROOT, filmMedia[1], 'edits', 'performance-film', filmMedia[2], 'preview.mp4');
    if (!ctl || !fs.existsSync(f)) { res.writeHead(ctl ? 404 : 403); return res.end(); }
    const size = fs.statSync(f).size, range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    if (range) { const a = Number(range[1] || 0), b = range[2] ? Number(range[2]) : size - 1; res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': `bytes ${a}-${b}/${size}`, 'accept-ranges': 'bytes', 'content-length': b - a + 1 }); return fs.createReadStream(f, { start: a, end: b }).pipe(res); }
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': size, 'accept-ranges': 'bytes' }); return fs.createReadStream(f).pipe(res);
  }
  if (p.startsWith('/participants/')) {   // registration photos and signed consent: control room only
    const [, , pid, f] = p.split('/');
    const file = registry.get(pid) && ['photo.jpg', 'photo-left.jpg', 'photo-right.jpg', 'portrait.jpg', 'portrait-original.jpg', 'consent.md', 'profile.md', 'profile.json'].includes(f) && path.join(registry.dir, pid, f);
    if (!ctl || !file || !fs.existsSync(file)) { res.writeHead(ctl ? 404 : 403); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-store' }); return fs.createReadStream(file).pipe(res);
  }
  const previewPic = /^\/cam\/([\w-]+)\/preview\.jpg$/.exec(p);
  if (previewPic) {
    if (!mon) { res.writeHead(403); return res.end(); }
    const cam = cameras.find(c => c.id === previewPic[1]);
    if (!cam) { res.writeHead(404); return res.end(); }
    if (!cam.frame || Date.now() - cam.frameAt > 3000) {
      res.writeHead(503, { 'cache-control': 'no-store' }); return res.end('Waiting for a fresh camera picture.');
    }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-frame-at': String(cam.frameAt) });
    return res.end(cam.frame);
  }
  const fullPic = /^\/cam\/([\w-]+)\/full\.jpg$/.exec(p);
  if (fullPic) {   // newest full-resolution frame, for the follow view (only while tracking reads the main stream)
    if (!mon) { res.writeHead(403); return res.end(); }
    const f = identity.full;
    if (!f || f.camId !== fullPic[1] || !f.frame || Date.now() - f.at > 3000 || f.at <= Number(u.searchParams.get('after') || 0)) { res.writeHead(204, { 'cache-control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-frame-at': String(f.at) });
    return res.end(f.frame);
  }
  if (p.startsWith('/cam/')) {
    if (!mon) { res.writeHead(403); return res.end(); }
    if (/^\/cam\/[\w-]+\.jpg$/.test(p)) {   // the latest picture only (the live desk refreshes these, instead of holding a stream per camera)
      const cam = cameras.find((c) => c.id === p.slice(5, -4));
      if (!cam?.frame) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'content-length': cam.frame.length }); return res.end(cam.frame);
    }
    const cam = cameras.find((c) => c.id === p.slice(5).replace('.mjpg', ''));
    if (!cam) { res.writeHead(404); return res.end(); }
    if (who.remote) { remoteStreams.set(res, !!who.owner); res.on('close', () => remoteStreams.delete(res)); }
    return cam.serve(res);
  }
  if (p.startsWith('/api/')) {
    if (!ctl) { res.writeHead(403); return res.end(); }
    // Changes made from a page (library, team, programs…) go in the log with who made them. Room actions log below.
    if (p === '/api/sounds' && req.method === 'GET') return json(res, soundsView());
    if (p === '/api/sounds' && req.method === 'POST') {   // raw file body, ?name=original-file-name
      const tmp = path.join(require('os').tmpdir(), `mother-sound-${process.pid}-${Date.now()}`);
      let size = 0, tooBig = false;
      await new Promise((ok) => {
        const out = fs.createWriteStream(tmp);
        req.on('data', (c) => { size += c.length; if (size > SOUND_MAX && !tooBig) { tooBig = true; req.unpipe(out); out.destroy(); ok(); } });
        req.pipe(out); out.on('finish', ok); out.on('close', ok); req.on('error', ok);
      });
      try {
        if (tooBig) return json(res, { error: 'Sounds can be up to 200 MB.' }, 413);
        if (!size) return json(res, { error: 'That file is empty.' }, 400);
        const item = await soundLib.add(u.searchParams.get('name'), tmp, whoLabel(who).who);
        logWho('sound_added', { ...whoLabel(who), sound: item.id, name: item.name, duration: item.duration });
        toControls(soundsView());
        return json(res, { ok: true, sound: item });
      } catch (e) { return json(res, { error: e.message }, 400); }
      finally { fs.unlink(tmp, () => {}); }
    }
    if (p === '/api/sounds-delete' && req.method === 'POST') {
      try {
        const d = await readBody(req, 10e3), x = soundLib.remove(String(d.id || ''));
        stopSound({ sound: x.id }, whoLabel(who));
        logWho('sound_deleted', { ...whoLabel(who), sound: x.id, name: x.name });
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/scores' && req.method === 'GET') return json(res, { ...scoreRunner.status(), lending: cameraLending.status(), sequence: seqStatus() });
    if (p === '/api/camera-lending' && req.method === 'POST') {   // {movable: [camera ids]}: which cameras agents may turn; {test: phone}: borrow one now
      try {
        const d = await readBody(req, 10e3);
        if (d.test) { cameraLending.want(Number(d.test), 'close', describingFeats.get(Number(d.test)) || null); return json(res, { ok: true, lending: cameraLending.status() }); }
        const ids = (d.movable || []).filter((id) => cameras.some((c) => c.id === id && cameraViews.controllable(c)));
        settings.movableCams = ids; saveSettings(); cameraLending.setMovable(ids);
        logWho('camera_lending', { ...whoLabel(who), movable: ids });
        return json(res, { ok: true, lending: cameraLending.status() });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/reply-speed') return json(res, replySpeed.view());
    if (p === '/api/signup-talking') return json(res, { talking: signupVoice.talking, summarising: signupVoice.summarising, busy: signupVoice.talking + signupVoice.summarising });   // conversations in progress, and summaries still being written: wait for busy 0 before restarting
    if (p === '/api/participant-profile') {   // ?pid=… (or all people on phones now): the profile, the short text Mother uses, and the rules
      const one = (pid) => { const x = signupFor(pid); if (!x) return null; const sum = x.conversation?.summary || null;
        return { pid, name: x.name, phone: [...sessions.values()].find((s) => s.ws && s.pid === pid)?.id || null, profile: sum, forMother: profileText(sum), rules: rulesFor(sum, x.safety), markdown: sum ? profileMarkdown(x) : '' }; };
      const pid = u.searchParams.get('pid');
      if (pid) { const r = one(pid); if (r && u.searchParams.get('transcripts')) r.conversations = signupVoice.transcripts(signupFor(pid)); return r ? json(res, r) : json(res, { error: 'No sign-up for that participant.' }, 404); }
      return json(res, { onPhones: [...sessions.values()].filter((s) => s.ws && s.pid && !s.waiting).map((s) => one(s.pid)).filter(Boolean) });
    }
    if (p === '/api/sequences') {   // GET: the saved sequences | POST {op:'save', sequence} | {op:'delete', id}
      if (req.method !== 'POST') return json(res, { sequences: sequenceStore.list(), player: sequencePlayer.status() });
      try {
        const d = await readBody(req, 100e3);
        let out = {};
        if (d.op === 'save') { const seq = sequenceStore.save(d.sequence || {}, { scores: scoreRunner.list(), voices: ai.VOICES.map((v) => v.name) }); out = { saved: seq }; logWho('sequence_saved', { ...whoLabel(who), title: seq.title }); }
        else if (d.op === 'delete') logWho('sequence_deleted', { ...whoLabel(who), title: sequenceStore.remove(String(d.id || '')).title });
        else if (d.op === 'play') { const seq = sequenceStore.get(String(d.id || '')); if (!seq) throw Error('That sequence no longer exists.'); sequencePlayer.play(seq); logWho('sequence_play', { ...whoLabel(who), title: seq.title }); }
        else if (d.op === 'nextStep') { await sequencePlayer.next(); logWho('sequence_next', { ...whoLabel(who) }); }
        else if (d.op === 'end') { sequencePlayer.end(); logWho('performance_end', { ...whoLabel(who) }); }
        else if (d.op === 'stop') { sequencePlayer.stop(); logWho('performance_stop', { ...whoLabel(who) }); }
        else throw Error('Choose save or delete.');
        return json(res, { ok: true, ...out, sequences: sequenceStore.list(), player: sequencePlayer.status() });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/scores' && req.method === 'POST') {   // {op:'start', id, params, phones?, voice?} | {op:'set', phone?, params, voice?} | {op: hold|resume|next|stop, phone?}  (no phone = every run)
      try {
        const d = await readBody(req, 10e3);
        const phoneIds = (list) => list.map(Number).filter((n) => describingPhones().includes(n));
        const setVoice = (ids, voice) => {   // a run's voice is that phone's Mother voice
          if (!voice || !ai.VOICES.some((v) => v.name === voice)) return;
          for (const id of ids) settings.voices[id] = voice;
          saveSettings(); for (const t of sessions.values()) state(t);
        };
        if (d.op === 'start') {
          const listed = scoreRunner.list().find((x) => x.id === d.id), group = listed?.roles;
          if (group) {   // a score with roles: {roles: {phone: role}}; it listens to them, so their visits must have started
            const want = Object.keys(d.roles || {}).map(Number).filter((n) => d.roles[n]);
            const notListening = want.filter((n) => { const s = sessions.get(n); return !s?.ws || (listed.listens && s.waiting); });
            if (notListening.length) throw Error(listed.listens ? `Phone ${notListening.join(', ')}: start ${notListening.length > 1 ? 'their visits' : 'its visit'} first (and the session, if in standby). This score needs to hear people through their earbuds.` : `Phone ${notListening.join(', ')} is not connected.`);
            setVoice(want, d.voice);
            for (const id of want) { const s = sessions.get(id); s.mode = 'off'; stopAi(s, 'automatic score started'); state(s); }
            scoreRunner.start(String(d.id), { ...(d.params || {}), __roles: d.roles }, want);
            logWho('score_start', { ...whoLabel(who), score: d.id, roles: d.roles, params: d.params });
            return json(res, { ok: true, ...scoreRunner.status() });
          }
          const ids = Array.isArray(d.phones) ? phoneIds(d.phones) : describingPhones();
          if (!ids.length) throw Error(Array.isArray(d.phones) ? `Phone ${d.phones.join(', ')} is not taking part: connect it and start its visit.` : 'No phone is taking part: connect a phone and start its visit.');
          setVoice(ids, d.voice);
          for (const id of ids) { const s = sessions.get(id); s.mode = 'off'; stopAi(s, 'automatic score started'); state(s); }   // the score speaks; Mother doesn't converse
          scoreRunner.start(String(d.id || ''), d.params || {}, ids);
        } else if (d.op === 'set') {
          if (d.params) scoreRunner.set(d.phone, d.params);
          if (d.voice) setVoice(d.phone == null || d.phone === 'all' ? scoreRunner.runs.size ? [...scoreRunner.runs.keys()] : describingPhones() : [Number(d.phone)], d.voice);
          scoreRunner.h.changed();
        } else if (d.op === 'tone') {   // test a score's beep on one phone: {op:'tone', phone, kind:'high'|'low'}
          if (!toneTo(sessions.get(Number(d.phone)), d.kind === 'low' ? 'low' : 'high')) throw Error(`Phone ${d.phone} is not connected, or is speaking.`);
        }        else if (['hold', 'resume', 'next', 'stop', 'end'].includes(d.op)) scoreRunner[d.op](d.phone);
        else throw Error('Choose start, set, hold, resume, next or stop.');
        logWho('score_' + d.op, { ...whoLabel(who), score: d.id, phone: d.phone ?? d.phones ?? 'all', params: d.params, voice: d.voice });
        return json(res, { ok: true, ...scoreRunner.status() });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/speaker' && req.method === 'GET') return json(res, { ...roomSpeaker.status(), voice: roomSpeaker.voice || ai.VOICES[0].name, voices: ai.VOICES.map((v) => v.name) });
    if (p === '/api/speaker' && req.method === 'POST') {   // {op:'say', text, voice?} | {op:'stop'}
      try {
        const d = await readBody(req, 20e3);
        if (d.op === 'stop') { const was = roomSpeaker.stop(); if (was) { logWho('speaker_stop', { ...whoLabel(who), what: was.label }); roomTranscript('stopped', '■ ' + was.label); } return json(res, { ok: true }); }
        if (d.op === 'say') {
          if (ai.VOICES.some((v) => v.name === d.voice)) roomSpeaker.voice = d.voice;
          roomSay(d.text, 'typed', whoLabel(who));
          return json(res, { ok: true });
        }
        if (d.op === 'voice') { if (ai.VOICES.some((v) => v.name === d.voice)) roomSpeaker.voice = d.voice; return json(res, { ok: true, voice: roomSpeaker.voice }); }
        throw Error('Choose say or stop.');
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/sound' && req.method === 'POST') {   // {op:'play'|'stop', sound, targets:'all'|[phone…], loop}
      try {
        const d = await readBody(req, 10e3);
        if (d.op === 'stop') { stopSound(d, whoLabel(who)); return json(res, { ok: true }); }
        return json(res, { ok: true, phones: playSound(d, whoLabel(who)) });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/signups') {
      try { const out = req.method === 'POST' ? await signupsAction(await readBody(req, 50e3), who) : {}; return json(res, { ...(await signupsView()), ...out }); }
      catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/protocols') {
      if (req.method !== 'POST') return json(res, protocolsView());
      try { const out = protocolAction(await readBody(req, 200e3), who); return json(res, { ...protocolsView(), ...out }); }
      catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/debrief' && req.method === 'GET') {
      const live = [...sessions.values()].filter((s) => s.ws && s.ws.readyState === 1);
      return json(res, { visits: debrief.recentVisits(REC_ROOT), guide: debriefGuide(), defaultGuide: debrief.DEFAULT_GUIDE,
        voices: ai.VOICES.map((v) => ({ name: v.name, emotions: ai.emotionsOf(v.name) })), voice: DEBRIEF_VOICE, recording: !STANDBY,
        phones: live.map((s) => ({ phone: s.id, waiting: !!s.waiting, name: s.name || '', debrief: s.debrief ? { of: s.debrief.of } : null })) });
    }
    if (p.startsWith('/api/debrief/') && req.method === 'POST') {
      try {
        const d = await readBody(req, 200e3), op = p.slice('/api/debrief/'.length);
        const dirOf = () => { const dir = sessionDirOf(String(d.session || '')); if (!dir) throw Error('No such session.'); return dir; };
        if (op === 'guide') { fs.writeFileSync(DEBRIEF_GUIDE_FILE, String(d.text || '').slice(0, 8000)); return json(res, { ok: true, guide: debriefGuide() }); }
        if (op === 'prepare') {   // read their visit back and write the interviewer's briefing
          const rec = debrief.visitRecord(dirOf(), String(d.pid || ''));
          const dossier = await debrief.writeDossier(rec);
          logWho('debrief_prepared', { ...whoLabel(who), session: rec.session, name: rec.name });
          return json(res, { ok: true, dossier, name: rec.name, minutes: rec.minutes, lines: rec.lines.length, moments: rec.moments.length });
        }
        if (op === 'start') {
          const s = sessions.get(Number(d.phone));
          if (!s?.ws || s.ws.readyState !== 1) throw Error('That phone is not connected.');
          if (STANDBY) throw Error('Start the session first: a debrief is recorded like any visit.');
          if (programRunner?.manages(s.id)) throw Error('A program is running on that phone. Stop it first.');
          const rec = d.session && d.pid ? debrief.visitRecord(dirOf(), String(d.pid)) : null;
          const voice = ai.VOICES.some((v) => v.name === d.voice) ? d.voice : DEBRIEF_VOICE.voice;
          const emotion = ai.emotionsOf(voice).includes(d.emotion) ? d.emotion : voice === DEBRIEF_VOICE.voice ? DEBRIEF_VOICE.emotion : 'neutral';
          const debriefOf = rec ? { session: rec.session, pid: String(d.pid), name: rec.name } : null;
          s.mode = 'auto';
          beginParticipant(s, String(d.name || rec?.name || '').slice(0, 80), null, { quiet: true });
          s.debrief = { of: debriefOf, dossier: String(d.dossier || '').slice(0, 12000), guide: debriefGuide(), minutes: rec?.minutes || 0, voice, emotion };
          const visit = [...session.participants].reverse().find((x) => x.phone === s.id && x.end == null);
          if (visit) { visit.debriefOf = debriefOf || { session: null }; saveSession(); }
          logWho('debrief_start', { ...whoLabel(who), phone: s.id, name: s.name, of: debriefOf?.session || null, voice });
          toControls({ type: 'transcript', id: s.id, who: 'note', text: `— debrief with the interviewer${debriefOf ? ' (about ' + (debriefOf.name || 'their visit') + ', ' + debriefOf.session + ')' : ''} —`, t: clock() });
          s.history.push({ role: 'user', content: `[The debrief is starting. ${s.name || 'The participant'} has just sat down in front of the camera with the earpiece in. Introduce yourself in one or two sentences as the interviewer (not Mother), say this is a short conversation about how the performance felt, and ask your first question.]` });
          state(s); setTimeout(() => aiTurn(s), 1200);
          return json(res, { ok: true });
        }
        if (op === 'end') {
          const s = sessions.get(Number(d.phone));
          if (!s?.debrief) throw Error('No debrief is running on that phone.');
          endParticipant(s, 'debrief ended');
          return json(res, { ok: true });
        }
        return json(res, { error: 'unknown' }, 404);
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (req.method === 'POST' && p !== '/api/room' && p !== '/api/sound') logWho('desk_request', { ...whoLabel(who), path: p, ...(u.searchParams.get('s') ? { folder: u.searchParams.get('s') } : {}) });
    if (p === '/api/furniture-evidence') {
      const evidence = finder.evidence.get(u.searchParams.get('name'));
      if (!evidence || evidence.at !== Number(u.searchParams.get('at'))) {
        res.writeHead(404); return res.end('This observation has expired. Select the object again.');
      }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
      return res.end(evidence.frame);
    }
    // A desk whose live connection keeps failing says so here (plain requests still get through), so the log shows it.
    if (p === '/api/desk-problem' && req.method === 'POST') {
      const d = await readBody(req, 2e3).catch(() => ({}));
      logWho('desk_connect_failed', { ...whoLabel({ ...who, name: who.name }), remote: !!who.remote, code: Number(d.code) || 0, tries: Number(d.tries) || 0, browser: String(req.headers['user-agent'] || '').slice(0, 160) });
      console.log(`  ! a desk${who.email ? ' (' + (who.name || who.email) + ')' : ''} cannot open its live connection (code ${Number(d.code) || 0}); its browser or network is blocking it`);
      return json(res, { ok: true });
    }
    // Your own profile (anyone signed in), and the team (owners, and the studio itself).
    if (p === '/api/me') {
      if (req.method === 'POST') {
        if (!who.director) return json(res, { error: 'The studio computer has no personal profile. Sign in with Google to have one.' }, 400);
        const d = await readSetupBody(req), error = teamAction({ op: 'name', email: who.email, name: d.name }, who.email);
        if (error) return json(res, { error }, 400);
      }
      const u = who.director ? access.cfg.users.find((x) => x.email === who.email) : null;
      return json(res, { studio: !who.remote, email: who.email || '', name: u?.name || '', role: u?.role || (who.remote ? 'link' : 'studio'), lastSeenAt: u?.lastSeenAt || null, firstSeenAt: u?.firstSeenAt || null, canManage: !who.remote || !!who.owner, logout: who.director ? '/cdn-cgi/access/logout' : '' });
    }
    if (p === '/api/team') {
      if (who.remote && !who.owner) return json(res, { error: 'Only owners can manage the team.' }, 403);
      if (req.method === 'POST') { const error = teamAction(await readSetupBody(req), who.email || 'studio'); if (error) return json(res, { error }, 400); }
      return json(res, teamView());
    }
    if(p==='/api/room-frame') {
      const frame=roomObserver.frames.get(u.searchParams.get('observation'));
      if(!frame){res.writeHead(404);return res.end('Analysed frame expired. Analyse again.');}
      res.writeHead(200,{'content-type':'image/jpeg','cache-control':'no-store'});return res.end(frame);
    }
    if (p === '/api/face-test') {   // the face-matching test page (/face-test.html)
      try {
        if (req.method === 'POST') { const d = await readSetupBody(req);
          if (d.op === 'start') { identity.testStart({ noLearn: d.noLearn !== false, label: d.label }); logWho('face_test_start', { ...whoLabel(who), noLearn: d.noLearn !== false }); }
          else if (d.op === 'stop') { const r = identity.testStop(); logWho('face_test_stop', { ...whoLabel(who), file: r?.file }); }
          else if (d.op === 'name') identity.name(d.trackId, d.pid);
          else if (d.op === 'clearLearned') { if (!identity.person(d.pid)) throw Error('Choose a registered person.'); logWho('face_learned_set_aside', { ...whoLabel(who), pid: d.pid, views: identity.clearLearned(d.pid) }); }
          else throw Error('Unknown action.'); }
        const v = roomObserver.tracking.view();
        return json(res, { test: identity.testView(), faces: identity.status(), tracking: { running: !!v.running, camera: v.cameraId || null,
          tracks: (v.tracks || []).filter((t) => t.visible).map((t) => ({ id: t.id, name: t.binding?.person?.name || t.binding?.label || null, by: t.binding?.person?.by || null })) } });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if(p==='/api/room') {
      try {
        if(req.method==='POST'){
          const d=await readSetupBody(req);
          if(!ROOM_QUIET.has(d.action)&&d.op!=='probe')logWho('desk_request',{...whoLabel({...who,remote:who.remote}),path:p,action:d.action,...(d.name?{name:String(d.name).slice(0,100)}:{}),...(d.cameraId?{camera:d.cameraId}:{}),...(typeof d.op==='string'?{op:d.op}:{})});
          if(d.action==='furnitureSize'){
            roomObserver.setFurnitureSize(d);
            delete world.mem.confirmed[d.name]; world.save();
          }
          else if(d.action==='observe')await roomObserver.observe(d.cameraId,d.question);
          else if(d.action==='start')roomObserver.start(d.cameraId,d.interval);
          else if(d.action==='stop')roomObserver.stop();
          else if(d.action==='save'){
            roomObserver.save(d);
            for (const session of sessions.values()) if (session.live) session.live.setInstructions(liveInstructions());
          }
          else if(d.action==='reviewFurnitureEstimate'){roomObserver.reviewFurnitureEstimate(d);}
          else if(d.action==='reviewFloorContacts'){roomObserver.reviewFloorContacts(d);}
          else if(d.action==='fitTabletop'){
            const error=roomObserver.fitTabletop(d,'desk');
            return json(res,{errorM:error});
          }
          else if(d.action==='bind')roomObserver.bind(d);
          else if(d.action==='track')return json(res,roomObserver.track(d));
          else if(d.action==='bindTrack')return json(res,roomObserver.bindTrack(d));
          else if(d.action==='identifyTrack'){identity.name(d.trackId,d.pid);return json(res,roomObserver.tracking.view());}
          else if(d.action==='bindObject')return json(res,roomObserver.bindObject(d));
          else if(d.action==='acceptObjectMove'){
            if(d.source==='finder'){
              if(!roomObserver.tracking.view().running)throw Error('Start tracking to review furniture.');
              finder.accept(d.objectId,d.at);
              return json(res,roomObserver.tracking.view());
            }
            return json(res,roomObserver.acceptObjectMove(d));
          }
          else if(d.action==='trackingView'){   // plus: which cameras the desk has following someone, and who can be followed (people in this session with a photo)
            const followPeople=people.filter((x)=>x.registered&&registry.get(x.pid)?.photo).map((x)=>({pid:x.pid,name:x.name}));
            return json(res,{...roomObserver.tracking.view(),deskFollow:cameraLending.deskStatus(),followPeople});
          }
          else if(d.action==='objectFinder'){finder.enabled=!!d.on;if(!finder.enabled)finder.stop();return json(res,roomObserver.tracking.view());}
          else if(d.action==='roomCheck'){   // the desk's "Check now"
            if(!finder.ready)throw Error('The object finder is not set up on this computer.');
            if(!roomObserver.tracking.view().running)throw Error('Start tracking first: the check uses the tracking camera.');
            finder.enabled=true;finder.request('asked from the desk',{force:true});
            return json(res,{ok:true});
          }
          else if(d.action==='undoMove'){const e=world.undo(String(d.id||''));logEvent('room_memory',{undo:e.id,name:e.name});return json(res,{ok:true});}
          else if(d.action==='camera'){   // pan/tilt positions: {op:'nudge'|'save'|'goto'|'remove'|'follow'|'probe', cameraId, …}
            const id=String(d.cameraId||'');
            if(d.op==='nudge')await cameraViews.nudge(id,Number(d.dx),Number(d.dy));
            else if(d.op==='save')await cameraViews.save(id,d.name);
            else if(d.op==='goto')await cameraViews.goto(id,String(d.viewId||''));
            else if(d.op==='remove')await cameraViews.remove(id,String(d.viewId||''));
            else if(d.op==='follow')cameraViews.setFollow(id,{on:d.on,wanted:d.wanted});
            else if(d.op==='faceFollow'){   // follow one person (pid, recognised from their registration photo) or the clearest face; on:false stops
              if(d.on===false)cameraLending.deskStop(id);
              else{
                let ref=null,label='whoever is most visible';
                if(d.pid){const r=registry.get(String(d.pid));if(!r?.photo)throw Error('That person has no registration photo to recognise them by.');
                  ref=await faceVector(fs.readFileSync(path.join(__dirname,r.photo)));if(!ref)throw Error(`No face found in ${r.name}'s registration photo.`);label=r.name;}
                cameraLending.deskFollow(id,{ref,label});
              }
            }
            else if(d.op==='autoSweep')cameraViews.setAutoSweep(id,d.on);
            else if(d.op==='lookAround'){
              if(onVisit())throw Error('Look all around between phone visits so the camera and voice stay available.');
              if(cameraViews.survey(id).running || cameraViews.moving(id))throw Error('The camera is busy.');
              finder.stop();
              const run=cameraViews.lookAround(id,async(view,frame)=>{
                if(onVisit())throw Error('Waiting for the performance.');
                const result=await analyseFrame({frame,context:{room:roomObserver.config.name},
                  question:'Inventory this camera direction. Identify visible workbench, small dark stool, white tall stool, blue office chair, armchair, desk and television when present. Describe their relations to fixed walls and features. No exact floor coordinates or angle estimates. Furniture can have moved. Report occlusion and uncertainty. This is an uncalibrated inspection image.'});
                logEvent('room_inventory',{cameraId:id,view:view.name,summary:result.summary});
                return {summary:result.summary,seen:result.objects.map(o=>o.name),located:[],uncertainties:result.uncertainties};
              },()=>!onVisit());
              run.catch(error=>{cameraViews.survey(id).error=error.message;});
            }
            else if(d.op==='sweep'){
              if(cameraViews.sweepViews(id).length<2)throw Error('Save and calibrate a second camera view first.');
              if(cameraViews.follow.on && cameraViews.follow.cameraId===id)throw Error('Pause physical follow to run a sweep.');
              if(cameraViews.moving(id) || cameraViews.survey(id).running)throw Error('The camera is busy.');
              const run=startCameraSweep(id);
              run.catch(error=>{cameraViews.survey(id).error=error.message;});
            }
            else if(d.op==='probe')await cameraViews.probe(id);
            else throw Error('Choose a camera action.');
          }
          else if(d.action==='serverTracking'){if(d.on)pose.start(String(d.cameraId||''));else pose.stop();return json(res,roomObserver.tracking.view());}
          else if(d.action==='stopTracking'){if(d.tracker==='server')pose.stop();return json(res,roomObserver.stopTracking(d.tracker));}
          else throw Error('Choose a Room action.');
        }
        return json(res,roomObserver.view());
      }catch(e){return json(res,{error:e.message},400);}
    }
    if(p==='/api/program-draft' && req.method==='POST') {
      if(generatingProgram)return json(res,{error:'Mother is already writing a draft. Wait for it to finish or cancel it first.'},409);
      generatingProgram=true;const controller=new AbortController();
      const disconnected=()=>{if(!res.writableEnded)controller.abort();};res.on('close',disconnected);
      try {
        const input=await readSetupBody(req);
        const generated=await generateProgram(input,{signal:controller.signal,brief:readBrief()});
        if(!res.destroyed)return json(res,generated);
      }catch(e){
        if(!res.destroyed)return json(res,{error:e.name==='TimeoutError'?'Draft generation took too long. Your description is preserved; try again.':e.message},400);
      }finally{generatingProgram=false;res.removeListener('close',disconnected);}
      return;
    }
    if (p === '/api/programs') {
      try { return json(res, req.method === 'POST' ? { program:programStore.save(await readSetupBody(req)) } : { programs:programStore.list() }); }
      catch(e) { return json(res,{error:e.message},400); }
    }
    if (p === '/api/ask' && req.method === 'POST') {   // ask Mother a question with exactly the senses it has live (for testing)
      try {
        const d = await readSetupBody(req), q = String(d.question || '').slice(0, 500), id = Number(d.phone) || 1;
        const s = { id, name: 'Ed', startedAt: Date.now(), play: true, quiet: true, history: [{ role: 'user', content: `Participant: "${q}"` }] };
        const senses = await freeSenses(s);
        const answer = await ai.think([{ role: 'system', content: systemPrompt(s) + senses }, ...s.history]);
        return json(res, { question: q, answer, context: senses.replace(PLAY_RULES, '').trim() });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/look-image') {   // a saved close-up from this session
      const f = String(u.searchParams.get('file') || '');
      if (!/^looks\/[\d_]+\.jpg$/.test(f) || !fs.existsSync(path.join(SESSION_DIR, f))) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }); return fs.createReadStream(path.join(SESSION_DIR, f)).pipe(res);
    }
    if (p === '/api/desk-room') {   // what the live desk shows about the room: people, what Mother perceives, the last look
      const v = roomObserver.tracking.view(), now = Date.now();
      return json(res, { tracking: v.running, cameraId: v.cameraId, floorPlan: roomObserver.config.floorPlan, pose: v.pose, camera: cameraViews.statusAll()[v.cameraId] || null,
        people: (v.tracks || []).filter((x) => now - x.lastSeenAt < 8000 && (realPerson(x) || x.binding)).map((x) => ({ id: x.id, visible: x.visible, floor: x.floor, radiusM: x.radiusM, confidence: x.confidence, activity: x.activity, area: x.area, box: x.box, phone: x.binding?.phone ?? null, name: x.binding?.person?.name || x.binding?.label || null })),
        phones: [...sessions.values()].filter((t) => t.ws && !t.waiting).map((t) => ({ id: t.id, play: !!t.play, live: !!t.live, perception: (t.live ? liveTrackingNote(t.id) : perceptionFor(t.id)) + roomNow(t.id), look: lastLook.get(t.id) || null })),
        world: { ...world.view(now), furniture: (roomObserver.config.floorPlan?.footprints || []).map(f => {
          const sighting = v.finder?.objects?.find(o => o.name === f.name);
          return { name:f.name, confirmedAt:world.mem.confirmed[f.name] || null, blocked:!!sighting?.blocked, seen:!!sighting?.visible, placed:!!sighting?.floor, observedEstimate:sighting?.observedEstimate || null };
        }), finder: (({ mode, ready, error, check, nextCheckAt }) => ({ mode, ready, error, check, nextCheckAt, placementWarning: placementCalibration() }))(finder.status(now)) } });
    }
    if (p === '/api/diagnostics') {   // one place to see what is going on: phones, connection history, program, perception
      const v = roomObserver.tracking.view(), now = Date.now();
      let tail = []; try { tail = fs.readFileSync(path.join(SESSION_DIR, 'events.jsonl'), 'utf8').trim().split('\n').slice(-40).map((l) => JSON.parse(l)); } catch {}
      return json(res, {
        now: new Date(now).toISOString(), standby: STANDBY, session: stamp,
        phones: [...sessions.values()].map((t) => ({ id: t.id, connected: !!t.ws && t.ws.readyState === 1, waiting: t.waiting, audioReady: t.audioReady, headset: t.headset, headsetName: t.headsetName, hidden: t.hidden, telemetry: phoneTelemetry.get(t.id) || null, telemetryAgeS: phoneTelemetry.get(t.id) ? Math.round((now - phoneTelemetry.get(t.id).at) / 1000) : null, perceptionNow: perceptionFor(t.id), lastPerception: lastPerception.get(t.id) || null })),
        connections: connLog.slice(-30), program: programRunner.view(), launch: launcher.status(),
        tracking: { running: v.running, pose: v.pose, people: (v.tracks || []).map((x) => ({ id: x.id, visible: x.visible, area: x.area, floor: x.floor, confidence: x.confidence, radiusM: x.radiusM, how: x.how, phone: x.binding?.phone ?? null, name: x.binding?.person?.name || null, lastSeenS: Math.round((now - x.lastSeenAt) / 1000) })) },
        recentEvents: tail,
      });
    }
    if (p === '/api/run-plan') {
      try { return json(res, launcher.plan(u.searchParams.get('id'))); } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/run' && req.method === 'POST') {
      try {
        const d = await readSetupBody(req);
        if (d.action === 'cancel') { launcher.cancel(); return json(res, { ok: true }); }
        if (d.action === 'play') return json(res, launcher.play({ phone: d.phone, replace: !!d.replace }));
        if (d.action === 'endPlay') { endLive([...sessions.keys()], 'play ended'); for (const t of sessions.values()) t.play = false; return json(res, { ok: true }); }
        return json(res, launcher.run({ id: String(d.id || ''), assignments: d.assignments, replace: !!d.replace }));
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/program-selection' && req.method === 'POST') {
      try {
        const d=await readSetupBody(req);
        if (d.instance !== T0) return json(res,{error:'The session changed. Reload before choosing a program.'},409);
        if (['running','paused'].includes(programRunner.view().status)) throw Error('Stop the running program before choosing another.');
        let selected=null;
        if(d.id) {
          const snapshot=programStore.get(d.id); if(!snapshot)throw Error('That program no longer exists.');
          if(d.revision!==snapshot.revision)throw Error('The program changed. Reload the current version before choosing it.');
          const assignments={}, used=new Set();
          for(const role of snapshot.roles) {
            const phone=Number(d.assignments?.[role.id]);
            if(!Number.isInteger(phone) || phone<1 || phone>MAX_PHONES || used.has(phone))throw Error('Assign a different valid phone to every role. Add phone slots on Phones if needed.');
            assignments[role.id]=phone;used.add(phone);
          }
          selected={snapshot,assignments,timing:d.timing==='independent'?'independent':'shared'};
        }
        session.program=selected;saveSession();programRunner.configure(selected);
        return json(res,{ok:true,program:selected});
      }catch(e){return json(res,{error:e.message},400);}
    }
    if (p === '/api/program-run') {
      try {
        if(req.method==='POST') {
          const d=await readSetupBody(req);
          if(d.instance!==T0)return json(res,{error:'The session changed. Reload the desk.'},409);
          if(STANDBY)throw Error('Start recording and start the assigned participant visits before running the program.');
          if(d.action==='start'){endLive(Object.values(session.program?.assignments||{}),'a program took over this phone');programRunner.start();}
          else if(d.action==='pause')programRunner.pause();
          else if(d.action==='resume')programRunner.resume(d.phone==null?undefined:Number(d.phone));
          else if(d.action==='next')programRunner.next(Number(d.phone));
          else if(d.action==='stop')programRunner.stop();
          else throw Error('Choose a program control.');
        }
        return json(res,{instance:T0,standby:STANDBY,selection:session.program || null,run:programRunner.view(),launch:launcher.status()});
      }catch(e){return json(res,{error:e.message},400);}
    }
    if (p === '/api/setup') return json(res, { instance: T0, name: stamp, standby: STANDBY, title: session.title, notes: session.notes || '', documents: session.documents || [], brief: readBrief(), program: session.program || null, maxPhones: MAX_PHONES });
    // The four Mothers: their briefs and voices, which one performs the next session, and the one performing now.
    const mothersView = () => ({ instance: T0, standby: STANDBY, shared: readBrief(), next: mothers.next, current: STANDBY ? null : session.mother,
      mothers: mothers.list.map((m) => ({ ...m, changed: m.brief !== mothers.defaults(m.id)?.brief })), voices: ai.VOICES.map((v) => v.name) });
    if (p === '/api/stream' && req.method === 'GET') return json(res, { ...stream.view(), cameras: streamCams().map((c) => ({ id: c.id, name: c.name })), uploaded: (() => { const dir = screening.cfg.session && sessionDirOf(screening.cfg.session); const i = screening.info(); const cam = i && (screening.cfg.camera && i.cameras.includes(screening.cfg.camera) ? screening.cfg.camera : i.cameras[0]); return !!(dir && cam && stream.uploaded(dir, cam)); })() });
    if (p === '/api/stream' && req.method === 'POST') {   // live camera out on/off; upload the screened recording's video
      let body = ''; for await (const c of req) body += c;
      try {
        const d = JSON.parse(body || '{}');
        if (d.live === true) { const c = streamCams().find((x) => x.id === d.camera) || streamCams()[0]; if (!c) throw Error('No network camera to send out.'); await stream.startLive(c.id, c.url); }
        if (d.live === false) stream.stopLive();
        if (d.upload) {
          const i = screening.info(); if (!i) throw Error('Choose a recording to screen first.');
          const cam = screening.cfg.camera && i.cameras.includes(screening.cfg.camera) ? screening.cfg.camera : i.cameras[0];
          stream.upload(i.name, i.dir, cam, i.video).then(() => listenRelay.sendStatus()).catch(() => {});
        }
        logWho('stream_changed', { ...(typeof d.live === 'boolean' ? { live: d.live, camera: d.camera || null } : {}), ...(d.upload ? { upload: true } : {}) });
        return json(res, stream.view());
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/screening' && req.method === 'GET') {
      const list = fs.existsSync(REC_ROOT) ? fs.readdirSync(REC_ROOT).filter((d) => !d.startsWith('_') && d !== stamp && fs.existsSync(path.join(REC_ROOT, d, 'session.json'))).sort().reverse() : [];
      return json(res, { ...screening.view(), recordings: list.map((d) => { const i = screening.info(d); return i && { name: d, title: i.title, duration: i.duration, people: i.people.length }; }).filter(Boolean), screenLink: `/screening?k=${MONITOR_KEY}` });
    }
    if (p === '/api/screening' && req.method === 'POST') {   // choose the recording, the camera; on/off; make the phones' sound files
      let body = ''; for await (const c of req) body += c;
      try {
        const d = JSON.parse(body || '{}');
        screening.set({ session: d.session, camera: d.camera, on: d.on });
        if (d.prepare) screening.prepare(screening.cfg.session).catch((e) => { screening.making = { ...(screening.making || {}), error: e.message }; });
        logWho('screening_changed', { ...(d.session !== undefined ? { session: d.session } : {}), ...(typeof d.on === 'boolean' ? { on: d.on } : {}), ...(d.prepare ? { prepare: true } : {}) });
        listenRelay.update(); listenRelay.sendStatus();
        return json(res, screening.view());
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/listen' && req.method === 'GET') return json(res, { ...listen.view(), relay: listenRelay.on(), qr: await QRCode.toString(listen.link, { type: 'svg', margin: 2 }) });
    if (p === '/api/listen' && req.method === 'POST') {   // public listening: on/off, delay, mute one performer
      try {
        const d = await readSetupBody(req);
        listen.set({ enabled: d.enabled, delay: d.delay, mute: d.mute });
        logWho('listen_changed', { ...(typeof d.enabled === 'boolean' ? { enabled: d.enabled } : {}), ...(d.delay !== undefined ? { delay: d.delay } : {}), ...(d.mute ? { mute: d.mute } : {}) });
        listenRelay.update(); listenRelay.sendStatus();
        return json(res, { ...listen.view(), relay: listenRelay.on() });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/mothers' && req.method === 'GET') return json(res, mothersView());
    if (p === '/api/mothers' && req.method === 'POST') {
      try {
        const d = await readSetupBody(req);
        if (d.op === 'choose') {   // the Mother for the next session; the one recording now does not change
          if (!STANDBY) throw new Error('A session is running with ' + (mothers.get(session.mother)?.name || 'its Mother') + '. Choose the next one after ending it.');
          mothers.choose(d.id); logEvent('mother_chosen', { mother: d.id }); toControls({ type: 'mothers' });
        } else if (d.op === 'save') { mothers.save(d.id, d); logEvent('mother_saved', { mother: d.id }); toControls({ type: 'mothers' }); }
        else if (d.op === 'reset') { const def = mothers.defaults(d.id); if (!def) throw new Error('There is no such Mother.'); mothers.save(d.id, { brief: def.brief }); toControls({ type: 'mothers' }); }
        else throw new Error('Unknown request.');
        return json(res, mothersView());
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (['/api/session-meta', '/api/brief'].includes(p) && req.method === 'POST') {
      try {
        const d = await readSetupBody(req);
        if (d.instance !== T0) return json(res, { error: 'The session changed. Reload this page before saving.' }, 409);
        if (p === '/api/brief') { if (typeof d.text !== 'string') throw new Error('Enter a brief.'); saveBriefText(d.text); }
        else updateSessionMeta(d);
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/phones') {
      if (req.method === 'POST') {
        try {
          const d = await readSetupBody(req);
          if (d.action !== 'add') throw new Error('Choose Add phone.');
          if (MAX_PHONES >= 65535) throw new Error('All available phone slots have been added.');
          settings.phoneCount = MAX_PHONES + 1; saveSettings(); MAX_PHONES = settings.phoneCount;
          toControls({ type: 'phonesChanged', maxPhones: MAX_PHONES });
        } catch (e) { return json(res, { error: e.message }, 400); }
      }
      const devices = Array.from({ length: MAX_PHONES }, (_, i) => {
        const id = i + 1, s = sessions.get(id);
        return { device: id, url: phoneUrl(id), connected: !!s?.ws, audioReady: !!s?.ws && !!s.audioReady, waiting: s?.waiting ?? true, name: s?.name || '', hidden: !!s?.hidden, headset: s?.headset, headsetName: s?.headsetName || '' };
      });
      return json(res, { maxPhones: MAX_PHONES, devices });
    }
    if (p === '/api/phone-qr') {
      const id = Number(u.searchParams.get('device'));
      if (!Number.isInteger(id) || id < 1 || id > MAX_PHONES) return json(res, { error: 'No such phone slot.' }, 404);
      const url = phoneUrl(id);
      return json(res, { url, qr: url ? await QRCode.toString(url, { type: 'svg', margin: 2 }) : null });
    }
    if (p === '/api/info') {
      const devices = [];
      for (let i = 1; i <= MAX_PHONES; i++) devices.push({ device: i, url: phoneUrl(i) });
      const ip = lanAddress(), base = ip && `http://${ip}:${PORT}/monitor?k=${MONITOR_KEY}`;
      const screens = { local: `/monitor?k=${MONITOR_KEY}`, lan: base, items: [] };
      if (base) for (const c of [{ id: '', name: 'All cameras' }, ...cameras.map((c) => ({ id: c.id, name: c.name }))]) {
        const url = base + (c.id ? '&cam=' + c.id : '');
        screens.items.push({ id: c.id, name: c.name, url, qr: await QRCode.toString(url, { type: 'svg', margin: 1 }) });
      }
      return json(res, { maxPhones: MAX_PHONES, standby: STANDBY, instance: T0, title: session.title || '', phoneUrl: phoneUrl(), devices, session: SESSION_DIR, name: stamp, mock: ai.MOCK, cameras: cameras.map((c) => c.status()), roomMics: roomMics ? roomMics.status() : null, screens });
    }
    if (p === '/api/registry') return json(res, { list: [...registry.list].reverse().map(regView), consent: registry.consent() });
    // Portraits: the studio adds a better photo after registration (raw image body, ?pid=); the film uses it.
    if (p === '/api/portrait' && req.method === 'POST') {
      const pid = u.searchParams.get('pid'), chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 40e6) return json(res, { error: 'Portraits can be up to 40 MB.' }, 413); chunks.push(c); }
      try {
        const x = registry.setPortrait(pid, Buffer.concat(chunks), whoLabel(who).who);
        try { identity.reenroll(pid); } catch {}
        logWho('portrait_added', { ...whoLabel(who), pid, name: x.name });
        return json(res, { ok: true, person: regView(x) });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    // The registration photo: replace it (raw image body, ?pid=) or remove it (?pid=&remove=1). The first photo they
    // took stays in their folder as photo-first.jpg; face recognition is redone from the new one.
    if (p === '/api/registration-photo' && req.method === 'POST') {
      const pid = u.searchParams.get('pid'), chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 40e6) return json(res, { error: 'Photos can be up to 40 MB.' }, 413); chunks.push(c); }
      try {
        const remove = u.searchParams.get('remove') === '1';
        const x = remove ? registry.removePhoto(pid, whoLabel(who).who) : registry.setPhoto(pid, Buffer.concat(chunks), whoLabel(who).who);
        try { identity.reenroll(pid); } catch {}
        logWho(remove ? 'registration_photo_removed' : 'registration_photo_replaced', { ...whoLabel(who), pid, name: x.name });
        return json(res, { ok: true, person: regView(x) });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    // Add a registered person to the live desk's people: the next session in standby, this session while recording.
    if (p === '/api/arrival-add' && req.method === 'POST') {
      try {
        const d = await readBody(req, 10e3);
        const x = linkPerson(SESSION_DIR, String(d.pid || ''), -1, STANDBY ? 'added to the next session' : 'added in the control room');
        if (d.phone) upsertPerson({ pid: x.pid, next: Number(d.phone) });
        logWho('arrival_added', { ...whoLabel(who), pid: d.pid, name: x.name, from: 'registrations page' });
        return json(res, { ok: true, standby: STANDBY, name: x.name });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/portrait-edit' && req.method === 'POST') {   // {pid, crop:{x,y,size}} to nudge the crop, or {pid, remove:true}
      try {
        const d = await readBody(req, 10e3);
        const x = d.remove ? registry.removePortrait(d.pid) : registry.setPortrait(d.pid, null, whoLabel(who).who, d.crop);
        if (!x) throw Error('No such person.');
        try { identity.reenroll(d.pid); } catch {}
        logWho(d.remove ? 'portrait_removed' : 'portrait_cropped', { ...whoLabel(who), pid: d.pid, name: x.name });
        return json(res, { ok: true, person: regView(x) });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    // ---------- performance films: drafts, preview video, timecoded comments (docs/performance-film.md) ----------
    if (p === '/api/films' && req.method === 'GET') {   // every session with a film, newest first
      const list = fs.readdirSync(REC_ROOT).filter((s) => fs.existsSync(path.join(REC_ROOT, s, 'edits', 'performance-film'))).sort().reverse()
        .map((s) => ({ session: s, title: readJsonFile(path.join(REC_ROOT, s, 'session.json'))?.title || '', versions: filmVersions(s).length, open: filmComments(s).filter((c) => c.status === 'open').length }));
      const ready = fs.readdirSync(REC_ROOT).filter((s) => /^\d{4}-/.test(s) && fs.existsSync(path.join(REC_ROOT, s, 'catalogue', 'manifest.json')) && !list.some((x) => x.session === s)).sort().reverse();
      return json(res, { list, ready });
    }
    if (p === '/api/film' && req.method === 'GET') {
      const s = path.basename(u.searchParams.get('session') || ''); if (!sessionDirOf(s)) return json(res, { error: 'No such session.' }, 404);
      return json(res, { session: s, versions: filmVersions(s), comments: filmComments(s), building: filmJobs.get(s) || null });
    }
    if (p === '/api/film-build' && req.method === 'POST') {   // make the next draft (Claude normally does this from the comments)
      try {
        const d = await readBody(req, 10e3), s = path.basename(String(d.session || '')), dir = sessionDirOf(s);
        if (!dir) throw Error('No such session.'); if (filmJobs.has(s)) throw Error('A draft is already being made.');
        filmJobs.set(s, { started: Date.now() });
        const out = require('./film').build(dir);
        const py = fs.existsSync(path.join(__dirname, '.faces-venv', 'bin', 'python')) ? path.join(__dirname, '.faces-venv', 'bin', 'python') : 'python3';
        const job = spawn(py, [path.join(__dirname, 'film_render.py'), dir, out], { stdio: 'ignore' });
        job.on('close', () => { filmJobs.delete(s); toControls({ type: 'film', session: s }); });
        logWho('film_draft', { ...whoLabel(who), session: s, version: path.basename(out) });
        return json(res, { ok: true, version: path.basename(out) });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/film-comment' && req.method === 'POST') {   // {session, v, at, text} | {session, id, status, reply}
      try {
        const d = await readBody(req, 20e3), s = path.basename(String(d.session || '')); if (!sessionDirOf(s)) throw Error('No such session.');
        const list = filmComments(s);
        if (d.id) {
          const c = list.find((x) => x.id === d.id); if (!c) throw Error('No such comment.');
          if (['open', 'resolved'].includes(d.status)) c.status = d.status;
          if (typeof d.reply === 'string' && d.reply.trim()) (c.replies ||= []).push({ by: whoLabel(who).who, at: new Date().toISOString(), text: d.reply.trim().slice(0, 4000) });
        } else {
          const text = String(d.text || '').trim().slice(0, 4000); if (!text) throw Error('Write a comment first.');
          const v = String(d.v || ''), at = d.at == null ? null : Number(d.at);
          const where = at == null ? null : (filmVersions(s).find((x) => x.v === v)?.timeline || []).find((t) => at >= t.from && at < t.to) || null;
          list.push({ id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), v, at, part: where?.part || null, clip: where?.clip ?? null,
            session_time: where?.session_in != null ? Math.round((where.session_in + at - where.from) * 100) / 100 : null,
            by: whoLabel(who).who, created: new Date().toISOString(), status: 'open', text });
        }
        fs.writeFileSync(path.join(REC_ROOT, s, 'edits', 'performance-film', 'comments.json'), JSON.stringify(list, null, 2));
        return json(res, { ok: true, comments: list });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/registry-update' && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      const d = JSON.parse(body || '{}'), x = registry.update(d.pid, d);
      return x ? json(res, { ok: true, person: regView(x) }) : json(res, { error: 'no such registration' }, 404);
    }
    if (p === '/api/voices') return json(res, { voices: ai.VOICES.map((v) => ({ name: v.name, emotions: ai.emotionsOf(v.name) })), byPhone: settings.voices, styles: settings.styles, default: ai.VOICES[0].name });
    if (p === '/api/preview') {   // hear a voice (with emotion, pitch, speed) in the control room before choosing it
      const q = u.searchParams, parts = [];
      try {
        await ai.speak(q.get('text') || 'Walk slowly to the far wall. Tell me what you see.', (b) => parts.push(b), null,
          ai.voiceUrl(q.get('voice'), q.get('emotion')), { pitch: q.get('pitch'), speed: q.get('speed') });
        res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'no-store' });
        return res.end(require('./ai').wavBytes(Buffer.concat(parts)));
      } catch (e) { return json(res, { error: e.message }, 502); }
    }
    if (p === '/api/sessions') {
      const list = fs.existsSync(REC_ROOT) ? fs.readdirSync(REC_ROOT).filter((d) => !d.startsWith('_') && fs.existsSync(path.join(REC_ROOT, d, 'session.json'))).sort().reverse() : [];
      return json(res, list.map((d) => {
        let s = {}; try { s = JSON.parse(fs.readFileSync(path.join(REC_ROOT, d, 'session.json'), 'utf8')); } catch {}
        return { name: d, title: s.title || '', start: s.start_iso, participants: (s.participants || []).map((x) => x.name || `Phone ${x.phone}`), duration: s.exports?.duration || null, cameras: (s.cameras || []).length, live: d === stamp, caregiver: s.caregiver?.name || '', actions: (s.actions || []).map((a) => a.snapshot?.title).filter(Boolean) };
      }));
    }
    if (p === '/api/status') return json(res, { phonesConnected: [...sessions.values()].filter((t) => t.ws && t.ws.readyState === 1).map((t) => t.id), program: session.program ? { title: session.program.snapshot.title, status: programRunner.view().status } : null, launch: launcher.status(), standby: STANDBY, mother: motherNow(), name: stamp, title: session.title || '', caregiver: session.caregiver?.name || null, action: runningAction()?.snapshot.title || null, since: session.start_iso, monitorKey: MONITOR_KEY, observer:{enabled:roomObserver.enabled,busy:roomObserver.busy,cameraId:roomObserver.cameraId} });
    if (p === '/api/trash') return json(res, { items: readTrash().reverse().map((t) => ({ id: t.id, kind: t.kind, label: t.label, size: t.size, at: t.at, count: t.moves.length })) });
    if (req.method === 'POST' && ['/api/trash-restore', '/api/trash-purge', '/api/delete-session', '/api/delete-registration'].includes(p)) {
      let body = ''; for await (const c of req) body += c;
      const d = JSON.parse(body || '{}');
      try {
        if (p === '/api/trash-restore') restoreTrash(d.id);
        if (p === '/api/trash-purge') purgeTrash(d.id || null);
        if (p === '/api/delete-session') deleteSession(String(d.session || ''));
        if (p === '/api/delete-registration') deleteRegistration(d.pid);
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    const dir = sessionDirOf(u.searchParams.get('s'));
    if (!dir) return json(res, { error: 'no such session' }, 404);
    if (p === '/api/session') {
      let s = {}; try { s = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')); } catch {}
      let transcript = ''; try { transcript = fs.readFileSync(path.join(dir, 'transcript.txt'), 'utf8'); } catch {}
      const files = [];
      const counts = {};   // stills, sheets and proxies are counted rather than listed
      (function walk(d) { for (const f of fs.readdirSync(d)) { if (f.startsWith('.')) continue; const full = path.join(d, f), r = path.relative(dir, full); const bulk = r.match(/^catalogue\/(thumbs|sheets|proxies)\//); if (fs.statSync(full).isDirectory()) walk(full); else if (bulk) counts[bulk[1]] = (counts[bulk[1]] || 0) + 1; else files.push({ path: r, size: fs.statSync(full).size }); } })(dir);
      let catalogue = null; try { catalogue = JSON.parse(fs.readFileSync(path.join(dir, 'catalogue', 'status.json'), 'utf8')); } catch {}
      if (catalogue) catalogue.counts = counts;
      return json(res, { session: s, transcript, files, catalogue, people: path.basename(dir) === stamp ? people : readPeople(dir) });
    }
    if (p === '/api/open') { if (process.platform === 'darwin') spawn('open', [dir]); return json(res, { ok: true }); }
    if (p === '/api/delete-files' && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      try { return json(res, { ok: true, deleted: deleteFiles(dir, JSON.parse(body || '{}').paths || []) }); } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/tree') {   // every file in the session folder, for the files page
      const out = [];
      (function walk(d) {
        for (const f of fs.readdirSync(d).sort()) {
          if (f.startsWith('.')) continue;
          const full = path.join(d, f), st = fs.statSync(full);
          if (st.isDirectory()) walk(full); else out.push({ path: path.relative(dir, full), size: st.size, mtime: st.mtimeMs });
        }
      })(dir);
      let s = {}; try { s = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')); } catch {}
      return json(res, { name: path.basename(dir), title: s.title || '', start: s.start_iso, end: s.end_iso || null, live: path.basename(dir) === stamp, folder: dir, files: out, people: path.basename(dir) === stamp ? people : readPeople(dir) });
    }
    if (p === '/api/reveal') {   // Show in Finder
      const f = path.join(dir, path.normalize(String(u.searchParams.get('f') || '')).replace(/^(\.\.[\/\\])+/, ''));
      if (!f.startsWith(dir + path.sep) || !fs.existsSync(f)) return json(res, { error: 'no such file' }, 404);
      if (process.platform === 'darwin') spawn('open', ['-R', f]);
      return json(res, { ok: true });
    }
    if (p === '/api/export') {
      if (path.basename(dir) === stamp) return json(res, { error: 'This session is still recording — it exports when you stop the server.' }, 409);
      return json(res, exportSession(dir));
    }
    if (p === '/api/upload' && req.method === 'POST') {   // documents: for the session, or for one person (release forms…)
      const live = path.basename(dir) === stamp;
      const list = live ? people : readPeople(dir);
      const pid = u.searchParams.get('pid'), who = pid && list.find((x) => x.pid === pid);
      if (pid && !who) return json(res, { error: 'no such person' }, 404);
      const sub = who ? path.join('documents', `${safeName(who.name || 'person').replace(/ /g, '_')}_${who.pid}`) : 'documents';
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
      const orig = safeName(u.searchParams.get('name'));
      let name = orig, n = 1;
      while (fs.existsSync(path.join(dir, sub, name))) name = orig.replace(/(\.[^.]*)?$/, (e) => `-${++n}${e || ''}`);
      const file = path.join(dir, sub, name);
      let size = 0, tooBig = false;
      await new Promise((ok) => {
        const out = fs.createWriteStream(file);
        req.on('data', (c) => { size += c.length; if (size > 300e6 && !tooBig) { tooBig = true; req.unpipe(out); out.destroy(); } });
        req.pipe(out); out.on('finish', ok); out.on('close', ok); req.on('error', ok);
      });
      if (tooBig) { try { fs.unlinkSync(file); } catch {} return json(res, { error: 'Files can be up to 300 MB.' }, 413); }
      const rec = { file: path.relative(dir, file), name, size, added: new Date().toISOString() };
      if (who) { who.files.push(rec); if (live) savePeople(); else writePeople(dir, list); }
      else {
        const f = path.join(dir, 'session.json'), sj = live ? session : JSON.parse(fs.readFileSync(f, 'utf8'));
        (sj.documents = sj.documents || []).push(rec);
        if (live) { saveSession(); toControls({ type: 'session', title: session.title, notes: session.notes || '', documents: session.documents }); }
        else fs.writeFileSync(f, JSON.stringify(sj, null, 2));
      }
      return json(res, { ok: true, file: rec });
    }
    if (p === '/api/link' && req.method === 'POST') {   // connect a registration to this session (and to one phone visit)
      let body = ''; for await (const c of req) body += c;
      const d = JSON.parse(body || '{}');
      try { return json(res, { ok: true, person: linkPerson(dir, d.pid, d.visit ?? -1) }); } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/unlink' && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      try { unlinkPerson(dir, JSON.parse(body || '{}').pid); return json(res, { ok: true }); } catch (e) { return json(res, { error: e.message }, 400); }
    }
    if (p === '/api/person' && req.method === 'POST') {   // edit someone's details (works on old sessions too)
      let body = ''; for await (const c of req) body += c;
      const d = JSON.parse(body || '{}');
      if (path.basename(dir) === stamp) return json(res, { ok: true, person: upsertPerson(d) });
      const list = readPeople(dir), x = list.find((y) => y.pid === d.pid);
      if (!x) return json(res, { error: 'no such person' }, 404);
      for (const k of ['name', 'contact', 'notes']) if (typeof d[k] === 'string') x[k] = d[k].slice(0, k === 'notes' ? 4000 : 200);
      if (typeof d.release === 'boolean') x.release = d.release;
      writePeople(dir, list);
      if (typeof d.name === 'string') {
        const f = path.join(dir, 'session.json'), sj = JSON.parse(fs.readFileSync(f, 'utf8'));
        for (const v of sj.participants || []) if (v.pid === x.pid) v.name = x.name;
        fs.writeFileSync(f, JSON.stringify(sj, null, 2));
      }
      return json(res, { ok: true, person: x });
    }
    if (p === '/api/catalogue') {
      if (path.basename(dir) === stamp) return json(res, { error: 'This session is still recording — the catalogue is built when it ends.' }, 409);
      startCatalogue(dir); return json(res, { ok: true });
    }
    if (p === '/api/title' && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      const f = path.join(dir, 'session.json'); const s = JSON.parse(fs.readFileSync(f, 'utf8')); s.title = String(JSON.parse(body).title || '').slice(0, 120);
      fs.writeFileSync(f, JSON.stringify(s, null, 2)); if (path.basename(dir) === stamp) session.title = s.title;
      return json(res, { ok: true });
    }
    return json(res, { error: 'unknown' }, 404);
  }
  if (p.startsWith('/files/')) {   // play recordings in the library
    if (!ctl) { res.writeHead(403); return res.end(); }
    const [, , s, ...rest] = p.split('/');
    const dir = sessionDirOf(decodeURIComponent(s));
    const file = dir && path.join(dir, path.normalize(decodeURIComponent(rest.join('/'))).replace(/^(\.\.[\/\\])+/, ''));
    if (!file || !file.startsWith(dir + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    const size = fs.statSync(file).size, range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    if (u.searchParams.get('dl')) {
      res.writeHead(200, { 'content-type': type, 'content-length': size, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}` });
      return fs.createReadStream(file).pipe(res);
    }
    if (range) {
      const start = Number(range[1] || 0), end = range[2] ? Number(range[2]) : size - 1;
      res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' });
    return fs.createReadStream(file).pipe(res);
  }

  if (p === '/' || p === '/p') p = '/phone.html';
  if (p === '/control') p = '/control.html';
  if (p === '/stage') p = '/stage.html';
  if (p === '/score-library') p = '/score-library.html';
  if (p === '/brief') p = '/brief.html';
  if (p === '/talk') p = '/talk.html';
  if (p === '/team') p = '/team.html';
  if (p === '/debrief') p = '/debrief.html';
  if (p === '/protocols') { res.writeHead(302, { location: '/programs' + (u.search || '') }); return res.end(); }   // Protocols folded into Scores
  if (p === '/signups') p = '/signups.html';
  if (p === '/listening') p = '/listening.html';
  if (p === '/screening') { if (!mon) { res.writeHead(403); return res.end(); } p = '/screening.html'; }
  if (p === '/face-test') p = '/face-test.html';
  if (p === '/speed') p = '/speed.html';
  if (p === '/schedule') p = '/schedule.html';
  if (p === '/library') p = '/library.html';
  if (p === '/film') p = '/film.html';
  if (p === '/monitor') p = '/monitor.html';
  if (p === '/files') p = '/files.html';
  if (p === '/join') p = '/join.html';
  if (p === '/welcome') p = '/welcome.html';
  if (p === '/people') p = '/people.html';
  if (p === '/trash') p = '/trash.html';
  if (p === '/phones') p = '/phones.html';
  if (p === '/session') p = '/session.html';
  if (p === '/programs') p = '/programs.html';
  if (p === '/room') p = '/room.html';
  if (p === '/screens') p = '/screens.html';
  const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

// ---------- phones ----------
const sessions = new Map();   // phone slot -> Session
// Public listening: visitors' phones hear chosen performers, delayed, via the Cloudflare relay (listen.js, docs/listening.md).
const { Listen, RelayLink } = require('./listen');
const listen = new Listen({
  settings: settings.listen || {}, save: (c) => { settings.listen = c; saveSettings(); },
  feeds: () => STANDBY ? [] : [...sessions.values()].filter((s) => s.ws && !s.waiting).map((s) => ({ id: s.id, cut: !!s.cut })),
  link: (process.env.CLOUD_SIGNUP_URL || 'https://mother.edfornieles.com').replace(/\/$/, '') + '/signup/listen/',
});
const listenRelay = new RelayLink({ listen, url: process.env.CLOUD_SIGNUP_URL, key: process.env.SYNC_KEY, WebSocket: require('ws'), log: (t) => logEvent(t, {}) });
setInterval(() => listen.tick(), 100);
setInterval(() => { listenRelay.update(); listenRelay.sendStatus(); }, 2000);
// Screening a past performance: the gallery screen plays it, visitors' phones follow (screening.js).
const { Screening } = require('./screening');
const screening = new Screening({
  settings: settings.screening || {}, save: (c) => { settings.screening = c; saveSettings(); },
  dirOf: (n) => sessionDirOf(n), send: (t) => listenRelay.send(t), log: (t, d) => logEvent(t, d || {}),
  videoOf: (dir, cam) => stream.screenVideo(dir, cam),
});
listenRelay.also = { wanted: () => !!screening.cfg.on, message: () => screening.message() };
// Video for people outside the gallery, through Cloudflare Stream (stream.js). Off until CF_ACCOUNT_ID and CF_STREAM_TOKEN are set.
const { Stream } = require('./stream');
const stream = new Stream({ settings: settings.stream || {}, save: (c) => { settings.stream = c; saveSettings(); }, log: (t, d) => logEvent(t, d || {}) });
const streamCams = () => loadConfig(__dirname).filter((c) => /^rtsps?:\/\//.test(c.main)).map((c) => ({ id: c.id, name: c.name, url: c.main }));
setInterval(() => { listen.video = stream.liveUrl(); }, 1000);
if (stream.cfg.on && stream.ready()) { const c = streamCams().find((x) => x.id === stream.cfg.camera); if (c) stream.startLive(c.id, c.url).catch(() => {}); }
const controls = new Set();
const monitors = new Set();   // camera screens: they see pictures, names and captions, and can't do anything
// ---------- sounds: tracks and the beep, to every phone or chosen ones, once or looping ----------
// Phones fetch the track and play it themselves, mixed over Mother's voice. The beep is made on the phone.
function soundsView() { soundsPlaying.expire((id) => soundLib.get(id)?.duration); return { type: 'sounds', list: soundLib.list(), playing: soundsPlaying.view() }; }
function soundTargets(targets) {
  const live = [...sessions.values()].filter((s) => s.ws && s.ws.readyState === 1);
  return Array.isArray(targets) ? live.filter((s) => targets.map(Number).includes(s.id)) : live;
}
const soundMsg = (x, loop) => JSON.stringify({ type: 'sound', op: 'play', id: x.id, loop: !!loop, beep: !!x.builtIn, url: x.builtIn ? '' : `/sounds/${encodeURIComponent(x.id)}.mp3?k=${PHONE_KEY}` });
function playSound({ sound, targets = 'all', loop = false }, who) {
  const x = soundLib.get(String(sound || '')); if (!x) throw Error('No such sound.');
  const room = Array.isArray(targets) && targets.includes('room');
  const phones = room ? targets.filter((t) => t !== 'room') : targets;
  const to = (room && !phones.length ? [] : soundTargets(phones)).filter((x) => !x.cut);   // nothing plays to someone who said cut
  if (!to.length && !room) throw Error('No phone is connected to hear it (or they said cut).');
  if (room) { roomSpeaker.play({ id: x.id, label: x.name, beep: !!x.builtIn, file: x.builtIn ? null : soundLib.file(x.id), loop }); roomTranscript('sound', `▶ ${x.name}${loop ? ' (looping)' : ''}`); }
  for (const s of to) { s.ws.send(soundMsg(x, loop)); soundsPlaying.start(s.id, x.id, loop, who.who); }
  if (to.length) try { transcriptFile.write(`[${clock()}] #${to.map((s) => s.id).join(',')} SOUND: ▶ ${x.name}${loop ? ' (looping)' : ''}\n`); } catch {}
  logWho('sound_play', { ...who, sound: x.id, name: x.name, loop: !!loop, phones: to.map((s) => s.id), room });
  toControls(soundsView());
  return [...to.map((s) => s.id), ...(room ? ['room'] : [])];
}
function stopSound({ sound = '', targets = 'all' }, who) {
  const id = String(sound || ''), room = !Array.isArray(targets) || targets.includes('room');
  const to = soundTargets(Array.isArray(targets) ? targets.filter((t) => t !== 'room') : targets);
  if (room && roomSpeaker.now && (!id || roomSpeaker.now.id === id)) roomSpeaker.stop();
  for (const s of to) { s.ws.send(JSON.stringify({ type: 'sound', op: 'stop', id })); soundsPlaying.stop(s.id, id || undefined); }
  if (!Array.isArray(targets)) for (const x of soundsPlaying.view()) if (!id || x.id === id) soundsPlaying.stop(x.phone, x.id);   // phones that dropped out
  logWho('sound_stop', { ...who, sound: id || 'all', phones: to.map((s) => s.id) });
  toControls(soundsView());
}
// A phone that dropped out and came back picks its looping sounds up again; one-off sounds are over.
function resumeSounds(s) {
  for (const x of soundsPlaying.view().filter((y) => y.phone === s.id)) {
    const item = soundLib.get(x.id);
    if (x.loop && item && s.ws?.readyState === 1) s.ws.send(soundMsg(item, true)); else soundsPlaying.stop(s.id, x.id);
  }
  toControls(soundsView());
}
async function readBody(req, max) {
  let body = '', size = 0;
  for await (const c of req) { size += c.length; if (size > max) throw Error('Too large.'); body += c; }
  try { return JSON.parse(body || '{}'); } catch { throw Error('Send JSON.'); }
}
const FOR_MONITORS = new Set(['transcript', 'cameras', 'participants', 'state', 'session', 'marked']);
const toControls = (obj) => {
  const s = JSON.stringify(obj);
  for (const c of controls) if (c.readyState === 1) c.send(s);
  if (FOR_MONITORS.has(obj.type)) for (const c of monitors) if (c.readyState === 1) c.send(s);
};
const send = (ws, obj) => ws && ws.readyState === 1 && ws.send(JSON.stringify(obj));
const list = () => [...sessions.values()].filter((s) => s.ws).map((s) => ({ id: s.id, name: s.name, pid: s.pid || null, mode: s.mode, waiting: s.waiting, cut: s.cut ? { at: s.cut.at, said: s.cut.said } : null }));

// Every line gets timings on the session clock: start/end for things already spoken (participant, the
// director's own voice); AI-voiced lines get a number u, and play_start / play_end (or ai_cut) events
// record when the phone actually played them.
const at = (ms) => Number(((ms - T0) / 1000).toFixed(2));
let U = 0;
const voiceInfo = (id) => { const st = styleOf(id); return { voice: voiceOf(id), emotion: st.emotion || null, pitch: st.pitch ?? 0, speed: st.speed ?? 1 }; };
function transcript(s, who, text, extra = {}) {
  const label = who === 'participant' ? (s.name || `PHONE ${s.id}`).toUpperCase() : who.toUpperCase();
  transcriptFile.write(`[${clock()}] #${s.id} ${label}: ${text}\n`);
  logEvent('say', { id: s.id, who, text, ...extra });
  toControls({ type: 'transcript', id: s.id, who, text, t: clock() });
}
function state(s) {
  toControls({ type: 'state', id: s.id, audioReady: !!s.audioReady, mode: s.mode, speaking: s.speaking, thinking: s.thinking, listening: s.vad.speaking, held: s.edHold, hidden: !!s.hidden, voice: voiceOf(s.id), style: styleOf(s.id), headset: s.headset, headsetDropped: !!s.headsetDropped, headsetName: s.headsetName, mic: s.mic || 'phone', earbudMic: !!settings.earbudMic?.[s.id], waiting: s.waiting, name: s.name, cut: s.cut ? { at: s.cut.at, said: s.cut.said } : null });
}
function report(s, err) {
  console.error(`  #${s.id} ${err.message}`);
  logEvent('error', { id: s.id, message: err.message });
  toControls({ type: 'error', id: s.id, text: err.message });
}

class Session {
  constructor(id) {
    this.id = id; this.ws = null; this.name = ''; this.mode = DEFAULT_MODE; this.waiting = true; this.visitToken = null;
    this.history = []; this.speaking = false; this.thinking = false; this.again = false;
    this.edHold = false; this.lastActivity = Date.now(); this.turn = 0;
    this.pending = Buffer.alloc(0); this.ttsDone = true; this.playT0 = 0; this.playSent = 0; this.abort = null;
    this.vad = new ai.Vad({
      onStart: () => { if (this.speaking && (this.mode === 'auto' || programRunner?.manages(this.id))) stopAi(this, 'participant interrupted'); state(this); },
      onUtterance: (pcm) => {   // pcm = 300 ms pre-roll + speech + 800 ms of quiet
        if (this.waiting) return;
        const now = Date.now(), dur = pcm.length / 2 / RATE;
        heard(this, pcm, { start: at(now - (dur - 0.24) * 1000), end: at(now - 800) });
      }
    });
  }
}

// ---- Safety words (safety-words.js), agreed at sign-up ----
// cut: everything stops for this person at once, and the score they share with others stops too ("if you hear
// someone else say cut, stop with them"). Nothing speaks to them again until the desk clears it.
// break: Mother and the score go gentler with them, or move them on, for the next few minutes.
const { safetyWord } = require('./safety-words');
const BREAK_MS = 4 * 60e3;
function safetyHeard(s, text) {
  const kind = safetyWord(text); if (!kind) return false;
  if (kind === 'cut') cutPhone(s, text); else breakPhone(s, text);
  return true;
}
function cutPhone(s, said, by = 'participant') {
  if (s.cut) return;
  s.cut = { at: Date.now(), said, by };
  listen.discard(s.id);
  stopAi(s, 'participant said cut');
  if (s.live) { s.live.close(); s.live = null; logEvent('live_end', { id: s.id, why: 'cut' }); }
  const shared = scoreRunner?.runs?.get(s.id), withThem = shared?.phones?.filter((p) => p !== s.id) || [];
  try { if (shared) scoreRunner.stop(s.id, `${s.name || 'Phone ' + s.id} said cut`); } catch {}
  for (const p of withThem) { const o = sessions.get(p); if (o) stopAi(o, `phone ${s.id} said cut`); }
  try { stopSound({ targets: [s.id] }, { who: 'safety: cut' }); } catch {}
  s.mode = 'off'; s.breakUntil = 0;
  logWho('safety_cut', { who: s.name || 'Phone ' + s.id, phone: s.id, said, by, with: withThem });
  toControls({ type: 'safety', kind: 'cut', id: s.id, name: s.name || '', said, with: withThem, at: clock() });
  state(s);
  // one calm line, so they know it worked (they may already have taken the earpiece out)
  setTimeout(() => { if (s.cut && s.ws) speakAs(s, 'Stopped. Everything has stopped. Someone from the team will come to you.', 'safety'); }, 400);
}
function breakPhone(s, said) {
  s.breakUntil = Date.now() + BREAK_MS;
  stopAi(s, 'participant said break');
  if (s.live) s.live.event('The participant said "break": go gentler with them, or move them on to something else.');
  s.history.push({ role: 'user', content: '[The participant said "break". Go gentler, or move on to something else. Do not mention it unless they do.]' });
  logWho('safety_break', { who: s.name || 'Phone ' + s.id, phone: s.id, said });
  toControls({ type: 'safety', kind: 'break', id: s.id, name: s.name || '', said, at: clock() });
  if (s.mode === 'auto' && !scoreRunner?.runs?.has(s.id)) setTimeout(() => aiTurn(s), 300);
}
function clearCut(s, who) {
  if (!s?.cut) return;
  logWho('safety_cut_cleared', { who: s.name || 'Phone ' + s.id, phone: s.id, afterSeconds: Math.round((Date.now() - s.cut.at) / 1000), by: who });
  s.cut = null; state(s);
  toControls({ type: 'safety', kind: 'cleared', id: s.id, name: s.name || '' });
}
// For every prompt Mother writes while someone has said break (scores and free play).
const breaksInPlay = () => [...sessions.values()].filter((s) => s.ws && s.breakUntil > Date.now())
  .map((s) => `${s.name || 'Phone ' + s.id} (phone ${s.id}) said "break" a moment ago: go gentler with them, or move them on to something else.`).join('\n');

async function heard(s, pcm, when = {}) {
  const visit = s.visitToken, programToken=programRunner?.token(s.id);
  if (s.waiting || !visit) return;
  state(s);
  let text;
  try { text = (await ai.transcribe(pcm)).trim(); }
  catch (e) { if (s.visitToken === visit && !s.waiting) report(s, e); return; }
  if (!text || text.replace(/[^a-z]/gi, '').length < 2 || s.waiting || s.visitToken !== visit) return;
  transcript(s, 'participant', text, when);
  if (safetyHeard(s, text) || s.cut) return;   // "cut" / "break" (safety-words.js); after a cut nothing answers them
  scoreRunner?.heard(s.id, text);   // a group score (Conversation) follows what people say
  s.history.push({ role: 'user', content: `Participant: "${text}"` });
  s.lastActivity = Date.now();
  if (programRunner?.manages(s.id)) { if(!s.edHold && programRunner.token(s.id)===programToken) programRunner.reply(s.id,text); return; }
  if (s.mode === 'auto' && !s.edHold) aiTurn(s);
}

// Free conversation gets the same senses as a program: what the camera tracks, and a close-up look
// when the participant asks something visual. In Play, Mother is openly testing what it can perceive.
const PLAY_RULES = '\nPLAY MODE: an open test of what you perceive. Keep replies short (one or two sentences). LIVE PERCEPTION is what your camera tracking tells you right now; LOOKED JUST NOW is what you saw with your own eyes a moment ago. Use their stated uncertainty and distinguish position from activity. If the action is unclear, ask. Invite them to move or do things and tell them what you notice.';
async function freeSenses(s) {
  const seen = perceptionFor(s.id) + roomNow(s.id); if (!s.quiet) logEvent('perception', { id: s.id, mode: s.play ? 'play' : 'free', text: seen }); lastPerception.set(s.id, { at: Date.now(), cue: s.play ? 'play' : 'free', text: seen });
  const last = [...s.history].reverse().find((h) => h.role === 'user' && /^Participant:/.test(h.content));
  const said = last ? last.content.replace(/^Participant: "|"$/g, '') : '';
  let out = `\nLIVE PERCEPTION (camera tracking, now): ${seen}`;
  if (said && LOOK.test(said) && s.lookedAt !== last) { s.lookedAt = last; out += `\nLOOKED JUST NOW (camera close-up, for "${said}"): ${await lookAt(s.id, said)}`; }
  return out + (s.play ? PLAY_RULES : '');
}
// ---- Live mode (OpenAI Realtime): see live-agent.js ----
const { LiveAgent } = require('./live-agent');
const { GeminiLiveAgent } = require('./gemini-live-agent');
// The desk's Live mode always runs on OpenAI Realtime. Gemini Live is used only for the sign-up
// conversation, which asks for it with startLive(s, { provider: 'gemini', ... }).
const liveKey = (p = 'openai') => p === 'gemini' ? process.env.GEMINI_API_KEY : process.env.OPENAI_API_KEY;
const liveAvailable = () => process.env.LIVE_MODE !== 'off' && !!liveKey();
const LIVE_RULES = '\nYou are Mother, a voice in the participant\'s earpiece in an artist\'s studio. You see fresh pictures from the available room cameras, sometimes with a close-up and floor-plan tracking notes. The same person may appear in multiple views. Only the tracking camera supplies floor positions. Keep identity uncertain when the views do not establish it. Use each observation at its stated confidence. Distinguish what is visible now from the reviewed map, a participant report, or a last sighting. An item in the map or mentioned by the participant is not visual evidence. If a camera does not cover the item, say it is outside the current view and do not infer that it is absent. When a relevant area is outside the current view, use look_around with a saved view or a short pan or tilt, especially when asked to check something. Wait for the resulting camera image before answering. If a check fails or the saved views do not cover the area, state what you could verify. A camera check does not change the map or make a walking route safe. Treat a suggested change as tentative, and ask when an action is ambiguous. Speak naturally and briefly, one or two sentences, like someone present in the room. Lines in square brackets are notes from the system, not speech; when one says the participant did something, you may react to it.';
function scaledJpeg(jpeg, width, b) {
  const crop = b ? (() => { const m = 0.25, x = Math.max(0, b.x - b.w * m), y = Math.max(0, b.y - b.h * 0.1), w = Math.min(1 - x, b.w * 1.5), h = Math.min(1 - y, b.h * 1.2); return `crop=iw*${w.toFixed(4)}:ih*${h.toFixed(4)}:iw*${x.toFixed(4)}:ih*${y.toFixed(4)},`; })() : '';
  return new Promise((res) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vf', `${crop}scale='min(${width},iw)':-2`, '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1']);
    const out = []; p.stdout.on('data', (d) => out.push(d)); p.on('error', () => res(null)); p.on('exit', () => res(out.length ? Buffer.concat(out) : null));
    const timeout=setTimeout(()=>{p.kill();res(null);},1500);
    p.once('close',()=>clearTimeout(timeout));
    p.stdin.on('error', () => {}); p.stdin.end(jpeg);
  });
}
// The wide room picture, scaled once per camera frame and shared by every phone answering at that moment.
const wide = new Map();
function wideJpeg(camId, frame) {
  const c = wide.get(camId); if (c?.frame === frame) return c.jpeg;
  const jpeg = scaledJpeg(frame, 1024); wide.set(camId, { frame, jpeg }); return jpeg;
}
// The map from above, with this participant (red) and anyone else tracked (orange).
function roomMap(id, v, now) {
  const plan = roomObserver.config.floorPlan; if (!plan?.widthM) return null;
  const { me } = v.running ? participantTrack(id, v, now) : {}, cam = trackingCamera();
  const people = v.running && !cameraViews.moving(v.cameraId) ? (v.tracks || []).filter((t) => t.floor && t.visible && t.confidence !== 'unsure' && now - t.lastSeenAt <= 2000 && (t === me || realPerson(t))).map((t) => ({ floor: t.floor, me: t === me, facing: world.facing(t, cam)?.dir, label: t === me ? 'participant' : t.binding?.person?.name || 'person' })) : [];
  try { return { data: mapPng(plan, people), mime: 'image/png', detail: 'high', caption: `Map of the room from above (drawn from the floor plan, not a camera picture). Grey shapes are furniture${people.some((p) => p.me) ? '; the red dot is the participant' : ''}${people.some((p) => !p.me) ? '; orange dots are other people' : ''}${people.some((p) => p.facing) ? '; the short line shows which way they seem to face' : ''}.` }; } catch { return null; }
}
// Tell Live when the participant leaves or comes back into the tracking camera's view (held for 3 s, so a
// moment behind someone does not count).
setInterval(() => {
  const v = roomObserver.tracking.view(), now = Date.now(); if (!v.running) return;
  for (const s of sessions.values()) {
    if (!s.live) continue;
    const { me } = participantTrack(s.id, v, now), visible = !!me?.visible, w = s.liveSeen || (s.liveSeen = { visible, since: now, told: visible });
    if (visible !== w.visible) { w.visible = visible; w.since = now; }
    if (w.visible !== w.told && now - w.since > 3000) { w.told = w.visible; s.live.event(w.visible ? 'Camera: the participant has come back into view.' : "Camera: the participant has left the tracking camera's view."); }
  }
}, 1000);
function endLive(phones, why) {
  for (const id of phones) { const s = sessions.get(Number(id)); if (s?.live) { s.live.close(); s.live = null; s.play = false; logEvent('live_end', { id: s.id, why }); } }
}
function liveInstructions() {
  let brief = ''; try { brief = fs.readFileSync(BRIEF_FILE, 'utf8'); } catch {}
  return `${brief}${mothers.character(motherNow())}\n---${LIVE_RULES}\n\n${roomBriefing()}${protocolsNow()}${rulesInPlay()}`;
}
function startLive(s, { provider = 'openai', instructions = null, opening = null } = {}) {
  const canSpeak = () => !closing && s.ws?.readyState===1 && !s.waiting && !s.hidden &&
    !s.edHold && s.mode==='auto' && s.audioReady && !s.headsetDropped && s.headset!==false;
  const cameraId = roomObserver.config.defaultCameraId;
  const camera = cameras.find(cam => cam.id === cameraId);
  const views = cameraViews.controllable(camera) ? cameraViews.views(cameraId) : [];
  const directions = ['left', 'right', 'up', 'down', 'left_down', 'right_down'];
  const tools = views.length ? [{
    type: 'function', name: 'look_around',
    description: 'Take a fresh camera picture from a saved view or after a short turn relative to the current camera picture. Choose one view or direction. The camera returns to its prior view.',
    parameters: { type: 'object', properties: {
      view: { type: 'string', enum: views.map(v => v.name) },
      direction: { type: 'string', enum: directions },
    }, additionalProperties: false },
  }] : [];
  const gemini = provider === 'gemini', Agent = gemini ? GeminiLiveAgent : LiveAgent;
  const live = new Agent({ key: liveKey(provider), model: gemini ? process.env.GEMINI_LIVE_MODEL : process.env.OPENAI_REALTIME_MODEL, voice: gemini ? process.env.GEMINI_LIVE_VOICE : process.env.OPENAI_REALTIME_VOICE,
    instructions: instructions || liveInstructions(),
    hooks: {
      tools: gemini ? [] : tools,
      look: async ({ view, direction }) => {
        const target = views.find(v => v.name === view);
        const valid = (!!target && direction == null) || (view == null && directions.includes(direction));
        if (!valid || s.live !== live || !canSpeak()) return { note: 'That camera view is unavailable.' };
        const frame = await cameraViews.look(cameraId, { viewId: target?.id, direction });
        const jpeg = await scaledJpeg(frame, 1280);
        const checked = target ? `at the saved ${target.name} view` : `after looking ${direction.replace('_', ' and ')}`;
        logEvent('live_camera_look', { id: s.id, cameraId, view, direction, captured: !!jpeg });
        return { jpeg, note: jpeg
          ? `Fresh camera frame captured ${checked}, before returning. Say what is visible in this image. If the object or its surface is obscured, report that you could not verify it.`
          : 'No usable camera image was captured. The object has not been visually verified.' };
      },
      audio: (pcm) => { if (s.live!==live || !canSpeak()) return; if (!s.speaking) { s.speaking = true; s.ttsDone = false; s.playU = ++U; s.playStarted = false; s.pending = Buffer.alloc(0); s.vad.strict = true; state(s); } s.pending = Buffer.concat([s.pending, pcm]); },
      responseDone: () => { s.ttsDone = true; },
      canSpeak,
      fallback: (message) => {
        if(s.live!==live)return;
        s.live=null;
        stopAi(s,'Realtime voice fallback',true);
        report(s,new Error(`Live voice interrupted. Switching to standard voice. ${message}`));
        s.history.push({role:'user',content:'[Live voice was interrupted. Continue briefly from the current conversation, or greet the participant if you have not spoken yet.]'});
        if(canSpeak())aiTurn(s);
      },
      speechStarted: () => { if (s.speaking) { s.pending = Buffer.alloc(0); s.speaking = false; s.ttsDone = true; s.playT0 = 0; send(s.ws, { type: 'flush' }); logEvent('ai_cut', { id: s.id, why: 'participant talked over (live)', u: s.playU }); state(s); } },
      heard: (text) => { transcript(s, 'participant', text, { live: true }); if (safetyHeard(s, text)) return; s.history.push({ role: 'user', content: `Participant: "${text}"` }); },
      said: (text) => { transcript(s, 'ai', text, { u: s.playU, live: true }); s.history.push({ role: 'assistant', content: text }); },
      playedMs: () => (s.playSent || 0) / RATE * 1000,
      timing: (t) => { s.replyT = t; },   // reply speed (live-agent.js): completed when the first audio goes to the phone
      see: async () => {
        const v = roomObserver.tracking.view(), f = identity.full, now = Date.now();
        const primaryId = v.running ? v.cameraId : roomObserver.config.defaultCameraId;
        const sources = cameras
          .map(cam => ({
            cam,
            frame: f?.camId === cam.id && f.frame && now - f.at < 3000 ? f.frame :
              cam.frame && now - cam.frameAt < 3000 ? cam.frame : null,
          }))
          .filter(({ cam, frame }) => frame && !cameraViews.moving(cam.id))
          .sort((a, b) => Number(b.cam.id === primaryId) - Number(a.cam.id === primaryId))
          .slice(0, 3);
        const note = liveTrackingNote(s.id) + roomNow(s.id);
        const { me } = participantTrack(s.id, v, now);
        const primary = sources.find(({ cam }) => cam.id === primaryId);
        const close = v.running && primary && me?.visible && now - me.lastSeenAt < 2000 && me.box
          ? scaledJpeg(primary.frame, 768, me.box).then(jpeg => jpeg && { jpeg, detail: 'high', label: primary.cam.name + ' · participant close-up' })
          : null;
        const images = await Promise.all([
          ...sources.map(async ({ cam, frame }) => {
            const jpeg = await wideJpeg(cam.id, frame);
            // the main room camera at full detail, so small furniture (a stool) can be placed; other views stay cheap
            return jpeg && { jpeg, detail: cam.id === primaryId ? 'high' : 'low', label: cam.name + (v.running && cam.id === primaryId ? ' · floor-plan tracking camera' : '') };
          }),
          close,
        ]);
        return { images: [...images.filter(Boolean), roomMap(s.id, v, now)].filter(Boolean), note };
      },
      log: (type, data) => logEvent(type, { id: s.id, ...data }),
    } });
  live.onReady = () => live.respond('start', opening || '[Play has started. Greet them in one sentence, say what you see of them right now, and invite them to move around and ask what you notice.]');
  s.live = live; live.open(); logEvent('live_start', { id: s.id, provider });
}
function systemPrompt(s) {
  if (s.debrief) return debrief.interviewerPrompt({ name: s.name, guide: s.debrief.guide, dossier: s.debrief.dossier, minutes: s.debrief.minutes });
  let brief = ''; try { brief = fs.readFileSync(BRIEF_FILE, 'utf8'); } catch {}
  const el = Math.floor((Date.now() - (s.startedAt || Date.now())) / 1000);
  return `${brief}${mothers.character(motherNow())}\n\n---\nParticipant's name: ${s.name || 'unknown'}. Time since they started: ${Math.floor(el / 60)}m ${el % 60}s.\n` +
    `Lines in square brackets are stage information from the system, not speech. ` +
    `Lines marked as the human director are things a person in the control room said to the participant directly; stay consistent with them.\n\n` + roomBriefing() + roomObserver.prompt() + protocolsNow() + (rulesOf(s) ? `\n\nWhat this person asked for when they signed up. Firm rules; never break them: ${rulesOf(s)}` : '');
}

async function aiTurn(s) {
  if (s.cut) return;   // they said cut: only the desk can resume
  if (s.live) return;   // Live mode answers by itself
  if (programRunner?.manages(s.id)) return;
  if (s.hidden || s.waiting || s.headsetDropped) return;
  if (s.thinking || s.speaking) { s.again = true; return; }
  const turn = ++s.turn;
  s.thinking = true; s.again = false; state(s);
  let reply;
  try { reply = await ai.think([{ role: 'system', content: systemPrompt(s) + (s.debrief ? '' : await freeSenses(s)) }, ...s.history.slice(-40)]); }
  catch (e) { s.thinking = false; state(s); return report(s, e); }
  s.thinking = false;
  if (turn !== s.turn || s.edHold || s.mode !== 'auto' || !s.ws || s.waiting) { state(s); return; }
  reply = reply.replace(/[*_#`]/g, '').replace(/\s+/g, ' ').trim();
  if (!reply || /^\[?silence\]?$/i.test(reply)) { state(s); s.lastActivity = Date.now(); return; }
  s.history.push({ role: 'assistant', content: reply });
  const u = ++U;
  transcript(s, 'ai', reply, { u, ...voiceInfo(s.id) });
  say(s, reply, turn, u);
}

// How fast the voice is being made, as a multiple of real time (measured on every line). When it is
// slower than real time, a line is held back just long enough that it can then play without gaps.
let ttsRate = 1.5, ttsStall = 0.3;
const preRollFor = (s) => {
  if (s.live) return 0.2;   // the realtime voice streams faster than it plays
  const est = s.estSeconds || 3, r = Math.max(0.2, Math.min(1.5, ttsRate * 0.85));   // a little pessimistic
  // enough in hand to cover the speed shortfall over the line, and the longest recent pause in the voice
  return Math.min(8, Math.max(0.15, est * (1 - r), Math.min(2.5, ttsStall * 1.2)));
};
// A short tone straight into one phone's earpiece, down the same line as Mother's voice (so it plays in the
// earbuds on every phone and is recorded). high: two bright pips; low: one soft lower tone. false = phone busy.
function toneTo(s, kind = 'high') {
  if (!s?.ws || s.speaking) return false;
  const parts = kind === 'low' ? [[523, 0.32]] : [[1319, 0.11], [0, 0.07], [1319, 0.11]];
  const bufs = parts.map(([f, secs]) => {
    const n = Math.round(RATE * secs), b = Buffer.alloc(n * 2), fade = Math.round(RATE * 0.008);
    for (let i = 0; i < n; i++) { const env = Math.min(1, i / fade, (n - i) / fade); b.writeInt16LE(f ? Math.round(Math.sin(2 * Math.PI * f * i / RATE) * 9000 * env) : 0, i * 2); }
    return b;
  });
  s.turn++; s.pending = Buffer.concat(bufs); s.speaking = true; s.ttsDone = true; s.playU = ++U; s.playStarted = false; s.playT0 = 0;
  logEvent('tone', { id: s.id, kind });
  return true;
}
// Raw audio into one earpiece, down the voice line (scores: a shared count-in, a music track). false = phone busy.
function pcmTo(s, pcm, label = 'audio') {
  if (!s?.ws || s.speaking || !pcm?.length) return false;
  s.turn++; s.pending = Buffer.from(pcm); s.speaking = true; s.ttsDone = true; s.playU = ++U; s.playStarted = false; s.playT0 = 0;
  logEvent('score_audio', { id: s.id, label, secs: +(pcm.length / 2 / RATE).toFixed(1) });
  return true;
}
// Stop whatever is playing in one earpiece now (the phone drops what it has queued).
function hushPhone(s) {
  if (!s) return;
  s.turn++; s.pending = Buffer.alloc(0); s.ttsDone = true;
  if (s.speaking) { s.speaking = false; s.playT0 = 0; state(s); }
  if (s.ws) send(s.ws, { type: 'flush' });
}
// Speech made once, as audio, so the same words can be sent to several phones at the same instant.
const renderCache = new Map();
async function renderSpeech(text, voice) {
  const k = (voice || '') + '|' + text; if (renderCache.has(k)) return renderCache.get(k);
  const parts = []; await ai.speak(text, (b) => parts.push(Buffer.from(b)), undefined, voice);
  const pcm = Buffer.concat(parts); if (renderCache.size > 50) renderCache.clear(); renderCache.set(k, pcm); return pcm;
}
// n different pieces of music, `secs` long each: tracks from the sound library first (a different one each),
// then generated beats at different tempos for whatever is missing.
async function musicFor(n, secs) {
  const tracks = soundLib.list().filter((x) => !x.builtIn).sort(() => Math.random() - 0.5), out = [];
  for (const t of tracks.slice(0, n)) {
    const f = soundLib.file(t.id); if (!f) continue;
    const pcm = await new Promise((ok) => { const p = spawn('ffmpeg', ['-v', 'error', '-i', f, '-t', String(secs), '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1']); const b = []; p.stdout.on('data', (d) => b.push(d)); p.on('close', () => ok(Buffer.concat(b))); p.on('error', () => ok(null)); });
    if (pcm?.length) out.push({ label: t.name, pcm });
  }
  const tempos = [72, 96, 124, 150].sort(() => Math.random() - 0.5);
  for (let i = 0; out.length < n; i++) out.push({ label: `beat ${tempos[i % 4]} bpm`, pcm: beat(tempos[i % 4], secs, i) });
  return out;
}
function beat(bpm, secs, seed = 0) {   // a simple kick-and-hat groove, different per seed
  const n = Math.round(RATE * secs), b = Buffer.alloc(n * 2), step = RATE * 60 / bpm, pitch = [55, 65, 49, 73][seed % 4];
  for (let i = 0; i < n; i++) {
    const t = i % step, k = Math.floor(i / step) % 4, half = i % (step / 2);
    let v = t < RATE * 0.12 ? Math.sin(2 * Math.PI * pitch * (1 + 2 * Math.exp(-t / 400)) * t / RATE) * Math.exp(-t / 1800) * 11000 : 0;   // kick
    if (half < RATE * 0.02) v += (Math.random() * 2 - 1) * 2500 * Math.exp(-half / 200);   // hat
    if (k === 2 && t < RATE * 0.15) v += Math.sin(2 * Math.PI * pitch * 4 * t / RATE) * 2500 * Math.exp(-t / 2500);   // a note on the off-beat
    b.writeInt16LE(Math.max(-32000, Math.min(32000, Math.round(v))), i * 2);
  }
  return b;
}
function say(s, text, turn, u) {
  s.speaking = true; s.ttsDone = false; s.vad.strict = true; s.playU = u; s.playStarted = false;
  s.abort = new AbortController();
  s.estSeconds = String(text).length / 14 / (styleOf(s.id).speed || 1);   // ~14 characters a second at normal speed
  state(s);
  const t0 = Date.now(); let first = 0, made = 0, lastAt = 0, stall = 0;
  ai.speak(text, (pcm) => { if (turn === s.turn) { const now = Date.now(); s.pending = Buffer.concat([s.pending, pcm]); if (!first) first = now; if (lastAt) stall = Math.max(stall, (now - lastAt) / 1000 - pcm.length / 2 / RATE); lastAt = now; made += pcm.length / 2; } }, s.abort.signal, ai.voiceUrl(voiceOf(s.id), styleOf(s.id).emotion), styleOf(s.id))
    .catch((e) => { if (s.programDone && turn===s.turn) {const pending=s.programDone;s.programDone=null;pending.reject(e);} if (e.name !== 'AbortError') report(s, e); })
    .finally(() => {
      if (turn === s.turn) s.ttsDone = true;
      const secs = (Date.now() - (first || t0)) / 1000, audio = made / RATE;
      if (audio > 1.5 && secs > 0.2) { const r = audio / secs; ttsRate = 0.6 * ttsRate + 0.4 * r; ttsStall = Math.max(stall, 0.7 * ttsStall + 0.3 * stall); logEvent('tts_speed', { id: s.id, audioS: +audio.toFixed(1), madeInS: +secs.toFixed(1), rate: +r.toFixed(2), longestPauseS: +stall.toFixed(2), preRollS: +preRollFor(s).toFixed(2), firstMs: first ? first - t0 : null }); }
    });
}

function stopAi(s, why, programInternal = false) {
  if (s.live) s.live.cancel();
  if (!programInternal && programRunner?.manages(s.id)) programRunner.hold(s.id,why,['participant interrupted','human director cut in'].includes(why));
  if(s.programDone){const pending=s.programDone;s.programDone=null;pending.reject(Error(why));}
  s.turn++;
  if (s.abort) s.abort.abort();
  const wasSpeaking = s.speaking;
  s.pending = Buffer.alloc(0); s.speaking = false; s.ttsDone = true; s.thinking = false; s.playT0 = 0; s.vad.strict = false;
  send(s.ws, { type: 'flush' });
  if (wasSpeaking) {
    const last = s.history[s.history.length - 1];
    if (last && last.role === 'assistant') last.content += ' [cut off: ' + why + ']';
    logEvent('ai_cut', { id: s.id, why, u: s.playU, played: !!s.playStarted });
  }
}

function beginParticipant(s, name, pid, { quiet = false } = {}) {   // quiet: the director's own words open the visit
  s.cut = null; s.breakUntil = 0;
  if (STANDBY) {   // nobody starts until the session is recording
    send(s.ws, { type: 'reset' });
    toControls({ type: 'error', id: 0, text: `Phone ${s.id}: not recording yet — press Start session first.` });
    return false;
  }
  if (!s.waiting) endParticipant(s, 'new participant');
  // the person record: given by the control room, or matched by name to someone added but not started yet
  let who = pid && personBy(pid);
  if (!who) who = people.find((x) => x.next === s.id && !x.visits.some((v) => v.end == null));   // assigned to this phone
  if (!who && name) who = people.find((x) => x.name.toLowerCase() === name.toLowerCase() && !x.visits.length);
  if (!who) who = upsertPerson({ name: name || '' });
  if (!who.name && name) who.name = name;
  who.visits.push({ phone: s.id, start: Number(clock()) }); who.next = null; savePeople();
  s.pid = who.pid; s.visitToken = crypto.randomUUID(); s.vad.reset();
  s.waiting = false; s.name = who.name || name || ''; s.history = []; s.startedAt = Date.now(); s.lastActivity = Date.now();
  send(s.ws, { type: 'welcome', id: s.id, waiting: false, name: s.name });
  logEvent('participant_start', { id: s.id, name: s.name, pid: who.pid });
  session.participants.push({ phone: s.id, name: s.name, pid: who.pid, start: Number(clock()) }); saveSession();
  toControls({ type: 'participants', list: list() }); state(s);
  toControls({ type: 'transcript', id: s.id, who: 'note', text: `— ${s.name || 'new participant'} started —`, t: clock() });
  if (s.mode === 'auto' && !quiet) {
    s.history.push({ role: 'user', content: `[A participant has just arrived and put the earpiece in. Their name is ${s.name || 'not given'}. Begin.]` });
    setTimeout(() => aiTurn(s), 1500);
  }
}
function endParticipant(s, why) {
  if (s.waiting) return;
  if (s.live) { s.live.close(); s.live = null; logEvent('live_end', { id: s.id, why }); }
  stopAi(s, why);
  for (const t of talks.values()) { t.targets.delete(s.id); t.visits.delete(s.id); }
  s.edHold = false;
  logEvent('participant_end', { id: s.id, name: s.name, pid: s.pid, why });
  const rec = [...session.participants].reverse().find((x) => x.phone === s.id && x.end == null);
  if (rec) { rec.end = Number(clock()); saveSession(); }
  const who = s.pid && personBy(s.pid), v = who && [...who.visits].reverse().find((x) => x.phone === s.id && x.end == null);
  if (v) { v.end = Number(clock()); savePeople(); }
  if (s.debrief) { logWho('debrief_end', { phone: s.id, name: s.name, why }); s.debrief = null; }
  s.waiting = true; s.history = []; s.pid = null; s.visitToken = null; s.vad.reset();
  listen.discard(s.id);
  send(s.ws, { type: 'reset' });
  toControls({ type: 'participants', list: list() }); state(s);
}

// What Mother can perceive of one participant right now, in plain words. It goes into every program
// prompt (adapted lines, conversations, interruptions) and is logged, so a run can be checked afterwards.
// A real body, not a coat on a door or a figure in a drawing: a confident detection of a plausible size.
// Things that look like a person but never move (a coat on a door, a figure in a picture): once a weak
// detection has stayed exactly still for 30 s its spot is remembered, and weak detections there are ignored.
const stillSince = new Map(), ghostSpots = [];
const centreOf = (b) => [b.x + b.w / 2, b.y + b.h / 2];
// Spots are in picture coordinates, so they only hold while the camera points the same way, and they
// expire after 10 minutes. A detection with a visible face (nose and eyes) is never treated as a ghost.
const GHOST_FOR_MS = 10 * 60 * 1000;
const aimOf = () => { const v = roomObserver.tracking.view(), a = roomObserver.activeView?.()[v.cameraId]; return `${v.cameraId}:${a ? a.viewId || 'hand' : 'home'}`; };
const hasFace = (kp) => Array.isArray(kp) && [0, 1, 2].filter((i) => kp[i] && kp[i][2] >= 0.5).length >= 2;
function isGhost(x, now = Date.now()) {
  if (!x.box || (x.score ?? 1) >= 0.75 || x.binding?.person || hasFace(x.kp)) return false;
  const c = centreOf(x.box), aim = aimOf();
  for (let i = ghostSpots.length - 1; i >= 0; i--) if (now - ghostSpots[i].at > GHOST_FOR_MS) ghostSpots.splice(i, 1);
  if (ghostSpots.some((g) => g.aim === aim && Math.hypot(g.c[0] - c[0], g.c[1] - c[1]) < 0.04)) return true;
  const w = stillSince.get(x.id);
  if (!w || w.aim !== aim || Math.hypot(w.c[0] - c[0], w.c[1] - c[1]) > 0.015) { stillSince.set(x.id, { c, aim, since: now, seen: now }); return false; }
  w.seen = now;
  if (now - w.since > 30000) { ghostSpots.push({ c, aim, at: now }); logEvent('ghost_person', { at: c.map((v) => +v.toFixed(3)), score: x.score }); return true; }
  return false;
}
setInterval(() => {
  const v = roomObserver.tracking.view(), now = Date.now(); if (v.running) for (const t of v.tracks || []) if (t.visible) isGhost(t, now);
  for (const [id, w] of stillSince) if (now - w.seen > 120000) stillSince.delete(id);   // forget tracks that are long gone
}, 2000);
const realPerson = (x) => (x.score ?? 1) >= 0.6 && x.box && x.box.h >= 0.15 && x.box.w >= 0.03 && !isGhost(x);
function participantTrack(id, v = roomObserver.tracking.view(), now = Date.now()) {
  const tracks = v.tracks || [], me = tracks.find((x) => x.binding?.phone === id);
  if (me) return { me, how: 'assigned to this phone' };
  // Someone face recognition has named is a person, and the participant if they are the only one named.
  const named = tracks.filter((x) => x.binding?.person && now - x.lastSeenAt < 10000);
  if (named.length === 1) return { me: named[0], how: `recognised by face as ${named[0].binding.person.name}` };
  // Two tracks in the same place are one body (the tracker can briefly give someone two ids): keep the newest.
  const iou = (a, b) => { const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)), i = x * y; return i / (a.w * a.h + b.w * b.h - i || 1); };
  const one = (list) => list.sort((a, b) => b.lastSeenAt - a.lastSeenAt).filter((x, i, all) => !all.slice(0, i).some((y) => iou(x.box, y.box) > 0.4));
  const people = tracks.filter(realPerson), seen = one(people.filter((x) => x.visible)), recent = one(people.filter((x) => now - x.lastSeenAt < 10000)), pool = seen.length ? seen : recent;
  return pool.length === 1 ? { me: pool[0], how: 'the only person in view, assumed to be this participant' } : { me: null, count: pool.length };
}
// A visual question from the participant: crop the 4K picture round them and ask the vision model.
const LOOK = /\b(holding|hold|in my hands?|wearing|see me|look at|what colou?r|what('s| is) (this|that|on|in|there)|how many fingers|what am i (doing|holding|wearing)|what do you see|can you see|where is|where's|in the room|around me|is there)\b/i;
const ABOUT_ME = /\b(i|i'm|me|my|myself)\b/i;   // about the participant: close-up; otherwise look at the whole room
function cropJpeg(jpeg, b) {
  const m = 0.25, x = Math.max(0, b.x - b.w * m), y = Math.max(0, b.y - b.h * 0.1), w = Math.min(1 - x, b.w * (1 + 2 * m)), h = Math.min(1 - y, b.h * 1.2);
  return new Promise((res) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vf', `crop=iw*${w.toFixed(4)}:ih*${h.toFixed(4)}:iw*${x.toFixed(4)}:ih*${y.toFixed(4)}`, '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1']);
    const out = []; p.stdout.on('data', (d) => out.push(d)); p.on('error', () => res(jpeg)); p.on('exit', () => res(out.length ? Buffer.concat(out) : jpeg));
    p.stdin.on('error', () => {}); p.stdin.end(jpeg);
  });
}
async function lookAt(id, question) {
  const v = roomObserver.tracking.view(); if (!v.running) return 'I could not look: the camera tracking is off.';
  const cam = cameras.find((c) => c.id === v.cameraId), f = identity.full, now = Date.now();
  const frame = f?.camId === v.cameraId && f.frame && now - f.at < 3000 ? f.frame : cam?.frame && now - cam.frameAt < 3000 ? cam.frame : null;
  if (!frame) return 'I could not look: there is no fresh camera picture.';
  const { me } = participantTrack(id, v, now), wide = !ABOUT_ME.test(question);
  if (!wide && (!me?.visible || !me.box)) return 'I looked, but the participant is not in the camera picture right now.';
  const t0 = Date.now();
  const hints = wide ? 'whole-room view; the person in it is the participant' : bodyNotes(me.kp), crop = wide ? frame : await cropJpeg(frame, me.box);
  // Keep each close-up with the session, so what Mother saw can be checked afterwards.
  let file = ''; try { const dir = path.join(SESSION_DIR, 'looks'); fs.mkdirSync(dir, { recursive: true }); file = `looks/${clock().replace('.', '_')}.jpg`; fs.writeFileSync(path.join(SESSION_DIR, file), crop); } catch {}
  try { const answer = await ai.look(crop, question, hints); logEvent('look', { id, question, answer, hints, file, ms: Date.now() - t0 }); lastLook.set(id, { at: Date.now(), question, answer, file }); return answer; }
  catch (e) { logEvent('look', { id, question, error: e.message }); return 'I tried to look but the camera analysis failed.'; }
}
// ---------- Automatic scores (score-runner.js, scores/*.js): programs Mother runs by itself in the space, e.g.
// Describing. Mother tells each participant, in their own earpiece, what it sees. Only phones taking part. ----------
const { ScoreRunner } = require('./score-runner');
const describingPhones = () => [...sessions.values()].filter((s) => s.ws && s.ws.readyState === 1 && (!s.waiting || STANDBY)).map((s) => s.id);
// What floor tracking adds, as plain information: it only covers ONE camera, so "not seen" there means "look in the
// other views", never "they are not here" (Mother's usual perception lines say that firmly, which made Describing give up).
function describingNotes(id, v, now) {
  if (!v.running) return 'Floor tracking is off; use the pictures.';
  const camName = cameras.find((c) => c.id === v.cameraId)?.name || 'one camera';
  const { me, count } = participantTrack(id, v, now);
  if (!me) return `Floor tracking (on ${camName} only) has not placed this person right now${count > 1 ? `; it sees ${count} people there` : ''}. Look for them in all the views.`;
  const where = me.floor ? `${me.area && me.area !== 'unknown' ? me.area : 'in the room'}` : 'position unknown';
  if (!me.visible) return `Floor tracking (on ${camName} only) last placed them ${where}, ${Math.round((now - me.lastSeenAt) / 1000)} s ago; they have probably moved out of that camera's view, so look in the others.`;
  return `Floor tracking (on ${camName}) places them ${where}${me.activity?.label ? ', ' + me.activity.label : ''}.`;
}
const describingFaces = new Map();
// Faces in every camera (face_crop_worker.py), so a score can read expressions. Photographs of faces on the walls are
// learned and ignored: a real face always shifts a little; a face that sits on the same pixels for a minute is a picture.
const faceScan = { proc: null, queue: [], latest: null, still: [] };
function faceWorker() {
  if (faceScan.proc) return faceScan.proc;
  const py = fs.existsSync(path.join(__dirname, '.faces-venv', 'bin', 'python')) ? path.join(__dirname, '.faces-venv', 'bin', 'python') : 'python3';
  const p = spawn(py, [path.join(__dirname, 'face_crop_worker.py')], { stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); const cb = faceScan.queue.shift(); try { cb?.(JSON.parse(line)); } catch { cb?.({ faces: [] }); } } });
  p.on('exit', () => { faceScan.proc = null; for (const cb of faceScan.queue.splice(0)) cb({ faces: [] }); });
  faceScan.proc = p; return p;
}
async function scanFaces(now = Date.now()) {
  const live = cameras.filter((c) => c.frame && now - c.frameAt < 4000); if (!live.length) return [];
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mother-faces-'));
  try {
    const frames = live.map((c, i) => { const f = path.join(dir, `${i}.jpg`); fs.writeFileSync(f, c.frame); return { cam: c, frame: c.frame, file: f }; });
    const r = await new Promise((ok) => { faceScan.queue.push(ok); faceWorker().stdin.write(JSON.stringify({ images: frames.map((x) => x.file) }) + '\n'); setTimeout(() => ok({ faces: [] }), 3000); });
    const faces = (r.faces || []).map((f) => ({ ...f, cam: frames[f.image].cam, frame: frames[f.image].frame }));
    // learn the still ones
    for (const f of faces) {
      const [x, y, w] = f.box, cx = x + w / 2, cy = y + f.box[3] / 2;
      const e = faceScan.still.find((s) => s.cam === f.cam.id && Math.hypot(s.cx - cx, s.cy - cy) < 3 && Math.abs(s.w - w) < 3);
      if (e) { e.last = now; e.seen++; } else faceScan.still.push({ cam: f.cam.id, cx, cy, w, first: now, last: now, seen: 1 });
      f.picture = !!faceScan.still.find((s) => s.cam === f.cam.id && Math.hypot(s.cx - cx, s.cy - cy) < 3 && Math.abs(s.w - w) < 3 && s.seen >= 5 && s.last - s.first >= 60000);
    }
    faceScan.still = faceScan.still.filter((s) => now - s.last < 5 * 60000);
    faceScan.latest = { at: now, faces };
    return faces;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
setInterval(() => { scanFaces().catch(() => {}); }, 5000).unref();   // keeps learning which "faces" are pictures
// Faces in one camera's latest picture, optionally with recognition vectors (for following one particular person).
async function facesIn(camId, embed = false) {
  const cam = cameras.find((c) => c.id === camId), now = Date.now();
  if (!cam?.frame || now - cam.frameAt > 4000) return [];
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mother-face1-'));
  try {
    const f = path.join(dir, '0.jpg'); fs.writeFileSync(f, cam.frame);
    const r = await new Promise((ok) => { faceScan.queue.push(ok); faceWorker().stdin.write(JSON.stringify({ images: [f], embed }) + '\n'); setTimeout(() => ok({ faces: [] }), 3000); });
    return r.faces || [];
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
// A face vector from a close-up jpeg (the participant Describing last saw clearly), to recognise them in other cameras.
async function faceVector(jpeg) {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mother-ref-'));
  try {
    const f = path.join(dir, '0.jpg'); fs.writeFileSync(f, jpeg);
    const r = await new Promise((ok) => { faceScan.queue.push(ok); faceWorker().stdin.write(JSON.stringify({ images: [f], embed: true }) + '\n'); setTimeout(() => ok({ faces: [] }), 3000); });
    return r.faces?.find((x) => x.feat)?.feat || null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
// Cameras that can turn are lent to agents in turn (camera-lending.js); the others stay fixed and wide.
const { CameraLending } = require('./camera-lending');
const cameraLending = new CameraLending({ views: cameraViews, cameras, faces: facesIn, log: (t, d) => logEvent(t, d),
  changed: () => { try { toControls({ type: 'score', ...scoreRunner.status(), lending: cameraLending.status() }); } catch {} } },
  { movable: settings.movableCams || ['cam3', 'cam5'] });
const describingFeats = new Map();   // phone -> face vector from its last clear close-up
// The clearest real face right now, cropped with some room around it and enlarged, as a jpeg.
async function bestFace() {
  const faces = (await scanFaces()).filter((f) => !f.picture && f.size >= 28);
  const f = faces[0]; if (!f) return null;
  const [x, y, w, h] = f.box, m = 0.6;
  const box = { x: Math.max(0, x - w * m), y: Math.max(0, y - h * m), w: w * (1 + 2 * m), h: h * (1 + 2 * m) };
  const jpeg = await new Promise((res) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vf', `crop=${Math.round(box.w)}:${Math.round(box.h)}:${Math.round(box.x)}:${Math.round(box.y)},scale=384:-2:flags=lanczos`, '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-']);
    const out = []; p.stdout.on('data', (d) => out.push(d)); p.on('error', () => res(null)); p.on('exit', () => res(out.length ? Buffer.concat(out) : null));
    p.stdin.on('error', () => {}); p.stdin.end(f.frame);
  });
  return jpeg && { jpeg, camera: f.cam.name, size: Math.round(f.size) };
}   // phone -> { jpeg, at }: the last good close-up of that participant
// Every camera's latest picture in one grid (3 across when there are more than 4), in the cameras' order.
async function cameraGrid(now = Date.now()) {
  const live = cameras.filter((c) => c.frame && now - c.frameAt < 4000); if (!live.length) return null;
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mother-grid-'));
  try {
    live.forEach((c, i) => fs.writeFileSync(path.join(dir, `${i}.jpg`), c.frame));
    const n = live.length, cols = n <= 1 ? 1 : n <= 4 ? 2 : 3, rows = Math.ceil(n / cols), W = 640, H = 360;
    const inputs = live.flatMap((_, i) => ['-i', path.join(dir, `${i}.jpg`)]);
    const scaled = live.map((_, i) => `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2[v${i}]`).join(';');
    const layout = live.map((_, i) => `${(i % cols) * W}_${Math.floor(i / cols) * H}`).join('|');
    const graph = n === 1 ? `${scaled};[v0]copy[out]` : `${scaled};${live.map((_, i) => `[v${i}]`).join('')}xstack=inputs=${n}:layout=${layout}:fill=black[out]`;
    const r = require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', graph, '-map', '[out]', '-frames:v', '1', '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-'], { maxBuffer: 20e6 });
    if (r.status !== 0 || !r.stdout?.length) return null;
    const where = (i) => `${['top', 'middle', 'bottom'][Math.floor(i / cols)] || 'row ' + (Math.floor(i / cols) + 1)}-${cols === 3 ? ['left', 'centre', 'right'][i % cols] : ['left', 'right'][i % cols]}`;
    return { jpeg: r.stdout, order: live.map((c, i) => `${where(i)}: ${c.name}`).join(', ') };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const scoreRunner = new ScoreRunner({
  phones: describingPhones,
  busy: (id) => { const s = sessions.get(id); return !s || !!s.cut || s.speaking || s.thinking || s.edHold || !!s.live || !!programRunner?.manages(id); },
  see: async (id) => {
    const v = roomObserver.tracking.view(), now = Date.now();
    const notes = describingNotes(id, v, now), images = [], about = [];
    // every camera at once, so they can be found wherever they are in the room
    const grid = await cameraGrid(now);
    if (grid) { images.push({ jpeg: grid.jpeg, detail: 'high' }); about.push(`Picture 1 is a grid of every camera view, ${grid.order}.`); }
    // a close-up: now if the tracking camera has them, otherwise the last good one (to know who they are)
    let close = null;
    if (v.running) {
      const cam = cameras.find((c) => c.id === v.cameraId), f = identity.full;
      const frame = f?.camId === v.cameraId && f.frame && now - f.at < 3000 ? f.frame : cam?.frame && now - cam.frameAt < 3000 ? cam.frame : null;
      const { me } = participantTrack(id, v, now);
      if (frame && me?.visible && me.box) { close = await cropJpeg(frame, me.box); describingFaces.set(id, { jpeg: close, at: now }); faceVector(close).then((v) => { if (v) describingFeats.set(id, v); }).catch(() => {}); }
    }
    if (!close) cameraLending.want(id, 'lost', describingFeats.get(id) || null);   // tracking hasn't got them: borrow a camera that can turn
    const lent = cameraLending.holding(id);
    if (lent) about.push(`${cameras.find((c) => c.id === lent)?.name} is turning to follow this person right now.`);
    const face = await bestFace().catch(() => null);
    if (face) { images.push({ jpeg: face.jpeg, detail: 'high' }); about.push(`Picture ${images.length} is an enlarged close-up of the clearest face in the room right now (from ${face.camera}). Use it only to notice a strong expression, after checking hair and clothes against the other pictures that it is this person; otherwise ignore it.`); }
    const ref = close ? null : describingFaces.get(id);
    if (close) { images.push({ jpeg: close, detail: 'low' }); about.push(`Picture ${images.length} is a close-up of this person right now.`); }
    else if (ref) { images.push({ jpeg: ref.jpeg, detail: 'low' }); about.push(`Picture ${images.length} is a close-up of this person from ${Math.round((now - ref.at) / 1000)} s ago, to recognise them; they have moved since, so find them in the grid.`); }
    else about.push('There is no close-up of this person yet; if several people are in view, describe the one tracking places nearest to what it says.');
    let file = ''; try { const dir = path.join(SESSION_DIR, 'looks'); fs.mkdirSync(dir, { recursive: true }); file = `looks/describing-${id}-${clock().replace('.', '_')}.jpg`; fs.writeFileSync(path.join(SESSION_DIR, file), grid?.jpeg || close || ref?.jpeg || Buffer.alloc(0)); } catch {}
    return { images, about: about.join(' '), notes, file };
  },
  write: (images, system, user, opts) => ai.write(images, system + mothers.character(motherNow(), { forScore: true }) + rulesInPlay(), user, opts),
  speak: (id, text, title) => {
    const s = sessions.get(id); if (!s?.ws || s.cut) return;
    const turn = ++s.turn, u = ++U;
    s.history.push({ role: 'assistant', content: text });
    transcript(s, 'ai', text, { u, ...voiceInfo(s.id), program: title });
    s.lastActivity = Date.now();
    say(s, text, turn, u);
  },
  voice: (id) => voiceOf(id),
  voices: () => ai.VOICES.map((v) => v.name),
  slots: () => MAX_PHONES,
  tone: (id, kind) => toneTo(sessions.get(id), kind),
  pcm: (id, pcm, label) => pcmTo(sessions.get(id), pcm, label),
  hush: (id) => hushPhone(sessions.get(id)),
  render: (text, voice) => renderSpeech(text, voice),
  music: (n, secs) => musicFor(n, secs),
  log: (type, data) => logEvent(type, data),
  changed: () => toControls({ type: 'score', ...scoreRunner.status(), lending: cameraLending.status(), sequence: seqStatus() }),
});
// Sequences played on the server, step after step (sequence-player.js).
var sequencePlayer = null;
function seqStatus() { return sequencePlayer ? sequencePlayer.status() : { playing: false }; }
function startStep(step) {   // one step of a sequence: start each score on its phones, with their roles, settings and voices
  const byScore = {};
  for (const [n, v] of Object.entries(step.phones || {})) if (v?.score) (byScore[v.score] ||= []).push([Number(n), v]);
  const problems = [];
  for (const [id, list] of Object.entries(byScore)) {
    const listed = scoreRunner.list().find((x) => x.id === id); if (!listed) { problems.push(`no score “${id}”`); continue; }
    const missing = list.filter(([n]) => { const s = sessions.get(n); return !s?.ws || (listed.roles ? listed.listens && s.waiting : !describingPhones().includes(n)); }).map(([n]) => n);
    if (missing.length) { problems.push(`${listed.title}: phone ${missing.join(', ')} ${listed.listens && listed.roles ? 'must be connected with its visit started' : 'is not connected'}`); continue; }
    for (const [n, v] of list) { if (v.voice && ai.VOICES.some((x) => x.name === v.voice)) settings.voices[n] = v.voice; const s = sessions.get(n); s.mode = 'off'; stopAi(s, 'automatic score started'); state(s); }
    try {
      if (listed.roles) scoreRunner.start(id, { ...list[0][1].params, __roles: Object.fromEntries(list.map(([n, v]) => [n, v.role])) }, list.map(([n]) => n));
      else for (const [n, v] of list) scoreRunner.start(id, v.params || {}, [n]);
    } catch (e) { problems.push(`${listed.title}: ${e.message}`); }
  }
  saveSettings(); for (const t of sessions.values()) state(t);
  if (problems.length) throw Error(problems.join('; '));
}
const { SequencePlayer } = require('./sequence-player');
sequencePlayer = new SequencePlayer({ scoreRunner, startStep, say: (id, text) => scoreRunner.h.speak(id, text, 'Sequence'), log: (t, d) => logEvent(t, d),
  changed: () => toControls({ type: 'score', ...scoreRunner.status(), lending: cameraLending.status(), sequence: seqStatus() }) });
// The model is asked for {"action","text","reason"}; if it answers in prose anyway, speak the prose
// rather than freezing the program.
function parseDecision(raw) {
  const body = String(raw || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  let d = null; try { d = JSON.parse(body); } catch { const m = body.match(/\{[\s\S]*\}/); if (m) try { d = JSON.parse(m[0]); } catch {} }
  if (d && ['resume', 'wait', 'respond'].includes(d.action) && (d.action !== 'respond' || String(d.text || '').trim())) return d;
  if (d) return null;
  if (!body || /^\[?\s*(silence|wait)\s*\]?$/i.test(body)) return { action: 'wait', reason: 'stayed quiet' };
  return { action: 'respond', text: body.slice(0, 600), reason: 'answered (free text)' };
}
// What the body-point detector can and cannot see: which way they face, whether hands are in view.
function bodyNotes(kp) {
  if (!Array.isArray(kp) || kp.length < 11) return '';
  const on = (i) => kp[i] && kp[i][2] >= 0.4, any = (...i) => i.some(on);
  const face = any(0, 1, 2), shoulders = any(5, 6), ears = any(3, 4);
  const facing = face ? 'facing the camera or turned partly towards it' : shoulders || ears ? 'facing away from the camera (back to it)' : 'facing unknown';
  const hands = any(9, 10) ? `${on(9) && on(10) ? 'both wrists' : 'one wrist'} visible` : 'wrists not visible';
  return `${facing}; ${hands}; ${any(7, 8) ? 'elbows visible' : 'elbows not visible'}`;
}
// What is around this participant from where they stand, how fresh the furniture positions are, and what has moved.
function roomNow(id) {
  const v = roomObserver.tracking.view(), plan = roomObserver.config.floorPlan, now = Date.now(); if (!plan) return '';
  if (v.running && cameraViews.moving(v.cameraId)) return ' The camera is moving; positions are temporarily unavailable.';
  let around = '';
  if (v.running && id != null) {
    const { me } = participantTrack(id, v, now);
    if (me?.floor && me.visible && me.confidence !== 'unsure' && now - me.lastSeenAt <= 2000) {
      const others = (v.tracks || []).filter((t) => t !== me && t.visible && t.floor && (t.binding || realPerson(t))).map((t) => ({ floor: t.floor, name: t.binding?.person?.name || (t.binding?.phone ? `the person on phone ${t.binding.phone}` : 'another person') }));
      around = relative(plan, me, { facing: me.visible ? world.facing(me, trackingCamera()) : null, others });
    }
  }
  const proposals = [
    ...(v.objects||[]).filter(o=>o.proposal&&o.binding).map(o=>o.binding.footprint),
    ...(v.finder?.objects||[]).filter(o=>o.proposal).map(o=>o.name)
  ];
  const observations=(v.finder?.objects||[]).filter(o=>o.observedEstimate).map(o=>{
    const p=o.observedEstimate.p;
    return o.name+' appears '+world.spot(o.name,p)+' (approximate floor estimate, uncertainty about '+o.observedEstimate.radiusM+' m)';
  });
  return around + world.note(now) + (observations.length ? ' Latest visual estimates: '+observations.join('; ')+'.' : '') + (proposals.length ? ' The camera thinks these may have moved (not confirmed, treat as a maybe): '+[...new Set(proposals)].join(', ')+'.' : '');
}
// For Live mode, which sees pictures itself: what floor tracking adds, never a claim about eyesight.
function liveTrackingNote(id) {
  const v = roomObserver.tracking.view(), now = Date.now();
  if (!v.running) return 'Floor-position tracking is off, so judge where they are from the pictures.';
  if (cameraViews.moving(v.cameraId)) return 'The tracking camera is turning; floor positions are paused.';
  const { me, how, count } = participantTrack(id, v, now);
  if (!me && count > 1) return `Floor tracking sees ${count} people and does not know which one is the participant.`;
  if (!me) return 'The floor-tracking camera does not see the participant right now; another view may.';
  const where = me.floor ? `${me.area && me.area !== 'unknown' ? me.area : 'in the room'} (x ${me.floor[0].toFixed(1)} m, y ${me.floor[1].toFixed(1)} m)` : 'position unknown';
  if (!me.visible) return `Floor tracking last placed them ${where}, ${Math.round((now - me.lastSeenAt) / 1000)} s ago.`;
  const sure = me.confidence === 'sure' ? `to about ${Math.round((me.radiusM || 0.2) * 100)} cm` : me.confidence === 'rough' ? 'roughly (name the area, not a spot)' : 'with an uncertain spot';
  return `Floor tracking (${how}): ${where}, placed ${sure}${me.activity?.label ? '; ' + me.activity.label : ''}.`;
}
function perceptionFor(id) {
  const v = roomObserver.tracking.view(), now = Date.now();
  if (!v.running) return 'TRACKING IS OFF: you cannot see the participant at all. Never state or guess where they are or what they are doing; if it matters, ask them.';
  if (cameraViews.moving(v.cameraId)) return 'The camera is turning right now, so you have no position for anyone. Do not guess; wait or ask.';
  const { me, how, count } = participantTrack(id, v, now);
  if (!me && count > 1) return `The camera sees ${count} people and none is assigned to this phone, so you do not know which one is the participant. Ask them where they are.`;
  const blind = roomObserver.coverage(v.cameraId)?.blindAreas || [];
  const blindNote = blind.length ? ` The camera cannot see well: ${blind.slice(0, 6).join(', ')}.` : '';
  if (!me) return 'YOU CANNOT SEE THEM: the camera is on but they are not in its picture right now.' + blindNote;
  const ago = Math.round((now - me.lastSeenAt) / 1000), cm = me.radiusM != null ? Math.round(me.radiusM * 100) : null;
  const where = me.floor ? `${me.area && me.area !== 'unknown' ? me.area : 'in the room'} (x ${me.floor[0].toFixed(1)} m, y ${me.floor[1].toFixed(1)} m)` : 'position unknown';
  if (!me.visible) return `YOU CANNOT SEE THEM right now (${how}); last seen ${ago} s ago ${where}.`;
  const pose = (me.activity?.label || 'activity unclear') + (bodyNotes(me.kp) ? ', ' + bodyNotes(me.kp) : '');
  const sure = me.confidence === 'sure' ? `you know where they are to about ${cm} cm` : me.confidence === 'rough' ? 'you know roughly where they are (name the area, not an exact spot)' : 'their exact spot is uncertain';
  return `YOU CAN SEE THEM (${how}): ${pose}, ${where}; ${sure}.`;
}
function programContext(id, context) {
  const s=sessions.get(id);
  const seen = perceptionFor(id) + roomNow(id);
  logEvent('perception', { id, scene: context.scene?.name || '', cue: context.cue?.id || '', text: seen });
  lastPerception.set(id, { at: Date.now(), cue: context.cue?.id || '', text: seen });
  return `${systemPrompt(s)}\nLIVE PERCEPTION (camera tracking, now): ${seen}\nYou are performing Mother program: ${context.program.title}.\nOverall score: ${context.program.description}\nYour role: ${context.role.name}. ${context.role.brief}\nScene: ${context.scene?.name || 'end'}. Current cue: ${context.cue?.text || ''}. Delivery: ${context.cue?.delivery || ''}\nOnly direct this participant. Never invent another participant's readiness. Respect the script's coordination cues. Stage instructions are private; speak only the words intended for the earpiece.`;
}
async function programSpeech(id,cue,context) {
  if (sessions.get(id)?.live) endLive([id], 'a program took over this phone');   // never two voices on one phone
  const s=sessions.get(id);if(!s)throw Error('Phone unavailable.');
  stopAi(s,'program cue',true); const turn=++s.turn;
  let text=cue.text;
  if(cue.adapt){s.thinking=true;state(s);text=await ai.think([{role:'system',content:programContext(id,context)},...s.history.slice(-20),{role:'user',content:`Deliver this passage, preserving its actions and essential meaning. You may adapt wording. Anything in the passage about where the participant is, what they are doing, or how sure you are is a placeholder: replace it with what LIVE PERCEPTION says. If LIVE PERCEPTION says you cannot see them, say that plainly and ask, instead of the placeholder. Return only spoken text: ${cue.text}`}]);}
  if(turn!==s.turn || s.waiting || !s.ws || s.edHold)throw Error('Cue interrupted.');
  text=String(text).trim().slice(0,6000); if(!text || /^\[?silence\]?$/i.test(text))throw Error('Mother returned no spoken passage. Repeat or advance this cue.');
  s.thinking=false;s.history.push({role:'assistant',content:text});
  const u=++U;transcript(s,'ai',text,{u,...voiceInfo(s.id)});
  return new Promise((resolve,reject)=>{s.programDone={resolve,reject};say(s,text,turn,u);});
}
programRunner=new ProgramRunner({
  ready:id=>{const s=sessions.get(id);return !!s?.ws && s.ws.readyState===1 && !s.waiting && !!s.audioReady && !s.hidden && !s.headsetDropped && s.headset!==false && !s.edHold;},
  visit:id=>sessions.get(id)?.visitToken,
  cancel:id=>{const s=sessions.get(id);if(s)stopAi(s,'program paused',true);},
  perform:programSpeech,
  converse:async(id,text,context)=>ai.think([{role:'system',content:programContext(id,context)+(LOOK.test(text)?`\nLOOKED JUST NOW (camera close-up, for "${text}"): ${await lookAt(id,text)}`:'')+`\nThis is a bounded conversation (${context.exchanges+1} of ${context.cue.turns}). Respond briefly within the cue's subject. On the final exchange, finish naturally so the script can continue. Return spoken words only.`},...sessions.get(id).history.slice(-20)]),
  decide:async(id,text,context)=>{
    const silenceRules='\nThe participant spoke during a timed pause in the score. Return ONLY JSON: {"action":"resume"|"wait"|"respond","text":"optional spoken response","reason":"short desk explanation"}. resume = they are done or ready: move on to the next cue now. respond = they asked something, sound unsure, or think you cannot hear them: answer in one short sentence (acknowledge you hear them), then the pause continues. wait = nothing needs saying.';
    const looked=!context.director&&LOOK.test(text)?`\nLOOKED JUST NOW (camera close-up, for "${text}"): ${await lookAt(id,text)}`:'';
    const raw=await ai.think([{role:'system',content:programContext(id,context)+looked+'\nIf the participant asks you a question, choose respond and answer it truthfully from LIVE PERCEPTION and LOOKED JUST NOW (if present); never ignore a question.'+(context.duringSilence?silenceRules:'\nAfter an interruption choose when to return. Return ONLY JSON: {"action":"resume"|"wait"|"respond","text":"optional spoken response","reason":"short desk explanation"}. Resume repeats the current cue from its beginning. Respond asks or answers briefly then waits for the participant. Wait silently awaits their reply. After two exchanges prefer resume. Do not direct any other role.')},...sessions.get(id).history.slice(-20),{role:'user',content:`${context.director?'Controller intervention':'Participant reply'}: ${text}`}],{json:true});
    const decision=parseDecision(raw);
    if(!decision)throw Error('Mother could not decide how to return. Choose Repeat cue or Continue cue at the desk.');
    return {action:decision.action,text:String(decision.text || '').slice(0,2000),reason:String(decision.reason || '').slice(0,300)};
  },
  event:(type,data)=>logEvent(type,data),change:run=>toControls({type:'program',run})
});
programRunner.configure(session.program || null);
// One-step Run: see run-launcher.js.
const { Launcher } = require('./run-launcher');
const phoneProblem = (s) => !s.audioReady ? 'enable audio on the phone' : (s.headset === false || s.headsetDropped) ? 'connect the earpiece' : s.hidden ? 'bring Mother to the front on the phone' : s.edHold ? 'held by the desk' : '';
const launcher = new Launcher({
  standby: STANDBY, maxPhones: () => MAX_PHONES, program: (id) => programStore.get(id), runner: programRunner,
  phones: () => Array.from({ length: MAX_PHONES }, (_, i) => {
    const s = sessions.get(i + 1), connected = !!s?.ws && s.ws.readyState === 1;
    return { id: i + 1, connected, waiting: !!s?.waiting, ready: connected && programRunner.h.ready(i + 1), problem: s && connected ? phoneProblem(s) : '' };
  }),
  select: (sel) => { endLive(Object.values(sel.assignments), 'a program took over this phone'); session.program = sel; saveSession(); programRunner.configure(sel); },
  remember: (sel, pending) => { session.program = sel; session.autoRun = pending; saveSession(); programRunner.configure(sel); },
  beginVisit: (id) => { const s = sessions.get(id); if (s?.ws && s.waiting) beginParticipant(s, '', null); },
  startRecording: () => { toControls({ type: 'sessionStarting' }); setTimeout(() => shutdown('record'), 400); },
  rememberPlay: (phone) => { session.program = null; session.autoRun = { at: Date.now(), play: true, phone }; saveSession(); programRunner.configure(null); },
  startPlay: async (phone) => {
    const s = sessions.get(phone); if (!s) return;
    if (session.program) { session.program = null; saveSession(); programRunner.configure(null); }   // a selected score would keep Mother quiet
    s.play = true; s.mode = 'auto'; state(s);
    if (!s.ws || s.waiting || s.live) return;
    if (liveAvailable()) { startLive(s); return; }
    s.history.push({ role: 'user', content: '[Play has started. Greet them in one or two short sentences, say where you think they are (from LIVE PERCEPTION, honestly), and invite them to move around, do things, and ask what you can see.]' });
    aiTurn(s);
  },
  // A program that talks about where people are needs to see them: switch on tracking with the run.
  startTracking: () => {
    if (!pose.ready || pose.on) return;
    const cam = roomObserver.config.defaultCameraId || cameras.find((c) => /^rtsp:/.test(c.main || ''))?.id;
    try { if (cam) pose.start(cam); } catch (e) { console.log('  run: tracking not started — ' + e.message); }
  },
  log: (t) => console.log('  ' + t),
});
if (!STANDBY && prepared?.autoRun && Date.now() - prepared.autoRun.at < 10 * 60 * 1000) { if (prepared.autoRun.play) launcher.resumePlay(prepared.autoRun.phone); else launcher.resume(session.program); }
setInterval(() => launcher.tick(), 1000);
setInterval(()=>programRunner.tick(),50);

// plays queued AI audio to the phone in real time (a little ahead, so the phone never runs dry)
const FRAME = RATE * 0.02 * 2;
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (!s.speaking) continue;
    if (!s.playT0) {
      if (s.pending.length < RATE * preRollFor(s) * 2 && !s.ttsDone) continue;   // enough made to play to the end without gaps
      s.playT0 = now; s.playSent = 0;
      if (!s.playStarted) { s.playStarted = true; logEvent('play_start', { id: s.id, u: s.playU }); if (s.replyT?.audio) { replySpeed.record(s, s.replyT); s.replyT = null; } }
    }
    let lead = s.playSent / RATE - (now - s.playT0) / 1000;
    if (lead < 0 && s.pending.length) { s.playT0 = now - (s.playSent / RATE) * 1000; lead = 0; }
    // How far ahead to send: phones that buffer get 0.8 s, which rides out network jitter; older apps drop anything past 0.4 s.
    while (lead < (s.jitterBuffer ? 0.3 : 0.25) && s.pending.length >= (s.ttsDone ? 1 : FRAME)) {   // ahead of playback: little, so nothing queues up on the phone
      const chunk = s.pending.subarray(0, FRAME); s.pending = s.pending.subarray(chunk.length);
      if (s.ws && s.ws.readyState === 1) s.ws.send(chunk);
      track(`phone${s.id}-heard`).write(chunk); listen.heard(s.id, chunk);
      track(`phone${s.id}-ai`).write(chunk);
      s.playSent += chunk.length / 2; lead = s.playSent / RATE - (now - s.playT0) / 1000;
    }
    if (s.ttsDone && !s.pending.length && lead <= 0) {
      s.speaking = false; s.playT0 = 0; s.vad.strict = false; s.lastActivity = now; state(s);
      if (s.playStarted) logEvent('play_end', { id: s.id, u: s.playU });
      s.playStarted = false;
      if(s.programDone){const pending=s.programDone;s.programDone=null;pending.resolve();}
      if (s.again && s.mode === 'auto' && !s.edHold) setTimeout(() => aiTurn(s), 300);
    }
  }
}, 20);

// keeps the AI directing when nothing is happening
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (programRunner?.manages(s.id) || !s.ws || s.hidden || s.headsetDropped || s.waiting || s.mode !== 'auto' || s.speaking || s.thinking || s.edHold || s.vad.speaking) continue;
    if (now - s.lastActivity > IDLE_SECS * 1000) {
      s.lastActivity = now;
      s.history.push({ role: 'user', content: `[No reply from the participant for ${IDLE_SECS} seconds. Continue directing.]` });
      aiTurn(s);
    }
  }
}, 1000);

// camera status to the control room
setInterval(() => toControls({ type: 'cameras', list: cameras.map((c) => c.status()) }), 2000);
if (roomMics) setInterval(() => toControls({ type: 'room', room: roomMics.status() }), 250);

// ---------- human director talk ----------
// Speaks text word-for-word in the phone's chosen AI voice (typed lines, and the director's speech in "AI voice" mode).
function speakAs(t, text, who) {
  if (t?.live) { t.live.say(text); transcript(t, who, text, { live: true }); return; }
  if (!t || !t.ws) return;
  stopAi(t, 'director ' + who);
  const turn = ++t.turn;
  t.history.push({ role: 'assistant', content: text + ' [these words came from the human director and were spoken in your voice]' });
  const u = ++U;
  transcript(t, who, text, { u, ...voiceInfo(t.id) });
  t.lastActivity = Date.now();
  say(t, text, turn, u);
}

// One hold-to-talk per desk connection, so two directors can talk at once, and one hold can cover several phones
// (keys 2 and 3 held together). A phone stays held while any director is talking to it.
const talks = new Map();   // desk connection -> its talk
const heldByDesk = (id) => [...talks.values()].some((t) => t.targets.has(id));
function addTargets(t, wanted) {
  for (const s of sessions.values()) {
    if (!s.ws || t.targets.has(s.id) || !(wanted.includes(0) || wanted.includes(s.id))) continue;
    t.targets.add(s.id); t.visits.set(s.id, s.visitToken); stopAi(s, 'human director cut in'); t.programTokens.set(s.id,programRunner.token(s.id)); s.edHold = true; state(s);
  }
}
function talkStart(target, as, owner) {
  const list = Array.isArray(target) ? target : [target], room = list.includes('room');   // 'room': the room speaker
  const wanted = [...new Set(list.filter((n) => Number.isInteger(n) && n >= 0 && n <= MAX_PHONES))];
  if (!wanted.length && !room) return;
  as = as === 'voice' ? 'voice' : 'own';
  const cur = talks.get(owner);
  if (cur && cur.as === as) { cur.wanted = [...new Set([...cur.wanted, ...wanted])]; addTargets(cur, cur.wanted); if (room && !cur.room) roomJoin(cur); return; }   // another key joined the hold
  if (cur) talkStop(owner);
  const t = { owner, wanted, targets: new Set(), visits: new Map(), programTokens:new Map(), pcm: [], as, t0: Date.now(), room: false };
  talks.set(owner, t); addTargets(t, wanted); if (room) roomJoin(t);
  if (as === 'voice') warmVoice();   // the voice service is slow on its first line after a quiet spell: wake it while they talk
}
// The room speaker joins a hold: live, it plays the director's voice as it comes; in AI voice, it speaks the words after.
function roomJoin(t) {
  t.room = true;
  if (t.as === 'own') { try { t.roomLive = roomSpeaker.live(RATE); } catch (e) { send(t.owner, { type: 'error', text: e.message }); } }
}
// Speak a throwaway word, unheard, so the next real line starts in ~0.1 s instead of ~1 s. At most every 20 s.
let warmedAt = 0;
function warmVoice() { if (Date.now() - warmedAt < 20000) return; warmedAt = Date.now(); ai.speak('Hm.', () => {}, null, ai.voiceUrl(ai.VOICES[0].name)).catch(() => {}); }
// AI voice, transcribed while the director is still talking: the audio is cut at natural pauses and each finished
// phrase goes off to be transcribed at once, so on release only the last phrase is left to wait for.
const PHRASE_PAUSE = 0.35, PHRASE_MIN = 0.8;   // seconds of quiet that end a phrase; shortest phrase worth sending alone
function phraseCut(t, pcm) {
  const n = pcm.length >> 1; if (!n) return;
  let sum = 0; for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2); sum += v * v; }
  const rms = Math.sqrt(sum / n), secs = n / RATE;
  t.floor = t.floor == null || rms < t.floor ? rms : t.floor + (rms - t.floor) * 0.01;   // background level: drops at once, rises slowly
  const loud = rms > Math.max(400, t.floor * 3);
  t.segStart ??= 0; t.parts ??= []; t.segSpeech ??= 0; t.quiet ??= 0;
  if (loud) { t.segSpeech += secs; t.quiet = 0; } else t.quiet += secs;
  const end = t.pcm.length;
  if (t.quiet >= PHRASE_PAUSE && t.segSpeech >= PHRASE_MIN) {
    const audio = Buffer.concat(t.pcm.slice(t.segStart, end));
    t.parts.push(ai.transcribe(audio).then((x) => x.trim()));
    t.segStart = end; t.segSpeech = 0;
  }
}
async function talkText(t) {
  const rest = Buffer.concat(t.pcm.slice(t.segStart || 0));
  const parts = [...(t.parts || [])];
  if (rest.length / 2 / RATE > 0.25 && (t.segSpeech || 0) > 0.1 || !parts.length) parts.push(ai.transcribe(rest).then((x) => x.trim()));
  try { return (await Promise.all(parts)).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(); }
  catch (e) { return (await ai.transcribe(Buffer.concat(t.pcm))).trim(); }   // a phrase failed: fall back to the whole clip
}
async function talkStop(owner) {
  const t = talks.get(owner); if (!t) return;
  talks.delete(owner); t.t1 = Date.now();
  if (t.roomLive) { t.roomLive.end(); t.roomLive = null; }
  for (const id of t.targets) { const s = sessions.get(id); if (s) { s.edHold = heldByDesk(id); s.lastActivity = Date.now(); state(s); } }
  // The director always hears back what happened: a silent desk reads as a broken button.
  const tell = (text) => send(t.owner, { type: 'error', text });
  const note = (id, text) => toControls({ type: 'transcript', id, who: 'note', text });
  if (!t.targets.size && !t.room) return tell(t.wanted.includes(0) ? 'No phone is connected, so nobody heard that.' : `Phone ${t.wanted.join(' and ')} ${t.wanted.length > 1 ? 'are' : 'is'} not connected, so nobody heard that.`);
  if (t.as !== 'voice') { if (!t.pcm.length) tell('No sound reached the server from the desk microphone.'); }
  else if (!t.pcm.length) return tell('No sound reached the server: check the desk microphone is on (Enable audio).');
  else if (t.t1 - t.t0 < 400) return tell('Hold the button while you speak, and let go when you have finished.');
  let text = '';
  if (t.pcm.length) {
    try { text = await talkText(t); }
    catch (e) { console.error('  director transcription: ' + e.message); return tell(`Could not turn your speech into text (${e.message.slice(0, 80)}). Try again, or type the line.`); }
  }
  if (!text && t.room && t.as !== 'voice' && t.pcm.length) { roomTranscript('director, own voice live', '(no words recognised; the sound is in room-speaker.wav)'); logWho('speaker_live', { ...deskWho(t.owner), text: '', start: at(t.t0), end: at(t.t1) }); }
  if (!text) return t.as === 'voice' ? tell('Heard no words. Hold the button, speak, then let go.') : undefined;
  if (t.room && t.as !== 'voice') { roomTranscript('director, own voice live', text); logWho('speaker_live', { ...deskWho(t.owner), text, start: at(t.t0), end: at(t.t1) }); }
  if (t.room && t.as === 'voice') { try { roomSay(text, 'voiced', deskWho(t.owner)); } catch (e) { tell(e.message); } }
  for (const id of t.targets) {
    const s = sessions.get(id);
    // Talking in the AI voice to a waiting phone during a recorded session starts its visit, so the words go through.
    // Before Start session (rehearsal), the AI voice still speaks the words, like a typed line: nothing is recorded and no visit starts.
    if (s && s.waiting && t.as === 'voice' && STANDBY && s.visitToken === t.visits.get(id)) { speakAs(s, text, 'voiced'); note(id, 'Rehearsal: spoken in the AI voice, nothing is being recorded.'); continue; }
    const started = s && s.waiting && t.as === 'voice' && s.visitToken === t.visits.get(id) && beginParticipant(s, '', null, { quiet: true }) !== false && !s.waiting;
    if (!s || (!started && s.visitToken !== t.visits.get(id))) { note(id, `Not passed on (the visit changed while you were talking): “${text}”`); continue; }
    if (s.waiting) { if (t.as === 'voice') note(id, `Not passed on (nothing is being recorded yet; press Start session first): “${text}”`); continue; }
    if(programRunner.manages(id) && programRunner.token(id)!==t.programTokens.get(id))continue;
    if (t.as === 'voice') {
      if(programRunner.manages(id) && programRunner.status==='running'){
        const role=programRunner.roles.find(r=>r.phone===id);
        const token=programRunner.token(id);
        programSpeech(id,{type:'speak',text,adapt:false},{...programRunner.current(role),program:programRunner.selection.snapshot})
          .then(()=>{if(programRunner.token(id)===token)return programRunner.reply(id,text,true);})
          .catch(e=>{if(programRunner.token(id)===token)programRunner.hold(id,e.message);});
      } else speakAs(s, text, 'voiced');
      continue;
    }
    transcript(s, 'director', text, { start: at(t.t0), end: at(t.t1) });
    s.history.push({ role: 'user', content: `[The human director spoke to the participant directly: "${text}"]` });
    if(programRunner.manages(id))programRunner.reply(id,text,true);
  }
}

// ---------- websocket ----------
const wss = new WebSocketServer({ noServer: true, path: '/ws' });
const signupWss = new WebSocketServer({ noServer: true, maxPayload: 1e6 });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/ws') return wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  if (u.pathname === '/signup/voice') return signupWss.handleUpgrade(req, socket, head, (ws) => signupVoice.attach(ws, signups.byToken(u.searchParams.get('t'))));
  socket.destroy();
});
// Who is using Mother from outside the studio, for the desk; privacy mode closes all of them at once.
function remotePeople() {
  return [...wss.clients].filter((c) => c.remote && c.readyState === 1 && controls.has(c)).map((c) => ({ name: c.who?.name || 'Desk link (no login)', email: c.who?.email || '', owner: !!c.owner, since: c.since }));
}
// The studio's own desk and an owner (from anywhere) may switch privacy mode.
function accessState(ws) {
  const manage = !ws.remote || !!ws.owner, here = new Set(remotePeople().map((p) => p.email).filter(Boolean)), v = access.view();
  return { type: 'access', ...v, users: manage ? v.users.map((u) => ({ ...u, online: here.has(u.email) })) : [], local: !ws.remote, canPrivacy: manage, canManage: manage, me: ws.who?.email || '', people: remotePeople() };
}
// Team: add, remove, change role, disconnect for a while, require logins. Shared by the Team page (HTTP) and
// the desk. Removing or disconnecting someone closes their desk at once. Returns an error message or ''.
function teamAction(m, by) {
  try {
    const close = (email, why) => { for (const c of wss.clients) if (c.who?.email === email) c.close(4003, why); };
    if (m.op === 'add') { const u = access.addUser(m); if (m.welcome !== false && MAIL.user && MAIL.pass) sendWelcome(u.email, by); }
    else if (m.op === 'welcome') sendWelcome(String(m.email || '').trim().toLowerCase(), by);
    else if (m.op === 'welcomeText') { const t = String(m.text || '').trim(); if (!t || t === mailer.DEFAULT_WELCOME.trim()) fs.rmSync(WELCOME_FILE, { force: true }); else fs.writeFileSync(WELCOME_FILE, t.slice(0, 8000) + '\n'); }
    else if (m.op === 'remove') close(access.removeUser(m.email).email, 'not-listed');
    else if (m.op === 'kick') close(access.kick(m.email).email, 'kicked');
    else if (m.op === 'unkick') access.unkick(m.email);
    else if (m.op === 'role') { const u = access.setRole(m.email, m.role); for (const c of wss.clients) if (c.who?.email === u.email) { c.owner = u.role === 'owner'; c.who.owner = c.owner; if (access.privacy && !c.owner) c.close(4003, 'private'); } }
    else if (m.op === 'name') access.setName(m.email, m.name);
    else if (m.op === 'requireLogin') { access.setRequireLogin(m.on); if (m.on) for (const c of wss.clients) if (c.remote && !c.who && (c.role === 'control' || c.role === 'monitor')) c.close(4003, 'login'); }   // old key links stop working
    else if (m.op === 'privacy') access.setPrivacy(!!m.on);
    else return 'Choose a team action.';
    logEvent('team', { op: m.op, email: m.email || '', role: m.role || '', on: m.on, by });
    return '';
  } catch (e) { return e.message; } finally { accessChanged(); }
}
function teamView() {
  const here = new Set(remotePeople().map((p) => p.email).filter(Boolean)), v = access.view();
  return { users: v.users.map((u) => ({ ...u, online: here.has(u.email), kickedUntil: access.kickedUntil(u.email) || null, welcome: welcomeState.get(u.email) || null })), requireLogin: v.requireLogin, privacy: v.privacy, configured: v.configured,
    mail: { configured: !!(MAIL.user && MAIL.pass), from: MAIL.user, link: DIRECTOR_URL, text: welcomeTemplate(), defaultText: mailer.DEFAULT_WELCOME } };
}
function managePeople(ws, m) {
  if (ws.remote && !ws.owner) return send(ws, { type: 'error', text: 'Only the studio or an owner can manage people.' });
  const error = teamAction(m, ws.who?.email || 'studio'); if (error) send(ws, { type: 'error', text: error });
}
function accessChanged() { for (const c of controls) send(c, accessState(c)); }
access.onPrivacy = (on) => {
  if (on) {
    for (const c of wss.clients) if (c.remote && !c.owner) c.close(4003, 'private');   // owners stay
    for (const [r, owner] of remoteStreams) if (!owner) { r.destroy(); remoteStreams.delete(r); }
  }
  logEvent('privacy', { on });
  console.log(`  privacy mode ${on ? 'ON: everyone outside the studio is shut out' : 'off'}`);
  accessChanged();
};
const freeId = (w) => {
  if (w && (!Number.isInteger(w) || w < 1 || w > MAX_PHONES)) return 0;
  const busy = (i) => sessions.get(i)?.ws;
  if (w >= 1 && w <= MAX_PHONES && !busy(w)) return w;
  if (w >= 1 && w <= MAX_PHONES) { const old = sessions.get(w).ws; old.close(4000, 'replaced'); return w; }   // a dedicated phone reclaims its slot
  for (let i = 1; i <= MAX_PHONES; i++) if (!busy(i)) return i;
  return 0;
};

wss.on('connection', (ws, req) => {
  // Protocol errors can arrive before authentication (including in the upgrade's first frame).
  ws.on('error', (err) => { console.error('  ! WebSocket error: ' + err.message); ws.terminate(); });
  const u = new URL(req.url, 'http://x');
  const role = u.searchParams.get('role'), key = u.searchParams.get('k');
  // heardAt: the last time anything (data or a pong) arrived from this device, so a drop can say whether
  // the phone had gone quiet (its network) or the server could not get its audio out (sentQueue).
  ws.isAlive = true; ws.heardAt = Date.now(); ws.on('pong', () => { ws.isAlive = true; ws.heardAt = Date.now(); });
  ws.on('message', () => { ws.heardAt = Date.now(); });

  const who = access.check(req);
  // Privacy mode shuts out outsiders, not the studio's own phones: the Mother app (only it sends a device id)
  // with the phone key still connects through the public address. Desks and browser pages stay blocked.
  const studioPhone = role === 'phone' && key === PHONE_KEY && !!u.searchParams.get('did');
  if (who.blocked && !(who.blocked === 'private' && studioPhone)) { ws.close(4003, who.blocked); return; }
  ws.remote = !!who.remote; ws.role = role; ws.owner = !!who.owner; ws.who = who.director ? { email: who.email, name: who.name, owner: !!who.owner } : null; ws.since = Date.now();
  const keyed = !who.needsLogin;
  if (role === 'control' && (who.director || (keyed && key === CONTROL_KEY))) {
    controls.add(ws);
    logWho('desk_join', { ...deskWho(ws), remote: !!ws.remote, desks: controls.size });
    send(ws, soundsView());
    if (who.director) access.seen(who.email);
    accessChanged();
    send(ws, { type: 'phonesChanged', maxPhones: MAX_PHONES });
    send(ws,{type:'program',run:programRunner.view()});
    send(ws, { type: 'participants', list: list() });
    send(ws, { type: 'people', list: people });
    send(ws, { type: 'registry', list: recentRegs() });
    send(ws, { type: 'session', title: session.title, notes: session.notes || '', documents: session.documents || [] });
    for (const s of sessions.values()) if (s.ws) state(s);
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(data);
        if (buf.length < 4 || buf.length % 2) return;
        const pcm = buf.subarray(2), talk = talks.get(ws);   // the first two bytes name a target; this desk's talk decides
        if (!talk) return;
        talk.pcm.push(pcm);
        if (talk.as === 'voice') phraseCut(talk, pcm);   // AI voice: transcribe each finished phrase while they're still talking
        track('director-mic').write(pcm);
        if (talk.roomLive) talk.roomLive.write(pcm);
        if (talk.as === 'voice') return;   // AI-voice mode: they hear it after transcription, in the AI voice
        for (const id of talk.targets) {
          const s = sessions.get(id);
          if (!s || s.visitToken !== talk.visits.get(id)) continue;
          if (s.ws && s.ws.readyState === 1) s.ws.send(pcm);
          track(`phone${id}-heard`).write(pcm); listen.heard(id, pcm);
        }
        return;
      }
      let m; try { m = JSON.parse(data); } catch { return; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) return;
      logDeskCommand(ws, m);
      const s = sessions.get(m.id);
      if (m.type === 'talk') { logEvent(m.on ? 'talk_start' : 'talk_stop', { target: m.target, as: m.as }); if (m.on) talkStart(m.target, m.as, ws); else talkStop(ws); }
      if (m.type === 'endSession' && !STANDBY) { toControls({ type: 'sessionEnding' }); shutdown(true); }
      if (m.type === 'startSession' && STANDBY) { toControls({ type: 'sessionStarting' }); shutdown('record'); }
      if (m.type === 'mode' && s && s.cut && m.mode === 'auto') { send(ws, { type: 'error', id: s.id, text: `${s.name || 'Phone ' + s.id} said cut. Clear the cut first (after checking on them).` }); }
      else if (m.type === 'mode' && s) { s.mode = m.mode === 'auto' ? 'auto' : 'off'; if (s.mode === 'off') stopAi(s, 'AI switched off'); s.lastActivity = Date.now(); logEvent('mode', { id: s.id, mode: s.mode }); state(s); toControls({ type: 'participants', list: list() });
        if (s.mode === 'auto' && s.waiting && s.ws && !STANDBY) beginParticipant(s, '', null); }   // AI on for a waiting phone: start its visit
      if(m.type==='nudge' && s && programRunner.manages(s.id)){try{programRunner.next(s.id);}catch(e){send(ws,{type:'error',id:0,text:e.message});}return;}
      if (m.type === 'nudge' && s?.ws && s.waiting && !STANDBY) beginParticipant(s, '', null);   // starts the visit; Mother opens it
      else if (m.type === 'nudge' && s && !s.waiting) { s.history.push({ role: 'user', content: '[Give the next direction now.]' }); logEvent('nudge', { id: s.id }); if (s.mode !== 'auto') { s.mode = 'auto'; state(s); } aiTurn(s); }
      if (m.type === 'end' && s) endParticipant(s, 'ended by director');
      if (m.type === 'safetyClear' && s) clearCut(s, deskWho(ws)?.who || 'desk');
      if (m.type === 'safetyCut' && s) cutPhone(s, '(from the desk)', deskWho(ws)?.who || 'desk');
      if (m.type === 'voice') {   // id 0 = every phone. Any of voice / emotion / pitch / speed.
        const ids = m.id ? [m.id] : Array.from({ length: MAX_PHONES }, (_, i) => i + 1);
        for (const id of ids) {
          if (m.voice && ai.VOICES.some((v) => v.name === m.voice)) settings.voices[id] = m.voice;
          const st = { ...styleOf(id) };
          if (m.emotion) st.emotion = String(m.emotion);
          if (m.pitch != null) st.pitch = Math.max(-8, Math.min(8, Number(m.pitch) || 0));
          if (m.speed != null) st.speed = Math.max(0.6, Math.min(1.6, Number(m.speed) || 1));
          settings.styles[id] = st;
        }
        saveSettings(); logEvent('voice', { id: m.id || 'all', voice: m.voice, emotion: m.emotion, pitch: m.pitch, speed: m.speed });
        for (const t of sessions.values()) state(t);
      }
      if (m.type === 'micSource' && s) {   // which mic the participant is heard through: their earbuds (call mode) or the phone
        settings.earbudMic = { ...(settings.earbudMic || {}), [s.id]: !!m.earbuds }; saveSettings();
        send(s.ws, { type: 'micSource', earbuds: !!m.earbuds });
        logWho('mic_source', { ...deskWho(ws), phone: s.id, mic: m.earbuds ? 'earbuds' : 'phone' }); state(s);
      }
      if (m.type === 'speak' && m.text) {   // typed by the director, spoken word for word in the AI's voice
        const text = String(m.text).trim().slice(0, 600);
        if (m.room) { try { roomSay(text, 'typed', deskWho(ws)); } catch (e) { send(ws, { type: 'error', text: e.message }); } }   // to: 'room' or 'both'
        if (m.phones !== false) for (const t of (m.id ? [sessions.get(m.id)] : [...sessions.values()])) speakAs(t, text, 'typed');
      }
      // Privacy mode is switched from inside the studio or by an owner (who stays connected through it).
      if (m.type === 'privacy') { if (ws.remote && !ws.owner) send(ws, { type: 'error', text: 'Only the studio or an owner can switch privacy mode.' }); else access.setPrivacy(!!m.on); }
      if (m.type === 'people') managePeople(ws, m);
      if (m.type === 'mark') { logEvent('mark', { text: String(m.text || 'Mark').slice(0, 200) }); toControls({ type: 'marked', t: clock(), text: m.text || 'Mark' }); }
      if (m.type === 'instruct' && s && m.text && !s.waiting) {
        logEvent('instruct', { id: s.id, text: m.text });
        toControls({ type: 'transcript', id: s.id, who: 'note', text: '→ AI: ' + m.text, t: clock() });
        transcriptFile.write(`[${clock()}] #${s.id} PRIVATE NOTE TO AI: ${m.text}\n`);
        s.history.push({ role: 'user', content: `[Private instruction from the human director — the participant did not hear this. Act on it now, in your own words: ${m.text}]` });
        if (s.mode !== 'auto') { s.mode = 'auto'; state(s); }
        stopAi(s, 'new instruction'); aiTurn(s);
      }
      if (m.type === 'sessionMeta') {
        updateSessionMeta(m);
      }
      if (m.type === 'personSave') { const x = upsertPerson(m); send(ws, { type: 'personSaved', pid: x.pid, ref: m.ref }); }
      if (m.type === 'personDelete') {
        const x = personBy(m.pid);
        if (x && !x.visits.length && x.registered) {   // added by mistake: take them off, and the copies of their photo and consent
          try {
            unlinkPerson(SESSION_DIR, x.pid);
            const dir = path.join(SESSION_DIR, 'documents', `${safeName(x.name || 'person').replace(/ /g, '_')}_${x.pid}`);
            if (x.photo && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
            toControls({ type: 'people', list: people });
          } catch (e) { send(ws, { type: 'error', id: 0, text: e.message }); }
        } else if (x && !x.visits.length && !x.files.length) { people = people.filter((y) => y !== x); savePeople(); }
      }
      if (m.type === 'arrivalAdd' || m.type === 'arrivalStart') {   // someone who registered at the welcome station
        try {
          const t = m.type === 'arrivalStart' && sessions.get(Number(m.phone));
          if (m.type === 'arrivalStart' && !(t && t.ws)) throw new Error('That phone isn\'t connected.');
          const x = linkPerson(SESSION_DIR, m.pid, -1, STANDBY ? 'added to the next session' : t ? 'on phone ' + t.id : 'added in the control room');
          if (m.type === 'arrivalAdd' && m.phone) upsertPerson({ pid: x.pid, next: m.phone });
          if (t) beginParticipant(t, x.name, x.pid);
        } catch (e) { send(ws, { type: 'error', id: Number(m.phone) || 0, text: e.message }); }
      }
      if (m.type === 'linkRegistration') {   // a walk-in's card in this session → their registration (merges their phone visit)
        try {
          const old = personBy(m.pid);
          const vi = session.participants.findIndex((v) => v.pid === m.pid);
          if (vi >= 0) linkPerson(SESSION_DIR, m.rid, vi, 'linked in the control room');
          else {
            linkPerson(SESSION_DIR, m.rid, -1, STANDBY ? 'added to the next session' : 'linked in the control room');
            if (old && !old.visits.length && !old.registered && old.pid !== m.rid) {
              const x = personBy(m.rid);
              if (old.notes && !x.notes.includes(old.notes)) x.notes = [x.notes, old.notes].filter(Boolean).join('\n');
              for (const f of old.files) if (!x.files.find((y) => y.file === f.file)) x.files.push(f);
              people = people.filter((y) => y !== old); savePeople();
            }
          }
        } catch (e) { send(ws, { type: 'error', id: 0, text: e.message }); }
      }
      if (m.type === 'personStart') {   // start someone on a phone from here, instead of the phone's own screen
        const x = personBy(m.pid), t = sessions.get(Number(m.phone));
        if (x && t && t.ws) {
          beginParticipant(t, x.name, x.pid);   // takes the phone past its start screen
        } else send(ws, { type: 'error', id: Number(m.phone) || 0, text: 'That phone isn\'t connected.' });
      }
      if (m.type === 'visitStart') {   // start a visit on a waiting phone with nobody queued for it (practice, walk-ins)
        const t = sessions.get(Number(m.phone));
        if (!t?.ws) send(ws, { type: 'error', id: Number(m.phone) || 0, text: 'That phone isn\'t connected.' });
        else if (t.waiting) beginParticipant(t, '', null);
      }
      if (m.type === 'getBrief') { let b = ''; try { b = fs.readFileSync(BRIEF_FILE, 'utf8'); } catch {} send(ws, { type: 'brief', text: b }); }
      if (m.type === 'saveBrief' && typeof m.text === 'string') {
        saveBriefText(m.text);
      }
    });
    ws.on('close', () => { controls.delete(ws); talkStop(ws); if (ws.who) access.seen(ws.who.email, { force: true }); if (ws.remote) accessChanged(); logWho('desk_leave', { ...deskWho(ws), minutes: Math.round((Date.now() - ws.since) / 60000), desks: controls.size }); });
    return;
  }

  if (role === 'monitor' && (who.director || (keyed && (key === MONITOR_KEY || key === CONTROL_KEY)))) {
    monitors.add(ws);
    send(ws, { type: 'cameras', list: cameras.map((c) => c.status()) });
    send(ws, { type: 'participants', list: list() });
    send(ws, { type: 'session', title: session.title });
    ws.on('close', () => monitors.delete(ws));
    return;
  }
  if (role === 'phone' && key === PHONE_KEY) {
    const id = freeId(Number(u.searchParams.get('device') || u.searchParams.get('id')));
    if (!id) { send(ws, { type: 'full' }); return ws.close(); }
    let s = sessions.get(id);
    if (!s) { s = new Session(id); sessions.set(id, s); }
    s.ws = ws; s.hidden = false; s.audioReady = false; s.jitterBuffer = false;
    send(ws, { type: 'welcome', id, waiting: s.waiting, name: s.name, ...(settings.earbudMic && id in settings.earbudMic ? { earbudMic: !!settings.earbudMic[id] } : {}) });
    logEvent('phone_connected', { id });
    const since = Date.now(), via = req.headers['cf-connecting-ip'] ? 'internet link' : 'local network';
    console.log(`  phone ${id} connected (${via})`);
    connLog.push(diag('phone_connected', { phone: id, via })); if (connLog.length > 200) connLog.shift();
    ws.on('close', (code) => {
      const secs = Math.round((Date.now() - since) / 1000);
      const why = ws.disconnectReason || (code === 1006 ? 'connection lost' : code === 1012 ? 'server restarting' :
        code === 4000 ? 'slot replaced' : code === 1001 ? 'page closed or backgrounded' : 'code ' + code);
      console.log(`  phone ${id} disconnected after ${secs} s (${why})`);
      const quietS = Math.round((Date.now() - ws.heardAt) / 1000), queuedKB = Math.round((ws.bufferedAmount || 0) / 1024);
      if (quietS >= 5 || queuedKB) console.log(`  phone ${id} had been silent ${quietS} s${queuedKB ? `, ${queuedKB} KB still waiting to go out` : ''}`);
      connLog.push(diag('phone_disconnected', { phone: id, secs, why, quietS, queuedKB, lastTelemetry: phoneTelemetry.get(id) || null })); if (connLog.length > 200) connLog.shift();
    });
    toControls({ type: 'participants', list: list() });
    ws.on('message', (data, isBinary) => {
      if (s.ws !== ws) return;   // ignore frames from a phone whose slot has been replaced
      if (isBinary) {
        const pcm = Buffer.from(data);
        if (pcm.length && pcm.length % 2 === 0 && !s.audioReady) { s.audioReady = true; state(s); }
        // The desk starts/ends each visit. A connected phone alone does not enable its microphone feed.
        if (STANDBY || s.waiting || !pcm.length || pcm.length % 2) return;
        track(`phone${id}-mic`).write(pcm);   // the recording keeps the raw sound
        const heard = (s.gainIn ||= new ai.Gain()).process(pcm);   // a quiet phone mic, brought up to speaking level
        if (s.live) { s.live.append(heard); } else s.vad.push(heard);   // Live mode: the realtime model listens itself
        listen.mic(id, heard);   // public listening (only while it is on)
        const out = Buffer.alloc(heard.length + 2); out.writeUInt16LE(id, 0); heard.copy(out, 2);
        for (const c of controls) if (c.readyState === 1) c.send(out);
        return;
      }
      let m; try { m = JSON.parse(data); } catch { return; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) return;
      // Phones are desk equipment: only the control room can start a participant visit.
      if (m.type === 'ping') { send(ws, { type: 'pong', t: m.t }); return; }
      if (m.type === 'soundEnded') { soundsPlaying.stop(id, String(m.id || '')); toControls(soundsView()); return; }
      if (m.type === 'hello') resumeSounds(s);
      if (m.type === 'caps') { s.jitterBuffer = !!m.jitterBuffer; return; }   // this phone buffers: send speech further ahead
      if (m.type === 'telemetry') { const t = { ...m, at: Date.now() }; delete t.type; phoneTelemetry.set(id, t); diag('phone_telemetry', { phone: id, ...t }); return; }
      if (m.type === 'hello') { s.audioReady = true; state(s); }
      if (m.type === 'hello' && !s.waiting && s.mode === 'auto') {   // came back after a dropout
        s.history.push({ role: 'user', content: '[The participant reconnected after a dropout. Pick up where you left off, briefly.]' });
        setTimeout(() => aiTurn(s), 1200);
      }
      if (m.type === 'headset') {   // native app: the participant's earpiece came or went (e.g. walked out of Bluetooth range)
        const was = s.headset; s.headset = !!m.connected; s.headsetName = String(m.name || ''); if (m.mic) { const before = s.mic; s.mic = m.mic === 'earbuds' ? 'earbuds' : 'phone'; if (before !== s.mic) state(s); }
        s.headsetDropped = was === true && !s.headset ? true : (s.headset ? false : s.headsetDropped);
        if (was !== s.headset || was === undefined) {
          logEvent(s.headset ? 'headset_connected' : 'headset_lost', { id, name: s.headsetName });
          if (!s.headset) stopAi(s, 'headset out of range');
          else if (was === false && s.mode === 'auto' && !s.waiting) { s.history.push({ role: 'user', content: '[The participant\'s earpiece dropped out for a moment and is back. Repeat or continue the last direction briefly.]' }); setTimeout(() => aiTurn(s), 1000); }
          state(s);
        }
      }
      if (m.type === 'hidden') { s.hidden = true; stopAi(s, 'phone screen went off'); logEvent('phone_hidden', { id }); state(s); }
      if (m.type === 'visible') {
        s.hidden = false; s.lastActivity = Date.now(); logEvent('phone_visible', { id }); state(s);
        if (s.mode === 'auto' && !s.waiting) { s.history.push({ role: 'user', content: '[The participant\'s phone was off for a moment and is back. Repeat or continue the last direction briefly.]' }); setTimeout(() => aiTurn(s), 800); }
      }
    });
    ws.on('close', () => {
      if (s.ws === ws) { s.ws = null; stopAi(s, 'phone disconnected'); }
      logEvent('phone_disconnected', { id });
      toControls({ type: 'participants', list: list() });
    });
    return;
  }
  console.log(`  ! a ${role || 'device'} tried to connect with an old or wrong key — give it the current link from the control room`);
  send(ws, { type: 'error', text: 'This phone has an old link. Hold “Phone” in the corner for 3 s and enter the current link.' });
  ws.close(4001, 'bad key');
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState !== 1) continue;
    if (!ws.isAlive) {
      ws.disconnectReason = 'missed heartbeat';
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

// ---------- tunnel ----------
async function announce(base) {
  phoneBase = base.replace(/\/+$/, '');
  console.log('\n  PHONE — scan this, or open the link on the phone:\n');
  console.log(await QRCode.toString(phoneUrl(), { type: 'terminal', small: true }));
  console.log('  ' + phoneUrl());
  console.log('  dedicated phones: add &device=1, &device=2 … (QR codes for each are on the control page)\n');
}
function startQuickTunnel() {
  const cfg = path.join(__dirname, '.cloudflared-earpiece.yml');
  fs.writeFileSync(cfg, 'no-autoupdate: true\n');
  const proc = spawn('cloudflared', ['tunnel', '--config', cfg, '--url', `http://localhost:${PORT}`]);
  proc.on('error', () => console.log('\n  cloudflared not found — install it with:  brew install cloudflared\n'));
  setTimeout(() => { if (!phoneBase) console.log('\n  ! no tunnel after 20s — the lines starting "cloudflared:" above say why\n'); }, 20000);
  const onData = (d) => {
    for (const line of String(d).split('\n')) if (/ ERR |error|failed/i.test(line)) console.log('  cloudflared: ' + line.trim());
    const m = String(d).match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !phoneBase) announce(m[0]);
  };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  process.on('exit', () => proc.kill());
}

server.listen(PORT, async () => {
  const controlUrl = `http://localhost:${PORT}/control?k=${CONTROL_KEY}`;
  console.log('\n  MOTHER' + (ai.MOCK ? '  (MOCK AI)' : ''));
  console.log(STANDBY ? '  STANDBY — nothing is recording. Prepare the next session, then press Start session in the control room.' : '  RECORDING — session folder: ' + SESSION_DIR);
  if (!ai.MOCK && !process.env.OPENAI_API_KEY) console.log('  ! no OPENAI_API_KEY in .env — the AI will not work');
  if (!ai.MOCK) {
    try { await fetch((process.env.POCKET_TTS_URL || 'http://localhost:8123').replace(/\/+$/, '') + '/', { signal: AbortSignal.timeout(2000) }); console.log('  voice: Watercooler (Pocket-TTS) reachable'); }
    catch { console.log('  ! Watercooler voice server not reachable on :8123 — see README'); }
  }
  console.log(cameras.length ? `  cameras: ${cameras.map((c) => c.name).join(', ')}` : '  cameras: none (add them in cameras.json)');
  for (const c of cameras) c.start();
  if (process.env.ROOM_TRACKING === 'on' && roomObserver.config.defaultCameraId) {
    try { pose.start(roomObserver.config.defaultCameraId); }
    catch (error) { console.log('  ! room tracking: ' + error.message); }
  }
  console.log(roomMics ? `  room mics: ${roomCfg.names.join(', ')} (${roomCfg.device})` : '  room mics: none (add them in roommics.json)');
  if (roomMics && !STANDBY) roomMics.start();
  console.log('\n  CONTROL ROOM (open on this computer, use headphones):\n  ' + controlUrl);
  console.log('  LIBRARY: http://localhost:' + PORT + '/library?k=' + CONTROL_KEY);
  if (process.platform === 'darwin' && !process.env.NO_OPEN) spawn('open', [controlUrl]);
  if (process.env.PUBLIC_URL) announce(process.env.PUBLIC_URL);
  else if (!process.env.NO_TUNNEL) startQuickTunnel();
  logEvent('session_start', { prepared: adopted });
});

// ---------- catalogue: built in the background after a session (see catalogue.js) ----------
function startCatalogue(dir) {
  fs.mkdirSync(path.join(dir, 'catalogue'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'catalogue', 'status.json'), JSON.stringify({ state: 'running', step: 'queued', started: new Date().toISOString() }));
  const log = fs.openSync(path.join(dir, 'catalogue', 'log.txt'), 'a');
  const cmd = process.platform === 'win32' ? [process.execPath, [path.join(__dirname, 'catalogue.js'), dir]] : ['nice', ['-n', '10', process.execPath, path.join(__dirname, 'catalogue.js'), dir]];
  const child = spawn(cmd[0], cmd[1], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.on('error', () => {}); child.unref();
}

// ---------- shutdown: close everything, convert video, write exports ----------
async function shutdown(restart) {
  roomObserver.stop();
  if (closing) return; closing = true;
  if (STANDBY) {   // nothing to save but the preparation; let the cameras go so the recording can open them
    for (const c of wss.clients) { try { c.close(1012, restart === 'record' ? 'session starting' : 'stopping'); } catch {} }
    for (const c of cameras) c.stop();
    await new Promise((r) => { const t0 = Date.now(); const check = () => (cameras.every((c) => !c.prev || c.prev.exitCode !== null || c.prev.signalCode) || Date.now() - t0 > 5000) ? r() : setTimeout(check, 100); check(); });
    if (restart === 'record') console.log('\n  — starting the session —\n');
    process.exit(restart === 'record' ? 76 : 0);   // 76 = start recording (see run.js)
  }
  for (const c of wss.clients) { try { c.close(1012, 'session ending'); } catch {} }
  console.log('\n  stopping — finishing recordings…');
  for (const s of sessions.values()) endParticipant(s, 'session ended');
  logEvent('session_end');
  for (const t of tracks.values()) t.close();
  for (const c of cameras) c.stop();
  if (roomMics) roomMics.stop();
  const done = (p) => !p || p.exitCode !== null || p.signalCode;
  await new Promise((r) => {   // let ffmpeg close its files
    const t0 = Date.now();
    const check = () => ((cameras.every((c) => [c.rec, c.prev].every(done)) && (!roomMics || roomMics.closed())) || Date.now() - t0 > 8000) ? r() : setTimeout(check, 200);
    check();
  });
  if (cameras.length) console.log('  converting video for the editor…');
  const clips = cameras.flatMap((c) => c.finalize());
  session.video = clips.map((c) => ({ ...c, file: path.relative(SESSION_DIR, c.file) }));
  const room = roomMics ? roomMics.finalize() : [];
  session.room_audio = room.map((r) => ({ ...r, file: path.relative(SESSION_DIR, r.file) }));
  session.end_iso = new Date().toISOString();
  saveSession();
  await new Promise((r) => events.end(r));
  transcriptFile.end();
  try {
    const ex = exportSession(SESSION_DIR, clips);
    console.log(`  exports written: timeline.fcpxml, markers.csv (${ex.markers})${ex.subtitles.length ? ', ' + ex.subtitles.join(', ') : ''}`);
  } catch (e) { console.log('  ! export failed: ' + e.message); }
  if (process.env.NO_CATALOGUE !== '1') { try { startCatalogue(SESSION_DIR); console.log('  building the catalogue in the background — progress shows in the library'); } catch (e) { console.log('  ! catalogue: ' + e.message); } }
  console.log('\n  saved: ' + SESSION_DIR + '\n');
  process.exit(restart === true ? 75 : 0);   // 75 = back to standby (see run.js)
}
process.on('SIGINT', () => shutdown(false));
process.on('SIGTERM', () => shutdown(false));
