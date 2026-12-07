# Handover: public live listening (step 1), for the next coding agent

Read `AGENTS.md` first: it covers the project rules, which matter (public repo, commit only your own files, ask before pushing, no secrets). This note covers the one piece of work in progress on 5 Dec 2026.

## CURRENT STATE: read this first (5 Dec 2026, evening)
| Part | State |
|---|---|
| Live listening (visitors hear performers, delayed, per person) | Built, deployed, pushed. Not yet tried with real performers |
| View page (first screen: Live now at the top, then the gallery screen) | Built, deployed, pushed (b88d2f3) |
| Screening a recording (gallery screen plays it; phones follow its position) | Built, pushed (47bb9cd). Not yet tried on the gallery monitor or phones |
| Video for people outside the gallery (Cloudflare Stream) | Built (06e7a3c, 33a15bc). **Stream is now set up**: see below. No video has been sent yet |

Stream setup, done 5 Dec:
- Stream is switched on for Ed's Cloudflare account (basic plan, 1,000 stored minutes).
- `server/.env` has `CF_ACCOUNT_ID`, `CF_STREAM_CUSTOMER` and `CF_STREAM_TOKEN`. Never print or commit them. The token was pasted in a chat, so Ed may roll it; then only the `CF_STREAM_TOKEN` line changes.
- The token is checked: the Stream API answered 200. Mother was restarted with it.
- The desk page `mother.edfornieles.com/listening` shows Stream as set up. Live cameras offered: mother_eye_1 to 4, the Tapo cameras; the Mac camera can't be sent.

Next things to try, in this order:
1. Live picture: desk → Watching from outside the gallery → pick a camera → Turn on.
   - The status should become "sending".
   - Check the HLS address plays: the live card on the visitor page shows "with picture" while a performance is live.
   - If it fails, look at `stream.view().error` on the desk. Possible causes: the Tapo RTSP URL, the RTMPS push, or Stream wanting audio (one silent track is already sent).
2. Measure how far the live picture lags behind the room, and set a sensible default for the visitor page's sound hold-back (the `lag` variable in `listen.html`, currently 0).
3. Screening: choose recording `2026-11-30-13-39-10` → Prepare sound → open the screen link on a second computer → Turn on → Upload the recording's picture. Then check on an iPhone and an Android phone with headphones.
4. Turn the live picture off after testing. Cloudflare charges for minutes watched.

Costs, as told to Ed: about $5 a month for storage, plus $1 per 1,000 minutes watched. Ten viewers a day at 30 minutes each comes to about $14 a month. It can be cancelled under Billing after the exhibition; nothing else depends on it.

Running Mother, learnt 7 Dec:
- **Ed restarts Mother from his own Terminal, not an agent.** macOS only gives the Mac camera (cam1) to programs started from an app that has Camera permission. Started from the Claude app's or an agent's shell, cam1 opens but gets no frames. The Tapo cameras work either way. Command: `cd ~/Downloads/earpiece-tracking/server && pkill -f "node run.js"; pkill -f "node server.js"; sleep 2; NO_OPEN=1 npm start`, after checking no sign-up conversation is running.
- After about 40 hours up, the RTSP camera readers had died and the pictures froze; a restart fixed it.
- The Stream live picture turns itself back on after a restart if it was on before. On mother_eye_1 that adds a third stream on top of tracking and the preview, and the picture went pixelated. Keep the live picture off except while testing or during a performance.
- Checked 7 Dec after Ed's Terminal restart: all five cameras live; Stream live picture off.

## What the feature is
Gallery visitors open a page on their own phone, with headphones, and listen live to the performers. Each performer's feed has both sides: their own mic, plus what Mother says in their earpiece. Visitors choose whom they hear: one person, a few, or everyone. Each feed has its own volume.

Decisions already made with Ed:
- Both sides in each feed.
- 15 s delay by default, adjustable down to "as live as possible" (0).
- Feeds are labelled with a number and a colour ("1 Red", "2 Blue").

Later steps, not started:
- Step 2: one screen in the gallery plays past performances, and visitors' phones sync their audio to it.
- Step 3: captions.

Full design: `server/docs/listening.md`.

