# AGENTS.md — handover for coding agents working on Mother

You are taking over day-to-day development of **Mother**, a live performance system by the artist Ed Fornieles. Until 3 December 2026 this branch was developed mainly with Claude Code; before that, the original system was built with OpenAI Codex. This file is the working brief: read it fully before changing anything, then read the guides it points to.

Ed is the artist and the only decision-maker. He is not a programmer: talk to him in plain language, show him results (a page, a sound, a screenshot), and ask before anything that is live, public or hard to undo.

---

## 1. What Mother is

A gallery performance. Each participant wears an earpiece and microphone; a voice ("Mother") directs them around the room while cameras watch. Phones stay at the control desk, one per participant. Direction comes from a human at the desk, from an AI director per phone, or from a prepared score (a multi-role script). Everything is recorded (phone audio, cameras, room microphones) and exported for editing.

- **Show dates:** testing days 12–15 January 2027, opening weekend 16–17 January, exhibition Thursdays–Saturdays from 21 January to 13 February (these are the slots on the public sign-up).
- **Venue:** a gallery ("Unit 4"); the room plan is loaded on the Room page. Until then the system runs in Ed's studio.
- **Priority order:** (1) the voice in the earpiece must never stall; (2) participant safety and consent; (3) everything else. Anything heavy (vision, object finding, face matching) must never compete with the voice.

## 2. Where things are

