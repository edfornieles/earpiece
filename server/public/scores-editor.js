// The Sequences page: name, notes, and cue by cue what each phone does. Composing only: sequences are run from
// the live desk (choose the sequence → Play). The score library has its own page (score-library.html).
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
    $('seq-list').innerHTML = `<button class="seq-new" data-new>＋ New sequence</button>` + (seqs.length ? seqs.map((q, i) =>
      `<button class="seq-item ${cur?.id === q.id ? 'on' : ''}" data-open="${q.id}"><span class="n">${String(i + 1).padStart(2, '0')}</span><b>${esc(q.title)}</b><span>${esc(summary(q))}</span><small>Saved ${new Date(q.updated).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</small></button>`).join('')
      : '<p class="none">No sequences yet. Start one here, or from the Score library.</p>');
  }

  // ---- the editor ----
  function renderEditor() {
    if (!cur) { $('seq-edit').innerHTML = '<p class="last">Choose a sequence, or start a new one.</p>'; return; }
    const voiceOpts = (p) => [{ value: '', label: `Phone's own (${S.voiceOf?.[p] || S.voices[0] || 'default'})` }, ...S.voices.map((v) => ({ value: v, label: v }))];
    const rows = slots().map((p) => {
      const ph = st().phones[p] || { score: '' }, sc = ph.score ? scoreById(ph.score) : null;
      const role = sc?.roles ? select(`data-f="role" data-p="${p}"`, [{ value: '', label: 'Choose a role' }, ...sc.roles.map((r) => ({ value: r.key, label: r.label }))], ph.role || '') : '';
      const settings = !sc ? '<span class="quiet">No score: Mother as usual</span>' : sc.roles ? '<span class="quiet">Uses the shared settings below</span>'
        : sc.params.map((q) => `<label>${esc(q.label)} ${select(`data-f="param" data-p="${p}" data-k="${esc(q.key)}"`, q.options, ph.params?.[q.key] ?? q.default)}</label>`).join('');
      return `<div class="ph-row ${sc ? 'set' : ''}"><span class="pn">${p}<small>Phone</small></span>
        <div class="ph-main"><label>Score ${select(`data-f="score" data-p="${p}"`, [{ value: '', label: 'No score' }, ...S.scores.map((s) => ({ value: s.id, label: s.title }))], ph.score)}</label>
        ${sc?.roles ? `<label>Role ${role}</label>` : ''}${sc ? `<label>Voice ${select(`data-f="voice" data-p="${p}"`, voiceOpts(p), ph.voice || '')}</label>` : ''}</div>
        <div class="ph-settings">${settings}</div></div>`;
    }).join('');
    const groups = [...new Set(Object.values(st().phones).map((v) => v.score).filter((id) => scoreById(id)?.roles))].map((id) => {
      const sc = scoreById(id), vals = (st().group[id] ||= defaults(sc));
      const cast = sc.roles.map((r) => { const ps = Object.entries(st().phones).filter(([, v]) => v.score === id && v.role === r.key).map(([n]) => n);
        const bad = ps.length < (r.min ?? 0) || ps.length > (r.max ?? 99);
        return `<span class="${bad ? 'warn' : ''}">${esc(r.label)}: ${ps.length ? ps.map((n) => 'phone ' + n).join(', ') : r.min ? 'needed' : 'none'}</span>`; }).join('');
      return `<div class="group-box"><h3>${esc(sc.title)}: shared settings</h3><div class="row">${sc.params.map((q) => `<label>${esc(q.label)} ${select(`data-f="gparam" data-s="${id}" data-k="${esc(q.key)}"`, q.options, vals[q.key] ?? q.default)}</label>`).join('')}</div><div class="cast">${cast}</div></div>`;
    }).join('');
    const cues = cur.steps.map((step, i) => `<button class="cue ${i === cur.si ? 'on' : ''}" data-step="${i}"><span class="n">${i + 1}</span><b>${esc(stepName(step))}</b><small>${i === cur.steps.length - 1 ? 'Last cue' : step.then === 'desk' ? 'Waits for GO' : 'Follows on →'}</small></button>`).join('');
    $('seq-edit').innerHTML = `
      <div class="block"><textarea id="seq-title" rows="1" maxlength="120" aria-label="Name" placeholder="Untitled sequence">${esc(cur.title)}</textarea></div>
      <div class="block"><label for="seq-notes" class="lbl">Notes for the team</label><textarea id="seq-notes" rows="3" placeholder="What it is for, what participants are told before they enter, how the voices differ, care and safety, what to check (props, the drawer)…">${esc(cur.notes)}</textarea></div>
      <div class="cue-head"><h2>Cues</h2></div>
      <div class="cues">${cues}<button class="cue add" data-addstep><span class="n">${cur.steps.length + 1}</span><b>＋ Add a cue</b></button></div>
      <div class="cue-head"><h2>Cue ${cur.si + 1}: phones</h2>${cur.steps.length > 1 ? '<button data-delstep>Remove this cue</button>' : ''}</div>
      <div class="phones">${rows}</div>
      ${groups}
      ${cur.si < cur.steps.length - 1 ? `<div class="then"><span class="big">When cue ${cur.si + 1} ends, ${select('data-f="then"', [{ value: 'auto', label: 'go straight on to cue ' + (cur.si + 2) }, { value: 'desk', label: 'wait for GO' }], st().then)}</span>
        <label for="bridge" class="lbl">Bridge line: what Mother says to everyone before cue ${cur.si + 2} (optional)</label><input id="bridge" maxlength="400" placeholder="Stay where you are. Something is about to change." value="${esc(st().bridge)}"></div>`
        : `<p class="last">${cur.steps.length > 1 ? 'Last cue: when it ends, the performance ends.' : 'Add a cue to follow this score with another.'}</p>`}
      <div class="acts" id="seq-actions"></div>`;
    fitTitle(); renderActions();
  }
  function fitTitle() { const t = $('seq-title'); if (!t) return; t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; }
  function renderActions() {
    const a = $('seq-actions'); if (!a) return;
    a.innerHTML = `<button class="save" data-save>${cur.id ? 'Save changes' : 'Save sequence'}</button>${cur.id ? '<button class="txt" data-saveas>Save as new</button><button class="txt" data-del>Delete</button>' : ''}
      <span class="state">${dirty ? 'Unsaved changes' : cur.id ? 'Saved' : ''}</span><span class="grow">To run it: Live desk → choose the sequence → Play.</span>`;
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
    if (e.target.id === 'seq-title') { e.target.value = e.target.value.replace(/\n/g, ' '); cur.title = e.target.value; fitTitle(); touch(); }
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
    if (S.runs?.length || S.sequence?.playing) $('running').hidden = false;
  }).catch((e) => { $('seq-edit').innerHTML = `<p class="last">Could not load scores: ${esc(e.message)}</p>`; });
})();