## How it works
```
Mac (server/listen.js)                 Cloudflare Worker "mother-signup"           Visitor phone
mic + earpiece audio per phone  --->   Durable Object Listen (src/listen.js)  ---> /signup/listen/  (listen.html)
mixed, 16 kHz mu-law, 100 ms frames    /signup/listen/source?key=SYNC_KEY          WebSocket /signup/listen/ws
delay + mutes + cut applied on Mac     relays only the feeds each listener wants   sends {sub:[ids]}
```
- Binary frame format: `[1 byte phone id][1600 bytes mu-law]`.
- Text messages from the Mac are the status JSON `{type:'status', live, delay, feeds:[{id,label,colour,on}]}`. The Worker stores it and sends it to each new listener.
- The Worker sends `{type:'listeners', n}` back to the Mac.
- Desk control page: `/listening` (`server/public/listening.html`). It has an on/off switch, the delay, per-performer mute, the listener count, the visitor link and a QR code. Its API is `GET/POST /api/listen`.
- Listening is OFF by default. Feeds exist only while Mother is recording and a visit is active.

## Files (all uncommitted except where noted)
| File | What |
|---|---|
| `server/listen.js` | `Listen` (buffers, mixes, delays, mutes) and `RelayLink` (WebSocket to the Worker, with reconnect) |
| `server/tests/listen.test.js` | 5 tests, passing. Full suite: 205 passing (`cd server && npm test`) |
| `server/server.js` | Builds `listen` and `listenRelay` after `const sessions = new Map()`. Hooks: `listen.mic(...)` after the VAD push, and `listen.heard(...)` at both `phoneN-heard` track writes. Adds `/api/listen` and the `/listening` route |
| `server/public/listen.html` | The visitor page, served by the Worker |
| `server/public/listening.html` | The desk page |
| `server/public/nav.js` | Adds "Public listening" under Perform |
| `server/docs/listening.md` | The design doc |
| `signup-worker/src/listen.js` | The Durable Object relay |
| `signup-worker/src/index.js` | Routes `/signup/listen/`, `/signup/listen/ws` and `/signup/listen/source`. Also passes through every path that isn't `/signup*`: that fix is committed as 32e2feb, not pushed |
| `signup-worker/wrangler.jsonc` | `LISTEN` DO binding and migration tag `v2` |
| `signup-worker/scripts/build.js` | Copies `listen.html` |

What is already live:
- The Worker with the relay is deployed to production. `/signup/listen/` returns 200.
- Mother on the Mac is running this code (restarted 5 Dec around 14:28 UTC), with listening off.

## Status (5 Dec 2026, later): relay bug FIXED, deployed and committed
- The bug was that Cloudflare handed the relay binary frames as Blobs, not ArrayBuffers, so the phone id byte was read wrong and nothing was forwarded.
- The fix is in `signup-worker/src/listen.js`:
  - set `binaryType = 'arraybuffer'`;
  - accept either type;
  - read Blobs in order through a promise chain;
  - forward with `relay(buf)`.
- Local end-to-end test results:
  - only the subscribed feed arrives;
  - the first frame comes about 2.1 s after start with a 2 s delay;
  - the feed stops at a cut.
- The Worker is deployed (version 3a599828). `server/` tests: 205/205 pass.
- NOT done yet:
  - push: ask Ed first;
  - a live test during a real recording session. Ed signs in to `mother.edfornieles.com/listening`, turns it on and opens the visitor link on a phone with headphones. Things to watch: iPhone silent mode, audio dropouts, and whether the 15 s delay feels right.

How to repeat the local test:
```bash
cd ~/Downloads/earpiece-tracking/signup-worker
npx wrangler dev --port 8790 --var SYNC_KEY:testkey123 --local
```
Then write a small Node script in `server/`:
- Use the real `Listen` and `RelayLink` against `http://localhost:8790` with key `testkey123`.
- Feed 2400-sample Int16 tones every 100 ms with `l.mic(1, ...)` and `l.heard(2, ...)`.
- Call `l.tick()` every 100 ms.
- Connect a `ws` client to `ws://localhost:8790/signup/listen/ws`, send `{"sub":[2]}`, and count binary messages by first byte.


