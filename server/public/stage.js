// The live desk, mission-control style: one tile per participant, the cameras, and one sequence bar.
// Live data comes over the same connection the full desk uses (state, transcript, score, cameras, participants).
(() => {
  const KEY = new URLSearchParams(location.search).get('k') || '';
  const q = (path, body) => fetch(path + (KEY ? '?k=' + encodeURIComponent(KEY) : ''), body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    .then((r) => r.json()).then((j) => { if (j.error) throw Error(j.error); return j; });
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const toast = (m) => { const t = $('toast'); t.textContent = m; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 3200); };
  for (const a of document.querySelectorAll('[data-to]')) a.href = a.dataset.to + (KEY ? '?k=' + encodeURIComponent(KEY) : '');

  let ws = null, status = null, scores = null, seqs = [], picked = '', slots = 4;
  const phones = new Map();   // id -> { st, connected, name, heard: [], said: [] }
  const phone = (id) => { if (!phones.has(id)) phones.set(id, { st: {}, connected: false, name: '', heard: [], said: [] }); return phones.get(id); };
  const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); else toast('Not connected to Mother.'); };

  // ---- session ----
  function paintSession() {
    const rec = status && !status.standby, t = $('session-text');
    t.className = rec ? 'rec' : '';
    t.textContent = !status ? 'Connecting…' : rec ? `Recording${status.title ? ' · ' + status.title : ''}` : 'Standby · not recording';
    const b = $('session-btn'); b.hidden = !status; b.textContent = rec ? 'End session' : 'Start session';
  }
  $('session-btn').onclick = () => {
    if (status?.standby) { if (confirm('Start the session? Mother restarts in recording mode (about 10 s); phones reconnect by themselves.')) send({ type: 'startSession' }); }
    else if (confirm('End the session? It is saved, and Mother goes back to standby.')) send({ type: 'endSession' });
  };
  setInterval(() => { $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }, 1000);

  // ---- the show: GO stands by the next cue ----
  // Before a sequence plays, GO plays it; while it plays, GO starts the next cue (cutting the current one short if
  // it is still running); on the last cue there is nothing to go to. End performance and Stop now sit beside it.
  const title = (id) => scores?.scores.find((s) => s.id === id)?.title || id;
  const stepsOf = (seq) => seq ? (seq.steps?.length ? seq.steps : [{ phones: seq.phones, then: 'auto' }]) : [];
  const names = (st) => [...new Set(Object.values(st?.phones || {}).filter(Boolean).map((v) => title(v.score)))].join(' + ') || 'empty';
  let goAction = null;
  function paintSeq() {
    const Q = scores?.sequence || {}, playing = !!Q.playing, running = !!scores?.runs?.length;
    const sel = $('seq-pick');
    const opts = `<option value="">${seqs.length ? 'Choose a sequence…' : 'No sequences yet: make one on the Sequences page'}</option>` + seqs.map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`).join('');
    if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
    if (playing) picked = Q.id;
    sel.value = picked; sel.disabled = playing;
    const seq = seqs.find((s) => s.id === picked), steps = stepsOf(seq);
    $('cues').innerHTML = steps.map((st, i) => {
      const cls = playing ? (i + 1 === Q.step ? 'now' : i + 1 < Q.step ? 'done' : '') : '';
      return `<div class="cue ${cls}"><span class="n">${i + 1}</span><b>${esc(names(st))}</b><small>${i === steps.length - 1 ? 'Last cue' : st.then === 'desk' ? 'Waits for GO' : 'Follows on →'}</small></div>`;
    }).join('');
    let label = 'Choose a sequence', head = 'Nothing standing by', sub = '';
    goAction = null;
    if (playing) {
      const nxt = Q.step < Q.steps ? Q.step + 1 : 0;
      if (Q.ending) { label = 'Ending'; head = 'Closing lines…'; sub = 'Everyone hears their score\'s closing line, then it stops.'; }
      else if (Q.error) { label = 'Problem'; head = `Cue ${Q.step}: ${names(steps[Q.step - 1])}`; sub = '⚠ ' + Q.error; if (nxt) goAction = 'next'; }
      else if (Q.waiting && nxt) { label = 'Standing by'; head = `${nxt} · ${names(steps[nxt - 1])}`; sub = `Cue ${Q.step} has finished. GO when the room is ready.`; goAction = 'next'; }
      else if (nxt) { label = `Now · cue ${Q.step} of ${Q.steps}`; head = `${Q.step} · ${names(steps[Q.step - 1])}`; sub = `Next: ${nxt} · ${names(steps[nxt - 1])}, ${steps[Q.step - 1]?.then === 'desk' ? 'waits for GO' : 'follows on by itself'}. GO now cuts cue ${Q.step} short.`; goAction = 'next'; }
      else { label = `Now · last cue`; head = `${Q.step} · ${names(steps[Q.step - 1])}`; sub = 'When it ends, the performance ends.'; }
    } else if (running) { label = 'Scores running'; head = 'Started outside a sequence'; sub = 'From the Full desk or a phone. End performance or Stop now still work.'; }
    else if (seq) { label = 'Standing by'; head = `1 · ${names(steps[0])}`; sub = `${seq.title} · ${steps.length} cue${steps.length > 1 ? 's' : ''}. GO starts it.`; goAction = 'play'; }
    $('now-label').textContent = label; $('now-title').textContent = head; $('now-sub').textContent = sub;
    $('go').disabled = !goAction;
    $('b-end').disabled = !(playing || running) || Q.ending; $('b-stop').disabled = !(playing || running);
    $('b-notes').hidden = !seq?.notes; $('notes').textContent = seq?.notes || '';
    if (!seq?.notes) $('notes').hidden = true;
  }
  $('seq-pick').onchange = (e) => { picked = e.target.value; paintSeq(); };
  $('b-notes').onclick = () => { $('notes').hidden = !$('notes').hidden; };
  const seqGo = (body) => q('/api/sequences', body).then(refresh).catch((e) => toast(e.message));
  const go = () => {
    if (goAction === 'play') return seqGo({ op: 'play', id: picked });
    if (goAction === 'next') { const Q = scores?.sequence || {}; if (!Q.waiting && !confirm(`Cue ${Q.step} is still running. Cut it short and GO to cue ${Q.step + 1}?`)) return; return seqGo({ op: 'nextStep' }); }
  };
  $('go').onclick = go;
  document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(document.activeElement?.tagName || '') && !$('go').disabled) { e.preventDefault(); go(); } });
  $('b-end').onclick = () => { if (confirm('End the performance? Everyone hears their closing line, then it stops.')) seqGo({ op: 'end' }); };
  $('b-stop').onclick = () => { if (confirm('Stop everything now, without closing lines?')) seqGo({ op: 'stop' }); };

  // ---- participant tiles ----
  function tileHtml(id) {
    const p = phone(id), st = p.st, run = scores?.runs?.find((r) => r.phone === id), rec = status && !status.standby;
    if (!p.connected && !run) return `<article class="tile slim" data-id="${id}"><span class="num">${id}</span><b>${esc(p.name || `Phone ${id}`)}</b><span>not connected</span></article>`;
    // problems are inverted, so they show without colour
    const status2 = [
      st.headset ? `<span class="ok">Earbuds</span>` : `<span class="inv">No earbuds</span>`,
      st.waiting === false ? `<span class="ok">Visit on</span>` : `<span>Waiting</span>`,
      st.mode === 'auto' ? `<span class="ok">Mother on</span>` : `<span>Mother off</span>`,
      st.held ? `<span class="inv">Held</span>` : '',
    ].join('');
    const score = run ? `<div class="score"><b>${esc(run.title)}</b>${run.roleLabel ? ' · ' + esc(run.roleLabel) : ''} · ${esc(run.movement)} · ${mmss(run.elapsed)} / ${run.minutes}:00${run.held ? ' · held' : ''}<div class="bar"><i style="width:${run.progress}%"></i></div></div>`
      : `<div class="score">No score · Mother as usual</div>`;
    const heard = p.heard.slice(-2).reverse(), said = p.said.slice(-1);
    const feed = heard.map((l, i) => `<div class="line ${i ? 'old' : ''}"><small>Heard</small>${esc(l)}</div>`).join('') + said.map((l) => `<div class="line said"><small>Said</small>${esc(l)}</div>`).join('');
    const talking = st.speaking ? 'talking' : st.listening ? 'hearing' : '';
    return `<article class="tile ${talking}" data-id="${id}">
      <div class="th"><span class="num">${id}</span><div class="who"><b>${esc(p.name || st.name || `Phone ${id}`)}</b><span>${esc(st.headsetName || '')}${st.voice ? (st.headsetName ? ' · ' : '') + esc(st.voice) : ''}</span></div></div>
      <div class="status">${status2}</div>
      ${run?.tag ? `<span class="tag">${esc(run.tag)}</span>` : ''}
      ${score}
      <div class="feed">${feed || '<span class="empty">Nothing said yet.</span>'}</div>
      <div class="say"><input data-say="${id}" placeholder="Say to phone ${id}…" maxlength="400"><button data-sayb="${id}">Say</button></div>
      <div class="acts">
        ${rec && st.waiting !== false ? `<button data-visit="${id}">Start visit</button>` : ''}
        <button data-mode="${id}">${st.mode === 'auto' ? 'Mother off' : 'Mother on'}</button>
        ${run ? `<button data-hold="${id}">${run.held ? 'Resume' : 'Hold'}</button>` : ''}
      </div></article>`;
  }
  function paintTiles() {
    const box = $('tiles'), focused = document.activeElement?.dataset?.say;
    const keep = focused ? { id: focused, value: document.activeElement.value, pos: document.activeElement.selectionStart } : null;
    const ids = [...new Set([...Array.from({ length: slots }, (_, i) => i + 1), ...phones.keys()])].sort((a, b) => a - b);
    box.innerHTML = ids.map(tileHtml).join('');
    if (keep) { const el = box.querySelector(`[data-say="${keep.id}"]`); if (el) { el.value = keep.value; el.focus(); el.setSelectionRange(keep.pos, keep.pos); } }
  }
  let painting = 0; const repaint = () => { cancelAnimationFrame(painting); painting = requestAnimationFrame(() => { paintTiles(); paintSeq(); }); };
  const sayTo = (id, input) => { const t = input.value.trim(); if (!t) return; send({ type: 'speak', id, text: t }); input.value = ''; };
  $('tiles').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.dataset.say) sayTo(Number(e.target.dataset.say), e.target); });
  $('tiles').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.sayb) return sayTo(Number(b.dataset.sayb), $('tiles').querySelector(`[data-say="${b.dataset.sayb}"]`));
    if (b.dataset.visit) return send({ type: 'visitStart', phone: Number(b.dataset.visit) });
    if (b.dataset.mode) { const id = Number(b.dataset.mode); return send({ type: 'mode', id, mode: phone(id).st.mode === 'auto' ? 'off' : 'auto' }); }
    if (b.dataset.hold) { const id = Number(b.dataset.hold), run = scores?.runs?.find((r) => r.phone === id); return q('/api/scores', { op: run?.held ? 'resume' : 'hold', phone: id }).then(refresh).catch((x) => toast(x.message)); }
  });
  const sayAll = () => { const t = $('say-all').value.trim(); if (!t) return; send({ type: 'speak', id: 0, text: t, room: false, phones: true }); $('say-all').value = ''; };
  $('say-all-go').onclick = sayAll; $('say-all').onkeydown = (e) => { if (e.key === 'Enter') sayAll(); };

  // ---- cameras ----
  // Thumbnails are single pictures refreshed every second: browsers allow only ~6 open connections to one site,
  // and live streams would use them all up (with the full desk open too, pages stop loading). The enlarged view streams.
  let camIds = '';
  function paintCams(list) {
    const ids = list.map((c) => c.id + (c.live ? '' : '!')).join(',');
    if (ids === camIds) return; camIds = ids;
    $('cams').innerHTML = list.map((c) => `<div class="cam ${c.live === false ? 'dead' : ''}" data-cam="${esc(c.id)}"><img alt=""><span>${esc(c.name)}</span></div>`).join('');
    refreshCams();
  }
  function refreshCams() {
    if (document.hidden) return;
    for (const el of $('cams').querySelectorAll('[data-cam]')) {
      if (el.classList.contains('dead')) continue;
      const img = el.querySelector('img'); if (img.dataset.busy) continue;
      const next = new Image(); img.dataset.busy = '1';
      next.onload = () => { img.src = next.src; delete img.dataset.busy; }; next.onerror = () => { delete img.dataset.busy; };
      next.src = `/cam/${encodeURIComponent(el.dataset.cam)}.jpg?k=${encodeURIComponent(KEY)}&t=${Date.now()}`;
    }
  }
  setInterval(refreshCams, 1000);
  $('cams').onclick = (e) => { const c = e.target.closest('[data-cam]'); if (!c) return; $('zoom').querySelector('img').src = `/cam/${encodeURIComponent(c.dataset.cam)}.mjpg?k=${encodeURIComponent(KEY)}`; $('zoom').hidden = false; };
  $('zoom').onclick = () => { $('zoom').hidden = true; $('zoom').querySelector('img').src = ''; };

  // ---- live connection ----
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?role=control&k=${encodeURIComponent(KEY)}`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => refresh();
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;   // participants' audio: the full desk plays it
      const m = JSON.parse(e.data);
      if (m.type === 'state') { const p = phone(m.id); p.st = m; if (m.name) p.name = m.name; repaint(); }
      if (m.type === 'participants') { const on = new Set(m.list.map((x) => x.id)); for (const [id, p] of phones) p.connected = on.has(id); for (const x of m.list) { const p = phone(x.id); p.connected = true; p.name = x.name || p.name; } repaint(); }
      if (m.type === 'transcript') { const p = phone(m.id); (m.who === 'participant' ? p.said : p.heard).push(m.text); if (p.heard.length > 20) p.heard.shift(); if (p.said.length > 20) p.said.shift(); repaint(); }
      if (m.type === 'score') { scores = { ...(scores || {}), ...m }; repaint(); }
      if (m.type === 'cameras') paintCams(m.list || []);
      if (m.type === 'error') toast('⚠ ' + (m.id ? `Phone ${m.id}: ` : '') + m.text);
      if (m.type === 'sessionStarting') toast('Starting the session: recording in a few seconds…');
      if (m.type === 'sessionEnding') toast('Saving the session: back to standby in a few seconds…');
    };
    ws.onclose = () => { setTimeout(connect, 2000); };
  }
  function refresh() {
    return Promise.all([q('/api/status'), q('/api/scores'), q('/api/sequences'), q('/api/diagnostics').catch(() => null)]).then(([s, sc, sq, dg]) => {
      status = s; scores = sc; seqs = sq.sequences || [];
      slots = Math.max(sc.slots || 4, ...(s.phonesConnected || []));
      const on = new Set(s.phonesConnected || []);
      for (const id of on) phone(id).connected = true;
      for (const [id, p] of phones) p.connected = on.has(id);
      for (const d of dg?.phones || []) { const p = phone(d.id); p.connected = d.connected; p.st = { ...p.st, headset: d.headset, headsetName: d.headsetName, waiting: d.waiting }; }
      paintSession(); repaint();
      q('/api/room').then((r) => paintCams(r.cameras || [])).catch(() => {});
    }).catch((e) => toast('Could not reach Mother: ' + e.message));
  }
  connect();
  setInterval(() => { if (scores?.runs?.length || scores?.sequence?.playing) q('/api/scores').then((sc) => { scores = sc; repaint(); }).catch(() => {}); }, 1500);
  setInterval(() => q('/api/status').then((s) => { status = s; paintSession(); }).catch(() => {}), 5000);
})();
