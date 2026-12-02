// The live desk's camera bar: choose any camera that can turn; its picture, saved positions, nudges, and follow
// (one chosen person, recognised from their registration photo, or whoever is most visible),
// right under the talk buttons so the director can move the camera while speaking.
// Keys: Shift + arrows nudge, Shift + 1–9 go to a saved position. The server does the moving (as on
// the Room page); this only asks and shows.
(() => {
  const key = new URLSearchParams(location.search).get('k') || '';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const strip = $('camstrip'); if (!strip) return;
  const say = (t) => (window.toast ? window.toast(t) : console.log(t));
  const STEP = { small: 0.02, large: 0.08 };
  let status = {}, camId = '', picked = '', acting = false, step = 'small', shownCam = '', names = {}, deskFollow = {}, followPeople = [];
  try { picked = localStorage.getItem('mother.deskCamera') || ''; } catch {}

  async function api(body) {
    const r = await fetch('/api/room?k=' + encodeURIComponent(key), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch {}
    if (!r.ok) throw Error(data?.error || text || 'The camera did not answer.');
    return data;
  }
  async function refresh() {
    try { const v = await api({ action: 'trackingView' }); status = v.cameraControl || {}; deskFollow = v.deskFollow || {}; followPeople = v.followPeople || []; draw(v.cameraId); } catch {}
  }
  async function loadNames() {   // camera names, for the picker
    try { const r = await fetch('/api/room?k=' + encodeURIComponent(key)).then((x) => x.json()); names = Object.fromEntries((r.cameras || []).map((c) => [c.id, c.name])); } catch {}
  }
  setInterval(() => { if (!document.hidden && !acting) refresh(); }, 1500);
  loadNames(); setInterval(loadNames, 15000);

  function draw(trackingCam) {
    const ids = Object.keys(status);
    camId = ids.includes(picked) ? picked : ids.includes(camId) ? camId : ids.includes(trackingCam) ? trackingCam : ids[0] || '';
    const pick = ids.map((id) => `<button class="${id === camId ? 'sel' : ''}" data-cam="${esc(id)}" title="${id === trackingCam ? 'The tracking camera' : ''}">${esc(names[id] || id)}${deskFollow[id] ? ' ●' : ''}</button>`).join('');
    const cb = $('cs-cams'); if (cb && cb.dataset.html !== pick) { cb.innerHTML = ids.length > 1 ? pick : ''; cb.dataset.html = pick; }
    strip.hidden = !camId; if (!camId) return;
    const s = status[camId], img = $('cs-cam');
    if (shownCam !== camId) { shownCam = camId; img.src = `/cam/${encodeURIComponent(camId)}.mjpg?k=${encodeURIComponent(key)}`; }
    const busy = !!s.busy || !!s.sweep?.running || s.available === false || acting;
    const active = s.active?.viewId;
    $('cs-camstate').textContent = s.available === false ? 'motor not reachable'
      : s.busy ? s.busy + '…' : s.error ? s.error
      : active ? 'at ' + (s.views.find((v) => v.id === active)?.name || 'a saved position')
      : s.active ? 'aimed by hand: people are placed on the map again once it is back on a calibrated position' : 'not moved since start';
    const views = s.views.map((v, i) => `<button class="cs-view${v.id === active ? ' here' : ''}" data-id="${esc(v.id)}" title="Shift+${i + 1}${v.calibrated ? '' : ' · not calibrated: people are not placed from here'}">${esc(v.name)}${v.calibrated ? '' : ' <i>·</i>'}<kbd>⇧${i + 1}</kbd></button>`).join('');
    const box = $('cs-views'); if (box.dataset.html !== views) { box.innerHTML = views || '<span class="hint">No saved positions yet: aim the camera, then ＋ Save position.</span>'; box.dataset.html = views; }
    for (const b of strip.querySelectorAll('button')) b.disabled = busy && !b.classList.contains('cs-follow') && !b.dataset.cam;   // the picker always works
    const df = deskFollow[camId], f = $('cs-follow'), who = $('cs-who');
    const opts = `<option value="">Whoever is most visible</option>` + followPeople.map((p) => `<option value="${esc(p.pid)}">${esc(p.name)}</option>`).join('');
    if (who.dataset.html !== opts) { const v = who.value; who.innerHTML = opts; who.dataset.html = opts; who.value = v; }
    who.disabled = !!df;
    f.classList.toggle('on', !!df); f.textContent = df ? `Stop following ${df.label}` : 'Follow';
    f.disabled = acting || s.available === false;
    f.title = df ? (df.sees ? 'Following: they are in view' : 'Looking for them: the camera sweeps slowly') : 'Turn this camera to keep the person in the middle of the picture';
    if (df) $('cs-camstate').textContent = `following ${df.label}${df.sees ? '' : ' · looking for them'}`;
  }

  async function act(body) {
    if (acting || !camId) return; acting = true; draw();
    try { await api({ action: 'camera', cameraId: camId, ...body }); }
    catch (e) { say(e.message); }
    finally { acting = false; refresh(); }
  }
  const nudge = (dx, dy) => act({ op: 'nudge', dx: dx * STEP[step], dy: dy * STEP[step] });
  const goto = (i) => { const v = status[camId]?.views?.[i]; if (v) act({ op: 'goto', viewId: v.id }); };

  // Buttons never take focus: a held space bar (talking) must not press them when it is let go.
  strip.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  strip.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.dir) return;   // arrows: press and hold (below)
    else if (b.dataset.id) act({ op: 'goto', viewId: b.dataset.id });
    else if (b.id === 'cs-save') { const name = prompt(`Name this position for ${names[camId] || camId} (e.g. Doorway, Armchair):`); if (name && name.trim()) act({ op: 'save', name: name.trim().slice(0, 40) }); }
    else if (b.id === 'cs-step') { step = step === 'small' ? 'large' : 'small'; b.textContent = step === 'small' ? 'Small steps' : 'Big steps'; }
    else if (b.dataset.cam) { picked = b.dataset.cam; try { localStorage.setItem('mother.deskCamera', picked); } catch {} draw(); }
    else if (b.id === 'cs-follow') act(deskFollow[camId] ? { op: 'faceFollow', on: false } : { op: 'faceFollow', on: true, pid: $('cs-who').value || null });
  });
  holdToStep(strip, 'button[data-dir]', (b) => { const [dx, dy] = b.dataset.dir.split(',').map(Number); return nudge(dx, dy); });
  $('cs-cam').addEventListener('error', () => { setTimeout(() => { const img = $('cs-cam'); img.src = `/cam/${encodeURIComponent(camId)}.mjpg?k=${encodeURIComponent(key)}&r=${Date.now()}`; }, 3000); });
  $('cs-cam').addEventListener('click', () => { const z = $('zoom'); if (!z) return; z.querySelector('img').src = $('cs-cam').src; z.style.display = 'flex'; });

  // Called from the desk's key handler (Shift is held).
  window.deskCamera = {
    key(e) {
      const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      if (arrows[e.code]) { e.preventDefault(); nudge(...arrows[e.code]); return true; }
      if (/^Digit[1-9]$/.test(e.code)) { e.preventDefault(); goto(Number(e.code.slice(5)) - 1); return true; }
      return false;
    },
  };
  refresh();
})();

