// What Mother is told in the spoken sign-up conversation, shared by the Mac (signup-voice.js) and the online
// sign-up on Cloudflare (../signup-worker), so both hold exactly the same conversation. No file or network access here.
const MAX_MINUTES = 25, MAX_PER_DAY = 5, MAX_AT_ONCE = 3;
const PARTS = ['project', 'you'];
// The safety principles (Nordic larp mechanics, as in Cel). Mother explains each; it appears on their screen to tick.
const PRINCIPLES = [
  { id: 'cut', title: 'Cut', text: 'Say "cut" out loud, or take the earpiece out, and everything stops for you straight away. No questions asked. If you hear someone else say "cut", stop what you are doing with them too.' },
  { id: 'break', title: 'Break', text: 'Say "break" and things carry on, but gentler, or Mother moves on to something else. If you hear someone else say "break", ease off with them.' },
  { id: 'ok', title: 'OK', text: 'Make the OK sign with your hand (thumb and finger in a circle) to show others, without words, that what is happening is fine with you.' },
  { id: 'debrief', title: 'Debrief', text: 'Afterwards you talk with the team about how it was. Things can land later too, so you can get in touch any time.' },
  { id: 'responsible', title: 'You are responsible for yourself', text: "This isn't another reality where your choices are taken away. You are still you: whatever the voice asks, you decide what you do, and you are responsible for your actions and how they affect the people around you." },
];
// What can happen in the performance (from the scores), for their limits: yes / ask me first / no.
const LIMITS = [
  ['blindfolded', 'Being blindfolded'], ['guide_blind', 'Guiding someone who is blindfolded'],
  ['hands', 'Holding hands with a stranger, leading or being led'], ['hug', 'Hugging'], ['touched', 'Being touched by other participants'],
  ['fed', 'Being fed by someone'], ['feeding', 'Feeding someone'], ['crawl', 'Crawling on the floor'],
  ['raised', 'Standing on a sculpture while others look at you'], ['described', 'Being described out loud by others'],
  ['harsh', 'Mother being harsh or mocking towards you'], ['cue', 'Laughing, crying or dancing on cue'],
  ['still', 'Staying still for a long time'], ['secret', 'Keeping a secret from the others, or misleading them'],
  ['lead', 'Leading or giving instructions to others'], ['personal', 'Mother using what you tell her today during the performance'],
].map(([id, label]) => ({ id, label }));
const stripComments = (s) => s.replace(/<!--[\s\S]*?-->\s*/g, '');

const FUNCTIONS = [
  { name: 'move_to_part', description: 'Call at the start of each part of the conversation.',
    parameters: { type: 'OBJECT', properties: { part: { type: 'STRING', enum: PARTS } }, required: ['part'] } },
  { name: 'finish', description: 'Call once, after saying goodbye at the very end of the conversation.', parameters: { type: 'OBJECT', properties: {} } },
];

// guide: the conversation guide (signup-conversation.md); brief: Ed's brief (project-brief.md); consent: the text they signed;
// s: the person ({ name, pronouns, face, safety, conversation: { summary } }).
function instructionsFor({ guide, brief, consent }, s) {
  return `LANGUAGE: always speak English. Never switch language because of something you hear; speech is often misheard.\n\n${guide}${brief ? `\n\n# What you know about the work\nBelow is Ed's brief on Mother. Use it to talk about the work: answer from it, at the depth the person wants, and never invent beyond it. It was written for a guide talking to the public; in this sign-up conversation three things override it: (1) the person has signed the consent form below, and its description of how the voice works and what is recorded is what applies to them; (2) the safety principles they ticked (listed below) are the confirmed protocol for them, so you can say what cut and break do; (3) you do not perform any of the four Mothers here: you are the welcoming voice of the sign-up. If they ask whether a real AI will direct them: the imagined intelligence is performed by a human control team working with current AI; in practice the voice in their earpiece is sometimes AI software the team uses, and sometimes a person from the team, as the consent form says. You yourself, in this conversation, are AI software.\n\n${brief}` : ''}\n\n# The person you are talking with\nName they signed up with: ${s.name}.` +
      (s.pronouns ? ` Pronouns: ${s.pronouns}.` : '') +
      (s.face != null ? ` Face matching: ${s.face ? 'they agreed to it' : 'they said no to it'}.` : '') +
      `\nThe safety principles they read and ticked on the page: ${PRINCIPLES.filter((p) => s.safety?.principles?.[p.id]).map((p) => `${p.title} (${p.text})`).join(' ') || 'none yet'}` +
      (s.conversation?.summary ? `\nYou have spoken before. What they told you then: ${JSON.stringify(s.conversation.summary)}. Pick up where it left off rather than starting again: welcome them back by name, skip the safety questions, ask whether there's anything they'd like to add or tell you more about, and follow that. Then carry on with any questions from the guide you haven't covered yet.` : '') +
      `\n\n# The consent text they signed (for answering questions accurately)\n${stripComments(consent)}`;
}

module.exports = { MAX_MINUTES, MAX_PER_DAY, MAX_AT_ONCE, PARTS, PRINCIPLES, LIMITS, FUNCTIONS, stripComments, instructionsFor };