## Step 2 DONE (code), awaiting a live test: screening a past performance
How it works:
- On the desk: **Public listening → Screening a recording**.
  1. Pick a recording and a camera.
  2. Click **Prepare sound**. This makes `recordings/<s>/listen/phoneN.m4a`: mono AAC, from `catalogue/mixes/phoneN-conversation.wav`, or from mic + heard.
  3. Turn it on.
- The gallery screen opens `/screening?k=<monitor key>` (the link is shown on the desk). It plays the chosen camera silently on a loop and POSTs its position to `/screen-api/pos` every second.
- The Mac sends `{type:'screen', live, session, t, playing, feeds:[{id,label,colour,url}]}` through the relay. The relay connects for live listening OR a screening (`RelayLink.also`). The DO keeps the screen message separately from live status and gives both to each new listener.
- Phones load `/signup/listen/audio/<session>/phoneN.m4a`. The Worker passes it to the Mac with Cloudflare caching (`cacheEverything`, 1 day). The Mac serves only the session being screened.
- The visitor page's "On the screen" section follows the screen: it seeks when off by more than 0.5 s, and otherwise nudges playbackRate by up to ±5 %. Volume goes through WebAudio gain, because iPhones ignore `audio.volume`. The Start tap unlocks 8 audio elements, because iPhones only allow sound after a tap.

Files:
- `server/screening.js`
- `server/public/screening.html`
- `server/tests/screening.test.js`
- `server/server.js`: `sendRange`, the public audio route, `/screen-api/*`, `/api/screening`, the `/screening` route, and the wiring at the bottom
- `server/listen.js`: RelayLink
- the Screening section in `listening.html`
- the "On the screen" section in `listen.html`
- the Worker's `src/listen.js` and `src/index.js`

Verified:
- 207/207 tests pass.
- Local relay test: a new listener gets the screen message straight away, with feeds "1 Red", "4 Yellow", and then a position update every second.
- The Worker is deployed (9f42ec87). Mother was restarted with this code (5 Dec, after checking no sign-up talk was running).
- Route gates: `/screening` without the key gives 403. Sound for a session that isn't being screened gives 404.

NOT verified:
- On real phones, especially iPhone: does the sound start after the Start tap and stay in sync? Is Cloudflare actually caching the .m4a?
- The screen page with a real long recording that has two video files.
- Ed's live test: on the desk, Public listening → choose 2026-11-30-13-39-10 → Prepare sound → open the screen link on the gallery monitor → turn on → open the visitor link on a phone.

## Coordination between Claude and the ChatGPT agent (from 5 Dec)
- Claude's work is committed: live listening (19f8e94), plus screening in the commit after it.
  - That commit also includes the ChatGPT agent's `server/listen.js` change: discard waiting and unencoded sound when a performer is muted, cut or leaves. It also includes that change's test in `server/tests/listen.test.js`. Both were in the working tree, and tests passed with them.
- Claude stops when out of credits and comes back on Sunday 7 Dec. Until then, the ChatGPT agent owns everything.
- Leave a short dated note at the end of this file about what you changed, so whoever picks up next can see it.
- Still uncommitted, and belonging to other work (room, cameras, objects, docs): leave them alone unless they're your own.
- Never stash, reset or switch branches. Commit only your own files, by name.

## Next work, in order
1. Ed's live test, then fix whatever it shows.
2. Step 2, the screening sync: one gallery screen plays a past performance, and visitors' phones play that performance's per-performer audio in sync. Design notes are in `server/docs/listening.md`.
3. Step 3: captions.

## Releasing a change to this feature
1. Run `cd server && npm test` (all must pass).
2. Redeploy the Worker if you changed it: `cd signup-worker && npm run deploy`, or the deploy command in its `package.json`.
3. Restart Mother only if `server/` changed:
   - First check that no sign-up conversation is running: `/api/signup-talking` must be 0.
   - Then run `pkill -f "node run.js"; pkill -f "node server.js"`.
   - Then run `cd server && nohup npm start >> mother.log 2>&1 < /dev/null & disown`.