| What | Where |
|---|---|
| Repository | `github.com/edfornieles/earpiece` (**PUBLIC**) |
| This checkout (the one that runs the show) | `~/Downloads/earpiece-tracking`, branch `claude/studio-tracking` (open PR #2 against `main`) |
| Server | `server/` (Node 22+, no framework; `server.js` is the core, about 3,000 lines) |
| Operator pages | `server/public/*.html` + `*.js` (plain HTML/JS, theme in `stendig.css`) |
| Android phone app | `android/` (Kotlin, `com.edfornieles.earpiece`) |
| Public sign-up (Cloudflare Worker) | `signup-worker/` |
| Older Codex checkout | `~/Downloads/earpiece-repo`, branch `codex/control-centre-review` (PR #1, last commit 6 Nov 2026, far behind; do not develop there) |
| Old standalone install | `~/Downloads/earpiece` (no git; superseded; leave it alone) |

Guides already in the repo (accurate, read them): `README.md`, `server/README.md` (operator guide), `server/docs/programs.md`, `server/docs/room.md`, `server/docs/android-app-review.md`, `server/docs/EDIT_STYLE.md`, `android/README.md`.

## 3. How it runs

- **Start:** `cd ~/Downloads/earpiece-tracking/server && nohup npm start >> mother.log 2>&1 < /dev/null & disown`
  `npm start` runs `run.js`, which runs `server.js` on **:8787**, restarts it on crash, and holds `caffeinate -i` so the Mac doesn't idle-sleep (closing the lid still sleeps it). Never start it inside a terminal tab that may be closed.
- **Stopping server.js also ends run.js** (clean exit). After any restart, check `curl -s -o /dev/null -w "%{http_code}" localhost:8787/` gives 200.
- **Before every restart** check nobody is mid-conversation on the public sign-up: `GET /api/signup-talking` must show `"busy":0`. A restart cuts off anyone talking to Mother.
- Kill orphan `ffmpeg` processes (camera readers) before restarting if previews were stuck.
- **Standby vs recording:** the server starts in standby (nothing recorded). The desk's Start session begins recording; End session saves and returns to standby.
- **Other services on this Mac:** Pocket-TTS on `localhost:8123` (the house voices), the Cloudflare tunnel `society-tts` (LaunchAgent `com.edfornieles.society-tts-tunnel`, config in `~/.cloudflared/`, **do not touch**).
- **Public addresses:**
  - `https://mother.edfornieles.com`: desks and pages, behind Cloudflare Access (Google sign-in). `server/access.js` then checks the person against `server/.access.json` (roles; not in git).
  - `https://earpiece.edfornieles.com`: phones (no login). In **privacy mode** remote non-owners are blocked, except the studio's own phones (Mother app with device id and phone key).
  - `https://mother.edfornieles.com/signup/`: the public sign-up, served by the Cloudflare Worker, so it stays up when the Mac is off.

## 4. AI services in use

Do not switch providers without Ed's say-so.

- **OpenAI** (`OPENAI_API_KEY`): live direction text, transcription, score writing, vision (`OPENAI_TEXT_MODEL`, `OPENAI_TRANSCRIBE_MODEL`, `OPENAI_PROGRAM_MODEL`, `OPENAI_VISION_MODEL`, realtime models when live mode uses OpenAI).
- **Gemini** (`GEMINI_API_KEY`): the spoken sign-up conversation (Gemini Live, in `gemini-live-agent.js`, also run inside the Worker), some speech.
- **Pocket-TTS** (local): the earpiece voices listed in `ai.js` `VOICES` (Watercooler, Cosette (expressive), Expressive 2/3, Alba, Vera, Anna, Fantine, Mary and others).
- Keys live in `server/.env` and `server/.keys.json`. **Never read, print, copy or commit them.**

## 5. Main features (where to look)

- **Live desk** (`public/control.html`): phones, live talk, AI on/off, programs, the Mother picker, cameras.
- **The four Mothers** (`server/mothers.js`, page `public/brief.html`, data `server/mothers.json` not in git). Warm or cold × selfless or selfish. Each has a brief, a name, a motto and a voice. One is chosen on the live desk while in standby and performs the whole session: in free direction, in programs and in every score (the score decides *what* and *when*, the Mother decides *how* and *why*). Her voice replaces per-phone voices. The shared part of the brief (how Mother speaks, her limits) is `server/brief.txt`. Briefs were tuned on 3 Dec 2026: Cold and selfless is coach-like; Cold and selfish is clinical and punishes poor *performance* coolly, never the person. Test a Mother without phones: choose her (`POST /api/mothers {op:"choose"}` in standby), then `POST /api/ask {question}` returns her text reply.
- **Scores and sequences:** `server/scores/*.js` (score types), `score-runner.js` (one run per phone), `sequences.js` + `sequence-player.js` (steps of phones → score, params, voice and role; `then: auto|desk`; optional bridge line). Saved in `sequences.json` (not in git).
- **Programs** (written multi-role scripts): `programs.js`, `docs/programs.md`.
- **Safety words** (`safety-words.js`): "cut" stops everything for that person until the desk clears it; "break" pauses. The limits in the brief always hold: **if a participant wants to stop, they stop.**
- **Cameras** (`cameras.js`, `cameras.json` not in git): 4 Tapo cameras over RTSP (`cam2`–`cam5`, "mother_eye_1..4") plus the Mac camera (`cam1`). `cam2` pans and tilts (ONVIF on port 2020; relative moves only; gear backlash, so approach positions from left and above; Tapo's own motion tracking must stay **off**). Previews: `/cam/<id>/preview.jpg` (503 = no fresh frame; a restart usually fixes dead readers).
- **Room / tracking** (`room.js`, `tracking.js`, `pose-tracker.js`, `positioning.js`, `world.js`, `objects-finder.js`): floor plan, per-camera floor calibration, YOLO pose tracking on the server (about 3 fps on cam2), object checks that wait for the voice. Plan backups: `.room.before-*.json`.
- **Sign-up and participants:** `signup.html` (5 steps: about you, consent, face matching and photos, when you're free, talk with Mother), `signups.js`, `cloud-sync.js` (the Mac pulls Worker events every 5 s and pushes state), `people.html`, `signups.html`. The participants folder is personal data: never share or commit it.
- **Phones / Android app:** pushing changes under `android/**` triggers `.github/workflows/android.yml`, which builds, signs (GitHub secrets) and publishes to the `apk` branch. Fetch with `git show origin/apk:earpiece.apk > server/earpiece.apk`; install with `adb install -r -g server/earpiece.apk`. The app shows Wi-Fi strength (from 1.0.16). Phones connect to `/ws?role=phone&k=…&device=N&did=…`.
- **Recording and exports:** `recordings/<timestamp>/`; the catalogue is built after each session (see `server/README.md`).

## 6. Working rules (important)

1. **The repo is public.** Before every push, scan the diff for keys, passwords, RTSP URLs with credentials, phone or desk keys, sign-up tokens (`?t=…`), participant data and personal emails. Ask Ed before pushing.
2. **Commit only your own files.** The working tree often holds other sessions' uncommitted work (at handover: room, camera and positioning changes in `server/room.js`, `positioning.js`, `cameras.js`, `objects-finder.js`, `public/room*.js`, their tests and docs). Don't revert, stash, reset or switch branches; stage files by name.
3. **Never commit:** `.env`, `.keys.json`, `.access.json`, `.settings.json`, `cameras.json`, `roommics.json`, `mothers.json`, `sequences.json`, `programs/`, `recordings/`, `participants/`, `consent.md`, APKs, keystores (see `.gitignore`).
4. **Run the tests** before committing: `cd server && npm test` (200 passing at handover; tests use disposable copies and mock speech). Add tests for new behaviour.
5. **Live changes need Ed's OK:** restarting Mother (and check sign-ups first), deploying the Worker, changing access or privacy, sending email, anything participants hear. Exception: Ed has approved redeploying the Worker after edits to the sign-up pages.
6. **Sign-up pages:** after editing `signup.html`, `book.html` or `audio.js`, run `cd signup-worker && npm run deploy` (pages are copied from `server/public` at build). The conversation guide comes from `server/signup-conversation.example.md` and `signup-prompt.js`.
7. **Don't sign in, pick accounts or enter credentials** on Ed's behalf (Cloudflare, Google, Tapo, GitHub).
8. **Voice first:** any new perception feature should be computed once and shared, cheap per person, and gated so it waits for the voice.
9. **Language in the UI and in Mother's lines:** plain, short British English, no jargon. Mother speaks in short directions.
10. Keep studio-assistant ideas (a separate project at `~/studio-assistant`) out of the show's code paths.

## 7. State at handover (3 Dec 2026)

Working and verified today:
- Mother is running in standby with privacy mode on. All 4 Tapo cameras are live. Tracking runs on cam2.
- Phones 1–3 are connected on app 1.0.16.
- The four Mothers: tests pass. Each answers in character through `/api/ask`, voices play, the brief page saves (a voice change saves at once), and the desk picker saves. The next Mother is "Cold and selfish".
- The public sign-up works end to end: form, consent, face-matching choice, availability, sign-up arrives on the Mac, a confirmation email is drafted, and the voice conversation starts. A test entry "TEST Claude (delete me)" exists (Ed chose to keep it for now).

Open items, roughly in priority order:
1. **Consent text has unfilled placeholders.** There is no `server/consent.md`, so the template `consent.example.md` is served. Fill in with Ed: the off-limits areas, OpenAI data retention, the studio name and address, how long data is kept, and the contact email. Then copy it to `consent.md` (git-ignored) and check the sign-up page.
2. **Calibrate the cameras to the gallery plan.** cam2's calibration is paused after turning; the gallery plan is loaded (the studio plan is backed up in `.room.before-gallery-2026-12-02.json`).
3. **Headsets:** all phones report "No headset audio route". Pair and test the earpieces, including range and reconnection.
4. **A full session test with the Mothers:** one per Mother, on real phones, including a score, the picker locking during the session, and Cold and selfish's verdicts mid-task.
5. The Mac's built-in camera gives no frames (likely the macOS camera service; a reboot may fix it).
6. Merge PR #2 (`claude/studio-tracking` → `main`) when Ed is ready. It is 160 commits ahead.

## 8. How to verify a change

- **Server logic:** `npm test`.
- **Pages:** open them at `https://mother.edfornieles.com/<page>` (Ed's signed-in browser) or `http://localhost:8787/<page>?k=<desk key>` (ask Ed for the key; don't read the key files).
- **Mother's voice and lines:** `/api/preview?voice=…&text=…` (audio) and `/api/ask` (text). Neither plays on the phones.
- **Logs:** `server/mother.log` and `server/logs/activity-YYYY-MM-DD.jsonl` (one JSON event per line).
- **Phones:** `adb devices`, the Phones page, the app's status screen.

When in doubt, stop and ask Ed.
