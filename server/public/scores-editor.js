// The Scores page: the score library, and the sequence editor (name, notes, and what each phone does).
// Composing only: sequences are run from the live desk (Scores panel → Load a sequence → Start).
(function () {
  const key = new URLSearchParams(location.search).get('k') || '';
  const q = (path, body) => fetch(path + (key ? '?k=' + encodeURIComponent(key) : ''), body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    .then((r) => r.json()).then((j) => { if (j.error) throw Error(j.error); return j; });
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const $ = (id) => document.getElementById(id);
  const toast = (m) => { const t = $('toast'); if (!t) return alert(m); t.textContent = m; t.classList.add('show'); t.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(() => { t.style.display = 'none'; }, 2600); };
  const select = (attrs, options, value) => `<select ${attrs}>${options.map((o) => `<option value="${esc(o.value)}" ${String(value) === String(o.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;

  let S = null, seqs = [], cur = null, dirty = false;   // S: /api/scores; cur: the sequence being edited
  const scoreById = (id) => S.scores.find((x) => x.id === id);
  const defaults = (sc) => Object.fromEntries(sc.params.map((p) => [p.key, p.default]));
  const slots = () => Array.from({ length: Math.max(S.slots || 4, ...(cur?.steps || []).flatMap((t) => Object.keys(t.phones).map(Number))) }, (_, i) => i + 1);
  const blank = () => ({ id: null, title: '', notes: '', steps: [newStep()], si: 0 });
  const fromSaved = (q) => {
    const c = { id: q.id, title: q.title, notes: q.notes || '', steps: [], si: 0, updated: q.updated };
    for (const step of (q.steps?.length ? q.steps : [{ phones: q.phones, then: 'auto', bridge: '' }])) {
      const t = { phones: {}, group: {}, then: step.then || 'auto', bridge: step.bridge || '' };
      for (const [n, v] of Object.entries(step.phones || {})) if (v) {
        t.phones[n] = { score: v.score, params: { ...v.params }, voice: v.voice || '', role: v.role || '' };
        if (v.role) t.group[v.score] = { ...v.params };
      }
      c.steps.push(t);
    }
    if (!c.steps.length) c.steps.push({ phones: {}, group: {}, then: 'auto', bridge: '' });
    return c;
  };
  const summary = (q) => {
    const steps = q.steps?.length ? q.steps : [{ phones: q.phones }];
    const one = (step) => { const ps = Object.values(step.phones || {}).filter(Boolean); if (!ps.length) return 'nothing'; const by = {};
      for (const p of ps) (by[p.score] ||= []).push(p);
      return Object.entries(by).map(([id, list]) => { const sc = S && scoreById(id); const t = sc?.title || id; return sc?.roles ? `${t} · ${list.length} people` : `${t} × ${list.length}`; }).join(' + '); };
    return steps.map(one).join(' → ');
  };
  const touch = () => { dirty = true; renderActions(); };
  const st = () => cur.steps[cur.si];   // the step being edited
  const newStep = () => ({ phones: {}, group: {}, then: 'auto', bridge: '' });
  const stepName = (step) => [...new Set(Object.values(step.phones).filter((v) => v?.score).map((v) => scoreById(v.score)?.title || v.score))].join(' + ') || 'empty';

  // ---- library ----
  function renderLibrary() {
    if (!$('lib')) return;   // the library has its own page now (score-library.html)
    $('lib').innerHTML = S.scores.map((sc) => {
      const who = sc.roles ? sc.roles.map((r) => `${r.min === r.max ? r.min : `${r.min}–${r.max}`} ${esc(r.label)}`).join(' · ') : 'One person per phone; each phone runs its own copy';
      return `<article class="sc-card"><div class="sc-kind">${sc.roles ? 'Group score' : 'Solo score'}</div><h2>${esc(sc.title)}</h2><p>${esc(sc.about)}</p>
        <dl><dt>Who</dt><dd>${who}</dd><dt>Settings</dt><dd>${sc.params.map((p) => esc(p.label)).join(', ')}</dd></dl>
        <button data-use="${sc.id}">New sequence with ${esc(sc.title)}</button></article>`;
    }).join('');
  }

  // ---- saved sequences ----
  function renderList() {
    $('seq-list').innerHTML = `<button class="primary seq-new" data-new>＋ New sequence</button>` + (seqs.length ? seqs.map((q) =>
      `<button class="seq-item ${cur?.id === q.id ? 'on' : ''}" data-open="${q.id}"><b>${esc(q.title)}</b><span>${esc(summary(q))}</span><small>Saved ${new Date(q.updated).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</small></button>`).join('')
      : '<p class="hint">No sequences yet. Start one from a score above, or with “New sequence”.</p>');
  }

  // ---- the editor ----
  function renderEditor() {
    if (!cur) { $('seq-edit').innerHTML = '<p class="hint">Choose a sequence on the left, or start a new one.</p>'; return; }
    const voiceOpts = (p) => [{ value: '', label: `Phone's own (${S.voiceOf?.[p] || S.voices[0] || 'default'})` }, ...S.voices.map((v) => ({ value: v, label: v }))];
    const rows = slots().map((p) => {
      const ph = st().phones[p] || { score: '' }, sc = ph.score ? scoreById(ph.score) : null;
      const role = sc?.roles ? select(`data-f="role" data-p="${p}"`, [{ value: '', label: 'Choose…' }, ...sc.roles.map((r) => ({ value: r.key, label: r.label }))], ph.role || '') : '<span class="hint">—</span>';
      const settings = !sc ? '<span class="hint">Mother as usual</span>' : sc.roles ? '<span class="hint">Uses the shared settings below</span>'
        : sc.params.map((q) => `<label class="inline">${esc(q.label)} ${select(`data-f="param" data-p="${p}" data-k="${esc(q.key)}"`, q.options, ph.params?.[q.key] ?? q.default)}</label>`).join('');
      return `<div class="ph-row ${sc ? 'set' : ''}"><b class="ph-name">Phone ${p}</b>
        <label class="inline">Score ${select(`data-f="score" data-p="${p}"`, [{ value: '', label: 'No score' }, ...S.scores.map((s) => ({ value: s.id, label: s.title }))], ph.score)}</label>
        ${sc?.roles ? `<label class="inline">Role ${role}</label>` : ''}${sc ? `<label class="inline">Voice ${select(`data-f="voice" data-p="${p}"`, voiceOpts(p), ph.voice || '')}</label>` : ''}
        <div class="ph-settings">${settings}</div></div>`;
    }).join('');
    const groups = [...new Set(Object.values(st().phones).map((v) => v.score).filter((id) => scoreById(id)?.roles))].map((id) => {
      const sc = scoreById(id), vals = (st().group[id] ||= defaults(sc));
      const cast = sc.roles.map((r) => { const ps = Object.entries(st().phones).filter(([, v]) => v.score === id && v.role === r.key).map(([n]) => n);
        const bad = ps.length < (r.min ?? 0) || ps.length > (r.max ?? 99);
        return `<span class="${bad ? 'warn' : ''}">${esc(r.label)}: ${ps.length ? ps.map((n) => 'phone ' + n).join(', ') : r.min ? 'needed' : 'none'}</span>`; }).join('');
      return `<div class="group-box"><h3>${esc(sc.title)} · shared settings</h3><div class="row">${sc.params.map((q) => `<label class="inline">${esc(q.label)} ${select(`data-f="gparam" data-s="${id}" data-k="${esc(q.key)}"`, q.options, vals[q.key] ?? q.default)}</label>`).join('')}</div><div class="cast">${cast}</div></div>`;
    }).join('');
    $('seq-edit').innerHTML = `
      <label for="seq-title">Name</label><input id="seq-title" maxlength="120" placeholder="e.g. Two strangers, one confession" value="${esc(cur.title)}">
      <label for="seq-notes" class="gap">Notes for the team</label>
      <textarea id="seq-notes" rows="4" placeholder="What the sequence is for, what participants are told before they enter, how the voices differ, care and safety, what to watch for…">${esc(cur.notes)}</textarea>
      <h3 class="gap">Steps</h3>
      <div class="steps">${cur.steps.map((step, i) => `<button class="step-tab ${i === cur.si ? 'on' : ''}" data-step="${i}"><small>Step ${i + 1}</small>${esc(stepName(step))}</button>${i < cur.steps.length - 1 ? `<span class="step-arrow" title="${step.then === 'desk' ? 'waits for the desk' : 'automatic'}">${step.then === 'desk' ? '⏸' : '→'}</span>` : ''}`).join('')}<button class="step-add" data-addstep>＋ Add step</button></div>
      <h3 class="gap">Step ${cur.si + 1}: phones${cur.steps.length > 1 ? ` <button class="step-del" data-delstep>Remove this step</button>` : ''}</h3>
      <div class="phones">${rows}</div>
      ${groups}
      ${cur.si < cur.steps.length - 1 ? `<div class="then-box"><label class="inline">When this step ends ${select('data-f="then"', [{ value: 'auto', label: 'go on to the next step automatically' }, { value: 'desk', label: 'wait until the desk presses Next step' }], st().then)}</label>
        <label for="bridge" class="gap">Bridge line (optional): what Mother says to everyone before step ${cur.si + 2}</label><input id="bridge" maxlength="400" placeholder="e.g. Stay where you are. Something is about to change." value="${esc(st().bridge)}"></div>`
        : `<p class="hint gap">${cur.steps.length > 1 ? 'Last step: when it ends, the performance ends.' : 'Add a step to link another score after this one.'}</p>`}
      <div class="row actions" id="seq-actions"></div>`;
    renderActions();
  }
  function renderActions() {
    const a = $('seq-actions'); if (!a) return;
    a.innerHTML = `<button class="primary" data-save>${cur.id ? 'Save changes' : 'Save sequence'}</button>${cur.id ? '<button data-saveas>Save as new</button><button data-del>Delete</button>' : ''}
      <span class="hint">${dirty ? 'Unsaved changes' : cur.id ? 'Saved' : ''}</span><span class="hint grow" style="text-align:right">To run it: live desk → Scores → Load a sequence → Start.</span>`;
  }

  const open = (c) => { if (dirty && !confirm('Discard unsaved changes to this sequence?')) return false; cur = c; dirty = false; renderList(); renderEditor(); return true; };
  function useScore(id) {
    const sc = scoreById(id), c = blank(), order = sc.roles ? sc.roles.flatMap((r) => Array(r.max ?? 1).fill(r.key)) : [];
    c.title = sc.title;
    slots().slice(0, sc.roles ? order.length : 2).forEach((p, i) => { c.steps[0].phones[p] = { score: id, params: defaults(sc), voice: '', role: order[i] || '' }; });
    if (sc.roles) c.steps[0].group[id] = defaults(sc);
    if (open(c)) { dirty = true; renderActions(); $('seq-title').focus(); $('sequences').scrollIntoView({ behavior: 'smooth' }); }
  }
  function payload(asNew) {
    const steps = cur.steps.map((step) => {
      const phones = {};
      for (const p of slots()) { const v = step.phones[p]; if (!v?.score) { phones[p] = null; continue; }
        const sc = scoreById(v.score); phones[p] = { score: v.score, params: sc.roles ? step.group[v.score] || defaults(sc) : v.params, voice: v.voice || '', role: v.role || undefined }; }
      return { phones, then: step.then || 'auto', bridge: step.bridge || '' };
    });
    return { id: asNew ? undefined : cur.id || undefined, title: cur.title.trim(), notes: cur.notes, steps };
  }
  function save(asNew) {
    if (!cur.title.trim()) { toast('Give the sequence a name.'); $('seq-title').focus(); return; }
    for (const [si, step] of cur.steps.entries()) for (const [id] of Object.entries(step.group)) { const sc = scoreById(id); if (!Object.values(step.phones).some((v) => v.score === id)) continue;
      for (const r of sc.roles) { const n = Object.values(step.phones).filter((v) => v.score === id && v.role === r.key).length;
        if (n < (r.min ?? 0)) { cur.si = si; renderEditor(); return toast(`Step ${si + 1}: ${sc.title} needs ${r.min > 1 ? r.min + ' phones as ' : 'a phone as '}${r.label}.`); }
        if (n > (r.max ?? 99)) { cur.si = si; renderEditor(); return toast(`Step ${si + 1}: ${sc.title} takes at most ${r.max} ${r.label}${r.max > 1 ? 's' : ''}.`); } } }
    q('/api/sequences', { op: 'save', sequence: payload(asNew) }).then((j) => { seqs = j.sequences; cur = fromSaved(j.saved); dirty = false; renderList(); renderEditor(); toast(`Saved “${j.saved.title}”.`); }).catch((e) => toast(e.message));
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.use) return useScore(b.dataset.use);
    if (b.dataset.step) { cur.si = Number(b.dataset.step); return renderEditor(); }
    if ('addstep' in b.dataset) { cur.steps.push(newStep()); cur.si = cur.steps.length - 1; touch(); return renderEditor(); }
    if ('delstep' in b.dataset) { if (!confirm(`Remove step ${cur.si + 1}?`)) return; cur.steps.splice(cur.si, 1); cur.si = Math.max(0, cur.si - 1); touch(); return renderEditor(); }
    if ('new' in b.dataset) { if (open(blank())) $('seq-title').focus(); return; }
    if (b.dataset.open) { const q2 = seqs.find((x) => x.id === b.dataset.open); if (q2) open(fromSaved(q2)); return; }
    if ('save' in b.dataset) return save(false);
    if ('saveas' in b.dataset) return save(true);
    if ('del' in b.dataset) { if (!confirm(`Delete the sequence “${cur.title}”? This can't be undone.`)) return;
      q('/api/sequences', { op: 'delete', id: cur.id }).then((j) => { seqs = j.sequences; dirty = false; cur = null; renderList(); renderEditor(); toast('Deleted.'); }).catch((x) => toast(x.message)); }
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'seq-title') { cur.title = e.target.value; touch(); }
    if (e.target.id === 'seq-notes') { cur.notes = e.target.value; touch(); }
    if (e.target.id === 'bridge') { st().bridge = e.target.value; touch(); }
  });
  document.addEventListener('change', (e) => {
    const s = e.target.closest('#seq-edit select[data-f]'); if (!s || !cur) return;
    if (s.dataset.f === 'then') { st().then = s.value; touch(); return renderEditor(); }
    const p = s.dataset.p, ph = (st().phones[p] ||= { score: '' });
    if (s.dataset.f === 'score') { const sc = scoreById(s.value);
      if (!sc) delete st().phones[p]; else { st().phones[p] = { score: sc.id, params: defaults(sc), voice: ph.voice || '', role: '' }; if (sc.roles) st().group[sc.id] ||= defaults(sc); }
      touch(); return renderEditor(); }
    if (s.dataset.f === 'role') { ph.role = s.value; touch(); return renderEditor(); }
    if (s.dataset.f === 'voice') ph.voice = s.value;
    if (s.dataset.f === 'param') (ph.params ||= {})[s.dataset.k] = s.value;
    if (s.dataset.f === 'gparam') (st().group[s.dataset.s] ||= {})[s.dataset.k] = s.value;
    touch();
  });
  window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

  Promise.all([q('/api/scores'), q('/api/sequences')]).then(([a, b]) => {
    S = a; S.voices ||= []; seqs = b.sequences || [];
    renderLibrary(); renderList();
    if ($('to-lib')) $('to-lib').href = '/score-library' + (key ? '?k=' + encodeURIComponent(key) : '');
    const fresh = new URLSearchParams(location.search).get('new');   // from the library: "New sequence with …"
    if (fresh && scoreById(fresh)) { useScore(fresh); history.replaceState(null, '', location.pathname + (key ? '?k=' + encodeURIComponent(key) : '')); return; }
    if (seqs.length) { cur = fromSaved(seqs.slice().sort((x, y) => y.updated.localeCompare(x.updated))[0]); renderList(); }
    renderEditor();
    if (S.runs?.length) $('running').hidden = false;
  }).catch((e) => { $('lib').innerHTML = `<p class="hint">Could not load scores: ${esc(e.message)}</p>`; });
})();