// Press and hold an arrow: one step straight away (a tap is just that), then, while still held, another step each
// time the camera has finished the last one (never faster than every 0.2 s), so the camera isn't sent a flood.
// Stops on release, when the pointer leaves the button, and when the window loses focus. Mouse and touch.
function holdToStep(root, selector, step) {
  let held = null, run = 0;
  const stop = () => { held = null; run++; };
  root.addEventListener('pointerdown', (e) => {
    const b = e.target.closest(selector); if (!b || b.disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault(); held = b; const me = ++run;
    (async () => {
      let first = true;
      while (held === b && me === run) {
        const t = Date.now(); await step(b);
        await new Promise((r) => setTimeout(r, first ? 300 : Math.max(0, 200 - (Date.now() - t)))); first = false;
      }
    })();
  });
  root.addEventListener('pointerleave', (e) => { if (held && e.target === held) stop(); }, true);
  root.addEventListener('click', (e) => { const b = e.target.closest(selector); if (b && e.detail === 0 && !b.disabled) step(b); });   // keyboard Enter/Space
  window.addEventListener('pointerup', stop); window.addEventListener('pointercancel', stop); window.addEventListener('blur', stop);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  root.addEventListener('contextmenu', (e) => { if (e.target.closest(selector)) e.preventDefault(); });   // long-press on touch
}
