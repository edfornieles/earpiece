// Room page: camera positions for a pan/tilt camera (Setup → Calibration) and "turn to follow"
// in the Follow view. The server does the moving; this only asks and shows.
(() => {
  const { $, esc, api, toast } = Setup;
  const panel = $('camera-positions'), list = $('position-list'), state = $('position-state'), follow = $('camera-follow'), followNote = $('camera-follow-note');
  const controls = $('camera-controls'), zoom = $('camera-zoom'), sweep = $('sweep-now'), auto = $('auto-sweep');
  let finderState = {}, tracking = {}, status = {}, lastEvent = 0, acting = false;
  const cam = () => $('camera').value;
  const mine = () => status[cam()] || null;

  addEventListener('room-tracking', (e) => { lastEvent = Date.now(); tracking = e.detail || {}; status = tracking.cameraControl || {}; finderOn(e.detail?.finder); draw(); });
  // The object finder switch (Objects section).
  const finderBox = $('finder-on');
  function finderOn(f) { finderState = f || {}; if (finderBox && f && document.activeElement !== finderBox) finderBox.checked = !!f.enabled; }
  if (finderBox) finderBox.onchange = async () => { try { const v = await api('room', { action: 'objectFinder', on: finderBox.checked }); finderOn(v.finder); draw(); toast(finderBox.checked ? 'Furniture checks on' : 'Furniture checks off'); } catch (e) { toast(e.message); } };
  async function refresh() {
    try { const v = await api('room', { action: 'trackingView' }); tracking = v; status = v.cameraControl || {}; finderOn(v.finder); draw(); } catch {}
  }
  setInterval(() => {
    const visible = !document.hidden;
    if (visible && Date.now() - lastEvent > 1200) refresh();
  }, 1500);
  function updateZoom() {
    $('stage').style.setProperty('--room-zoom', zoom.value);
    $('camera-zoom-value').value = zoom.value + '×';
  }
  zoom.oninput = updateZoom;
  $('camera').addEventListener('change', () => { zoom.value = 1; updateZoom(); draw(); });
  sweep.onclick = () => act({ op: 'sweep' });
  $('look-around').onclick = () => act({ op: 'lookAround' });
  const openCalibration = () => $(room?.calibrations?.[cam()]?.needsReview ? 'calibrate' : 'check-calibration').click();
  $('placement-check').onclick = openCalibration;
  auto.onchange = () => act({ op: 'autoSweep', on: auto.checked });

  function draw() {
    const s = mine();
    panel.hidden = !s; follow.closest('label').hidden = !s;
    $('camera-aim').hidden = $('camera-sweep').hidden = !s;
    $('placement-warning').hidden = !finderState.placementWarning;
    $('placement-warning-text').textContent = finderState.placementWarning || '';
    $('placement-check').disabled = !s || !!s.busy || !!s.sweep?.running ||
      !s.views.find(v => v.id === s.active?.viewId)?.calibrated;
    if (!s) return;
    const inventory=s.sweep?.mode==='inventory';
    $('inventory-results').hidden=!inventory;
    if(inventory) $('inventory-observations').innerHTML=(s.sweep.results||[]).map(r=>
      '<p><strong>'+esc(r.view)+'</strong> '+esc(r.error||r.summary||'No observation')+'</p>').join('');
    const enough = s.sweep?.views >= 2, scanning = !!s.sweep?.running;
    const busy = !!s.busy || scanning || s.available === false;
    $('look-around').disabled = busy || !!s.follow?.on || !s.views.some(v=>v.name.toLowerCase()==='home');
    const sameCamera = tracking.running && tracking.cameraId === cam();
    sweep.disabled = !enough || busy || !sameCamera || !finderState.enabled || !finderState.ready || !!s.follow?.on;
    auto.disabled = !enough || s.available === false;
    auto.checked = !!s.sweep?.enabled;
    $('sweep-status').textContent = scanning ? ('Checking ' + s.sweep.view + (finderState.check?.waiting ? ' · ' + finderState.check.waiting : finderState.check ? ' · look ' + Math.min(finderState.check.passes+1,finderState.check.of) + '/' + finderState.check.of : '…'))
      : s.sweep?.mode==='inventory' ? (s.sweep.error || 'Looked in '+s.sweep.results.length+' directions. Inventory only; floor placement needs verified anchors.')
      : !enough ? 'Setup needed · save and calibrate Armchair and Doorway views.'
      : s.sweep?.error || (s.sweep?.results?.length ? 'Checked ' + s.sweep.results.length + ' views · ' +
        new Set(s.sweep.results.flatMap(r => r.located || [])).size + ' objects located' +
        (s.sweep.results.some(r=>r.placementWarning) ? ' · accuracy checks needed before automatic placement.' : '.') : '') || (!sameCamera ? 'Start tracking this camera.' : !finderState.enabled || !finderState.ready ? 'Furniture checks must be available and enabled.'
        : s.follow?.on ? 'Checks run after turns. Sweeps resume when follow is off.' : s.sweep?.enabled ? 'Auto sweeps run every five minutes between visits.' : 'Automatic sweeps are off. Use Sweep now or enable Auto sweep.');
    const active = s.active?.viewId, c = s.active?.correction;
    state.textContent = s.available === false ? `Cannot reach the camera's motor: ${s.error}`
      : s.busy ? `Camera ${s.busy}…`
      : s.error ? s.error
      : active ? `At ${s.views.find((v) => v.id === active)?.name || 'a saved position'}${c?.ok && c.shift ? ` · picture matched within ${Math.round(Math.hypot(...c.shift) * 3840)} px` : c && !c.ok && !c.fresh ? ` · ${c.error}` : ''}`
      : s.active ? 'Aimed by hand: not calibrated. Save this view as a position, then calibrate it.'
      : 'Not moved since Mother started: using the saved calibration.';
    const rows = s.views.map(v=>({...v,needsReview:!!room?.cameraViews?.[cam()]?.find(saved=>saved.id===v.id)?.calibration?.needsReview})).map((v) => `<li data-id="${esc(v.id)}" class="${v.id === active ? 'here' : ''}"><span class="pos-name">${esc(v.name)}</span><span class="pill ${v.checked && v.checkErrorM<=.2 ? 'ok' : 'warn'}">${v.needsReview ? 'replace old points' : !v.calibrated ? 'not mapped' : !v.checked ? 'mapped · needs accuracy check' : v.checkErrorM>.2 ? 'accuracy check failed' : 'ready'}</span>${v.id === active ? '<span class="pill">here</span>' : ''}<span class="rm-spacer"></span><button class="rm-btn go" ${s.busy ? 'disabled' : ''}>Go</button><button class="rm-btn validate" ${!v.calibrated || busy ? 'disabled' : ''}>${v.needsReview ? 'Replace points' : 'Check accuracy'}</button><button class="rm-btn remove" aria-label="Remove ${esc(v.name)}">✕</button></li>`).join('');
    if (list.dataset.html !== rows) { list.innerHTML = rows || '<li class="rm-dim">No positions yet. Aim the camera, then save the view.</li>'; list.dataset.html = rows; }
    for (const b of document.querySelectorAll('#camera-controls .nudge, #position-save')) b.disabled = busy;
    follow.checked = !!s.follow?.on; follow.disabled = busy || s.views.length < 2;
    followNote.textContent = s.views.length < 2 ? '(save two positions first)' : s.busy === 'turning' ? 'turning…' : s.lastMove ? `last turned to ${s.lastMove.to}` : '';
    const calNote = $('position-calibrate-note');
    if (calNote) calNote.textContent = active && !s.views.find((v) => v.id === active)?.calibrated ? 'Match four floor points and one independent check point for this view below.' : '';
  }

  async function act(body, done) {
    if (acting) return; acting = true;
    try { room = await api('room', { action: 'camera', cameraId: cam(), ...body }); status = room.tracking?.cameraControl || status; render(); draw(); if (done) toast(done); return true; }
    catch (e) { toast(e.message); refresh(); return false; }
    finally { acting = false; }
  }
  const STEP = { small: 0.02, large: 0.08 };
  holdToStep(controls, '.nudge', (b) => {
    const k = STEP[$('nudge-size').value] || 0.02, [dx, dy] = b.dataset.dir.split(',').map(Number);
    return act({ op: 'nudge', dx: dx * k, dy: dy * k });
  });
  $('position-save').onclick = () => { const name = $('position-name').value.trim(); if (!name) return toast('Name this position.'); act({ op: 'save', name }, `Saved “${name}”`).then(() => { $('position-name').value = ''; }); };
  list.onclick = (e) => {
    const li = e.target.closest('li[data-id]'); if (!li) return;
    if (e.target.closest('.validate')) {
      if (mine()?.active?.viewId === li.dataset.id) openCalibration();
      else act({ op: 'goto', viewId: li.dataset.id }).then(ok => { if (ok) openCalibration(); });
    }
    if (e.target.closest('.go')) act({ op: 'goto', viewId: li.dataset.id });
    if (e.target.closest('.remove') && confirm('Remove this camera position and its calibration?')) act({ op: 'remove', viewId: li.dataset.id });
  };
  follow.onchange = () => act({ op: 'follow', on: follow.checked, wanted: $('follow-who').value });
  $('follow-who').addEventListener('change', () => { if (follow.checked) act({ op: 'follow', on: true, wanted: $('follow-who').value }); });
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
