// Copies the sign-up pages from the Mac's server (one source for both) into assets/, with Mother's spoken
// safety explanations (made on the Mac; run the Mac once with GEMINI_API_KEY so they exist).
const fs = require('fs'), path = require('path');
const SERVER = path.join(__dirname, '..', '..', 'server'), OUT = path.join(__dirname, '..', 'assets');
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(path.join(OUT, 'explain'), { recursive: true });
for (const f of ['signup.html', 'book.html', 'listen.html', 'audio.js', 'worklets.js', 'stendig.css']) fs.copyFileSync(path.join(SERVER, 'public', f), path.join(OUT, f));
try { require('dotenv').config({ path: path.join(SERVER, '.env') }); } catch { for (const l of fs.readFileSync(path.join(SERVER, '.env'), 'utf8').split('\n')) { const m = l.match(/^([A-Z_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]; } }
const { SignupExplain, EXPLAIN } = require(path.join(SERVER, 'signup-explain'));
const ex = new SignupExplain({ root: SERVER });
let n = 0;
for (const id of Object.keys(EXPLAIN)) { const f = ex.file(id); if (fs.existsSync(f)) { fs.copyFileSync(f, path.join(OUT, 'explain', id + '.mp3')); n++; } else console.warn('  missing spoken explanation:', id, '(start the Mac server once to make it)'); }
console.log(`  pages copied; ${n} spoken explanations`);