4. Commit ONLY the files in the table above, by name. Other sessions have uncommitted room and camera work in the tree: never `git add -A`, never stash, reset or switch branches.
5. Ask Ed before pushing. The repo is public, so scan the diff for keys and tokens first.
6. Ed tests it live: he signs in to `mother.edfornieles.com/listening` during a recording session, turns it on and opens the link on a phone with headphones.

## Don't
- Don't read `server/.keys.json` or `server/.access.json`, and don't print SYNC_KEY, sign-up `?t=` tokens or any key.
- Don't sign in to anything or enter credentials for Ed.

## 5 Dec, Claude: View page done; video for people outside the gallery is PROPOSED, not started
- Done (b88d2f3): the visitor page opens on **View**. "Live now" is at the top when something is live, then "On the gallery screen". Tap one to listen.
- Proposed next step (Ed: "if it's doable, let's add it", so people can watch from outside the gallery). Waiting on Ed's OK for a paid Cloudflare Stream plan:
  - **Live:** one chosen camera goes from the Mac to Cloudflare Stream as a live input over RTMPS.
    - The Tapo cameras are already recorded with `-c:v copy` (`server/cameras.js:85`), so a second copy-only output costs almost no processing.
    - It costs upload bandwidth: about 2–6 Mbit/s per camera.
    - Cloudflare sends it to any number of viewers (HLS, about 10–20 s behind), which suits the 15 s audio delay.
    - The visitor page plays the video, and its performer sound is delayed to match.
  - **Recorded:** upload the screened session's camera proxy (`catalogue/proxies/...`) to Stream, or to R2, once. The page then plays it alongside the per-performer sound already built.
  - Away from the gallery, phones can't follow the gallery screen's position. So the screen section needs its own play/seek, with the sound following the video element instead of the screen position.
  - **Cost:** Cloudflare Stream bills per 1,000 minutes stored and delivered. It's small for a gallery audience, but it needs Ed's account and OK.
  - **Privacy:** watching from anywhere makes performers visible worldwide. Consent wording needs to cover this before it goes public.

## 5 Dec, Claude: video for people outside the gallery BUILT (06e7a3c), waiting on Ed's Cloudflare setup
- `server/stream.js`: `Stream` class.
  - Live: one Stream live input, made once and kept in `.settings.json` (the key is never shown). `ffmpeg -c:v copy` from the chosen network camera over RTMPS, restarting itself after blips.
  - Recorded: uploads the screened camera's proxies once into `recordings/<s>/listen/video.json`. Each file must be under 190 MB (basic upload).
  - HLS address: `customer-<code>.cloudflarestream.com/<uid>/manifest/video.m3u8`. The code comes from CF_STREAM_CUSTOMER, or is learnt from an upload.
- The status message has `video` (the live HLS address). The screen message has `video: [{offset, duration, hls}]`.
- Visitor page:
  - It shows the picture, muted, when there is one, with Hide/Show buttons. It uses hls.js from jsdelivr except on Safari.
  - Live: "Sound earlier/later" buttons hold the live sound back by whole seconds to match the picture.
  - Recorded: the picture follows the gallery screen's position.
- Desk: Public listening → "Watching from outside the gallery". Pick the live camera and turn it on/off, then upload the screened recording's picture.
- Tests: `tests/stream.test.js`, with a fake Cloudflare. All 210 pass.
- **Ed must do:** DONE on 5 Dec, see CURRENT STATE at the top.
  1. Switch on Stream in the Cloudflare dashboard (paid).
  2. Create an API token with Stream:Edit.
  3. Add `CF_ACCOUNT_ID=` and `CF_STREAM_TOKEN=` (and optionally `CF_STREAM_CUSTOMER=`) to `server/.env`.
  4. Restart Mother, after checking no sign-up conversation is running.
- **Not verified with the real Cloudflare:**
  - the live input and RTMPS push;
  - whether Stream needs an audio track (one silent track is sent anyway);
  - upload sizes;
  - HLS playback on iPhone and Android;
  - how far the live picture lags (it decides the default sound hold-back; currently 0, which visitors adjust).
- Ideas:
  - set the hold-back automatically from `hls.latency`;
  - tus resumable uploads for big files;
  - let people outside the gallery play the recording on their own when the gallery screen is off.
