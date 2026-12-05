# Listening in the gallery (design, December 2026)

Gallery visitors use their own phones to listen to the performers, live or from a recording being screened on the gallery monitors. They choose whose audio they hear: one performer, a few (for example 1 and 2), or everyone at once.

Decisions so far (Ed, 5 Dec 2026):

- **What a feed is:** one feed per performer, containing both sides: the performer's own voice and what Mother says in their ear.
- **Labels:** number and colour, matching the lanyards (1 Red, 2 Blue, 3 Green, 4 Yellow, …). Names are never shown to the public.
- **Live delay:** start at about 15 s, so the desk can mute a feed before the public hears it. The delay is adjustable down to as live as possible, once we know it's safe.

## What the visitor does

1. Scans a QR code on the gallery wall (or on the monitor). There's no app and no login.
2. A page opens with a tile per performer ("1 Red", "2 Blue", …) and **Everyone**.
   - Tap a tile to turn that feed on or off. Several can be on at once, and they are mixed on the phone.
   - **Only this one** (long press) solos a feed.
   - A volume slider per feed.
   - Optional captions: what each performer and Mother say (from the transcript, with the same delay).
3. The page knows what is happening and switches by itself:
   - **Live now**: during a performance.
   - **On the screens**: when a recording is being screened. The phone stays in step with the monitors.
   - **Nothing playing**: between performances.

The page asks for headphones, so the sound doesn't leak into the room the performers are in.

## Live

- On the Mac, per performer: the phone's microphone plus the "heard" track (Mother and the director in their ear) are mixed into one feed. It is encoded once, small (Opus, about 32 kbps), while their visit is active. There is no feed in standby or between visits.
- **Relay on Cloudflare, not the Mac.** The Mac sends each feed once to a Cloudflare relay, which fans it out to every listener. However many visitors listen, the Mac's load and upload stay the same. This protects the voice in the earpieces, which is priority one.
- The delay buffer lives in the relay (default 15 s; the desk can set 0–30 s).
- **Desk controls:**
  - a per-performer **Public feed on/off**;
  - a master switch;
  - the delay setting;
  - how many people are listening.
  - Saying **"cut"** mutes that performer's public feed automatically until the desk clears it.
- Visitors should listen over mobile data or a separate guest Wi-Fi, never the network the performers' phones use.

## Screening a recording

- A gallery monitor plays a chosen recorded session (built on the existing Replay page: cameras in step), looping.
- The catalogue already keeps each phone's mic, AI and "heard" tracks. For screening it also makes one small conversation feed per performer (Opus).
- The monitor reports its playback position about once a second. Phones download the feeds they've chosen and keep them aligned with the screen (within about 0.2 s).

## Consent

The consent form says recordings "may be exhibited", but it doesn't mention live listening by visitors. Before the live event, add a sentence saying visitors may listen live, delayed, through their phones. Also add that a participant can ask for their feed not to be public. This needs to go in alongside the other consent placeholders.

## Build order

1. **Live listening:**
   - Mac feed mixer and encoder;
   - Cloudflare relay with delay;
   - the /listen page;
   - desk controls and the QR code.
2. **Screening sync:** per-performer feeds made by the catalogue, the monitor reporting its position, and phones following it.
3. **Captions** on the listen page.

## Open questions

- The colours for phones 5 and above.
- Whether to put the listen QR code on the monitors, the walls, or both.
- Whether to limit how many people can listen at once.
