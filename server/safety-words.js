// The safety words participants agree to at sign-up (Nordic larp mechanics, as in Cel):
//   cut    everything stops for them (and for anyone in a scene with them); only the desk can resume
//   break  carry on, but gentler, or move them on to something else
// Heard in what a participant says. Only short utterances count, so "cut" or "stop" inside a longer sentence
// (e.g. talking about a haircut, or "don't stop there") is not taken as the word. "Stop" on its own is treated as
// cut: someone who says only "stop" should be stopped.
const CUT = new Set(['cut', 'stop']);
const BREAK = new Set(['break', 'brake']);

function safetyWord(text) {
  const words = String(text || '').toLowerCase().replace(/[^a-z' ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return null;
  if (words.some((w) => CUT.has(w))) return 'cut';
  if (words.some((w) => BREAK.has(w))) return 'break';
  return null;
}

module.exports = { safetyWord };
