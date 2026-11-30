// Scores page: the automatic scores Mother runs by itself (Describing, …), with their settings and controls.
// Same API as the desk's score panel (/api/scores); either place can start, steer or stop a score.
(() => {
  const key = new URLSearchParams(location.search).get('k') || '';
  const api = (body) => fetch('/api/scores' + (key ? '?k=' + encodeURIComponent(key) : ''), body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    .then((r) => r.json()).then((j) => { if (j.error) throw Error(j.error); return j; });
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const box = document.getElementById('auto-scores');
  const say = (m) => { const t = document.getElementById('toast'); if (t) { t.textContent = m; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 4000); } else alert(m); };
  const mmss = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  let last = null;
  function paint(d) {
    last = d;
    const editing = document.activeElement?.closest?.('#auto-scores select');
    if (editing) return;
    box.innerHTML = (d.scores || []).map((sc) => {
      const on = d.running && d.id === sc.id, other = d.running && !on;
      const vals = on ? d.params : {};
      const params = (sc.params || []).map((p) => `<label>${esc(p.label)}<select data-score="${esc(sc.id)}" data-k="${esc(p.key)}" ${(on && !p.live) || other ? 'disabled' : ''}>${p.options.map((o) => `<option value="${esc(o.value)}" ${String(vals?.[p.key] ?? p.default) === String(o.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>`).join('');
      const status = on ? `<p class="hint"><b>${d.held ? 'Held · ' : 'Running · '}${esc(d.movement)}</b> · ${mmss(d.elapsed)} of ${d.minutes}:00 (${d.progress}%)</p>` +
        (d.phones || []).map((p) => `<p class="hint">Phone ${p.id} (${p.lines} lines): “${esc(p.last || '…')}”</p>`).join('') : '';
      const buttons = on ? `<button data-op="${d.held ? 'resume' : 'hold'}">${d.held ? 'Resume' : 'Hold'}</button><button data-op="next">Next movement ›</button><button data-op="stop">Stop</button>`
        : `<button class="primary" data-start="${esc(sc.id)}" ${other ? 'disabled title="Another score is running"' : ''}>▶ Start</button>`;
      return `<div class="panel"><div class="row between"><h2>${esc(sc.title)}</h2><span class="badge">${on ? (d.held ? 'Held' : 'Running') : 'Automatic'}</span></div><p>${esc(sc.about)}</p>
        <div class="row actions score-params">${params}</div><div class="row actions">${buttons}</div>${status}
        <p class="hint divider">Runs on every phone whose visit has started. Lines go only to each participant's own earpiece. “Comments” and “Tone” can be changed while it runs; the desk's score panel shows the same score.</p></div>`;
    }).join('') || '<div class="panel"><p>No automatic scores are installed.</p></div>';
  }
  const values = (id) => Object.fromEntries([...box.querySelectorAll(`select[data-score="${id}"]`)].map((x) => [x.dataset.k, x.value]));
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.start) return api({ op: 'start', id: b.dataset.start, params: values(b.dataset.start) }).then(paint).catch((x) => say(x.message));
    if (b.dataset.op === 'stop' && !confirm('Stop the automatic score?')) return;
    if (b.dataset.op) api({ op: b.dataset.op }).then(paint).catch((x) => say(x.message));
  });
  box.addEventListener('change', (e) => {
    const s = e.target.closest('select'); if (!s) return;
    if (last?.running && last.id === s.dataset.score) api({ op: 'set', params: values(s.dataset.score) }).then(paint).catch((x) => say(x.message));
  });
  const poll = () => api().then(paint).catch((x) => { box.innerHTML = `<div class="panel"><p>Could not load scores: ${esc(x.message)}</p></div>`; });
  poll(); setInterval(() => { if (!document.activeElement?.closest?.('#auto-scores select')) poll(); }, 2000);
})();
