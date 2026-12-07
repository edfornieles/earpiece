// Keeps the earpiece server running and switches between its two modes:
//   standby   — nothing is recorded; prepare the next session (this is how it starts)
//   recording — a session is being recorded
// The server exits with 76 for "Start session" and 75 for "End session"; this starts it again in the new mode.
// If it crashes it comes back in the same mode (a crash while recording starts a new session folder).
// START_RECORDING=1 npm start  skips standby and records straight away.
const { spawn } = require('child_process');
const path = require('path');
let child, stopping = false, first = true;

function start(mode) {
  child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    stdio: 'inherit', env: { ...process.env, EARPIECE_MODE: mode, ...(first ? {} : { NO_OPEN: '1' }) }
  });
  first = false;
  child.on('exit', (code) => {
    if (stopping) return process.exit(0);
    if (code === 76) return start('record');
    if (code === 75) { console.log('\n  — session saved; standby —\n'); return start('standby'); }
    if (code !== 0) { console.log(`\n  ! the server stopped unexpectedly (code ${code}) — restarting in 2 s\n`); return setTimeout(() => start(mode), 2000); }
    process.exit(0);
  });
}
// Mother is on the public internet (the sign-up, the tunnel): keep this Mac from going to sleep while it runs.
// caffeinate -i stops idle sleep (on battery too) and ends by itself when this process does. Closing the lid still sleeps the Mac.
if (process.platform === 'darwin' && process.env.ALLOW_SLEEP !== '1') {
  try { const c = spawn('caffeinate', ['-i', '-m', '-w', String(process.pid)], { stdio: 'ignore', detached: false }); c.on('error', () => {}); console.log('  keeping this Mac awake while Mother runs'); } catch {}
}
process.on('SIGINT', () => { stopping = true; try { child.kill('SIGINT'); } catch {} });
process.on('SIGTERM', () => { stopping = true; try { child.kill('SIGTERM'); } catch {} });
start(process.env.START_RECORDING === '1' ? 'record' : 'standby');
