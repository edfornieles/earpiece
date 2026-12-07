// The GO bar: choose a sequence, GO plays it, then GO starts each next cue; End performance and Stop now beside it.
// Used at the top of the live desk (control.html). The Show view (stage.html) has its own copy of the same logic.
//   ShowBar(element, { key, toast })
(function () {
  const css = `.gob{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:12px 28px;align-items:center;padding:20px 0 16px;border-bottom:2px solid var(--line,#000);margin-bottom:14px}
  .gob .go{font-weight:700;font-size:104px;line-height:.78;letter-spacing:-.08em;border:2px solid var(--fg,#000);padding:14px 20px 20px;min-width:200px;text-align:center;background:transparent;color:var(--fg,#000);cursor:pointer}
  .gob .go:not(:disabled):hover{background:var(--fg,#000);color:var(--bg,#fff)}.gob .go:disabled{opacity:.3;cursor:default}
  .gob small.l{display:block;font-size:12px;font-weight:700;color:var(--dim,#666);margin-bottom:6px}
  .gob b.t{display:block;font-size:clamp(26px,3vw,46px);line-height:.95;letter-spacing:-.045em}
  .gob span.s{display:block;margin-top:8px;color:var(--dim,#666);font-size:13px}
  .gob select{margin-top:12px;max-width:100%;font-weight:700}
  .gob .c{display:flex;flex-direction:column;gap:8px}.gob .c button{padding:10px 16px}
  .gob .c .stop{font-weight:400;color:var(--dim,#666)}.gob .c .nb{border:0;padding:2px 0;font-weight:400;text-decoration:underline;text-underline-offset:3px;color:var(--dim,#666)}
  .gob .cues{grid-column:1/-1;display:flex;border-top:1px solid var(--line,#000);overflow-x:auto}
  .gob .cue{flex:0 1 210px;min-width:120px;border-right:1px solid var(--line,#000);padding:8px 12px 10px;display:flex;flex-direction:column;gap:3px}
  .gob .cue .n{font-weight:700;font-size:42px;line-height:.8;letter-spacing:-.07em}.gob .cue b{font-size:13px;line-height:1.2}.gob .cue small{font-size:11px;color:var(--dim,#666);margin-top:auto}
  .gob .cue.now{background:var(--fg,#000);color:var(--bg,#fff)}.gob .cue.now small{color:inherit;opacity:.7}.gob .cue.done{opacity:.35}
  .gob .notes{grid-column:1/-1;border:1px solid var(--line,#000);padding:10px 14px;font-size:14px;line-height:1.45;white-space:pre-wrap}
  @media (max-width:760px){.gob{grid-template-columns:minmax(0,1fr)}.gob .go{font-size:80px;justify-self:start;min-width:0}.gob .c{flex-direction:row;flex-wrap:wrap}}`;
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  window.ShowBar = function (el, { key = '', toast = (m) => alert(m), spaceKey = true } = {}) {   // spaceKey: false on the desk, where space is push-to-talk
    if (!document.getElementById('gob-css')) { const st = document.createElement('style'); st.id = 'gob-css'; st.textContent = css; document.head.appendChild(st); }
    const q = (path, body) => fetch(path + (key ? '?k=' + encodeURIComponent(key) : ''), body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
      .then((r) => r.json()).then((j) => { if (j.error) throw Error(j.error); return j; });
    el.innerHTML = `<div class="gob"><button class="go">GO</button>
      <div><small class="l">Choose a sequence</small><b class="t">Nothing standing by</b><span class="s"></span><select aria-label="Sequence"></select></div>
      <div class="c"><button class="end" title="Everyone hears their closing line, then it stops">End performance</button><button class="stop" title="Cut everything at once">Stop now</button><button class="nb" hidden>Notes</button></div>
      <div class="cues"></div><div class="notes" hidden></div></div>`;
    const $ = (s) => el.querySelector(s);
    let scores = null, seqs = [], picked = '', action = null;
    const title = (id) => scores?.scores.find((s) => s.id === id)?.title || id;
    const stepsOf = (seq) => seq ? (seq.steps?.length ? seq.steps : [{ phones: seq.phones, then: 'auto' }]) : [];
    const names = (st) => [...new Set(Object.values(st?.phones || {}).filter(Boolean).map((v) => title(v.score)))].join(' + ') || 'empty';
    function paint() {
      if (!scores) return;
      const Q = scores.sequence || {}, playing = !!Q.playing, running = !!scores.runs?.length, sel = $('select');
      const opts = `<option value="">${seqs.length ? 'Choose a sequence…' : 'No sequences yet: make one on the Sequences page'}</option>` + seqs.map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`).join('');
      if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
      if (playing) picked = Q.id;
      if (document.activeElement !== sel) sel.value = picked;
      sel.disabled = playing;
      const seq = seqs.find((s) => s.id === picked), steps = stepsOf(seq);
      $('.cues').innerHTML = steps.map((st, i) => `<div class="cue ${playing ? (i + 1 === Q.step ? 'now' : i + 1 < Q.step ? 'done' : '') : ''}"><span class="n">${i + 1}</span><b>${esc(names(st))}</b><small>${i === steps.length - 1 ? 'Last cue' : st.then === 'desk' ? 'Waits for GO' : 'Follows on →'}</small></div>`).join('');
      let l = 'Choose a sequence', t = 'Nothing standing by', s = ''; action = null;
      if (playing) {
        const nxt = Q.step < Q.steps ? Q.step + 1 : 0;
        if (Q.ending) { l = 'Ending'; t = 'Closing lines…'; s = 'Everyone hears their score\'s closing line, then it stops.'; }
        else if (Q.error) { l = 'Problem'; t = `Cue ${Q.step}: ${names(steps[Q.step - 1])}`; s = '⚠ ' + Q.error; if (nxt) action = 'next'; }
        else if (Q.waiting && nxt) { l = 'Standing by'; t = `${nxt} · ${names(steps[nxt - 1])}`; s = `Cue ${Q.step} has finished. GO when the room is ready.`; action = 'next'; }
        else if (nxt) { l = `Now · cue ${Q.step} of ${Q.steps}`; t = `${Q.step} · ${names(steps[Q.step - 1])}`; s = `Next: ${nxt} · ${names(steps[nxt - 1])}, ${steps[Q.step - 1]?.then === 'desk' ? 'waits for GO' : 'follows on by itself'}. GO now cuts cue ${Q.step} short.`; action = 'next'; }
        else { l = 'Now · last cue'; t = `${Q.step} · ${names(steps[Q.step - 1])}`; s = 'When it ends, the performance ends.'; }
      } else if (running) { l = 'Scores running'; t = 'Started outside a sequence'; s = 'From the score panel below. End performance or Stop now still work.'; }
      else if (seq) { l = 'Standing by'; t = `1 · ${names(steps[0])}`; s = `${seq.title} · ${steps.length} cue${steps.length > 1 ? 's' : ''}. GO starts it.`; action = 'play'; }
      $('.l').textContent = l; $('.t').textContent = t; $('.s').textContent = s;
      $('.go').disabled = !action;
      $('.end').disabled = !(playing || running) || Q.ending; $('.stop').disabled = !(playing || running);
      $('.nb').hidden = !seq?.notes; $('.notes').textContent = seq?.notes || ''; if (!seq?.notes) $('.notes').hidden = true;
    }
    const refresh = () => Promise.all([q('/api/scores'), q('/api/sequences')]).then(([a, b]) => { scores = a; seqs = b.sequences || []; paint(); }).catch(() => {});
    const seqGo = (body) => q('/api/sequences', body).then(refresh).catch((e) => toast(e.message));
    const go = () => {
      if (action === 'play') return seqGo({ op: 'play', id: picked });
      if (action === 'next') { const Q = scores?.sequence || {}; if (!Q.waiting && !confirm(`Cue ${Q.step} is still running. Cut it short and GO to cue ${Q.step + 1}?`)) return; return seqGo({ op: 'nextStep' }); }
    };
    $('select').onchange = (e) => { picked = e.target.value; paint(); };
    $('.go').onclick = go;
    $('.nb').onclick = () => { $('.notes').hidden = !$('.notes').hidden; };
    $('.end').onclick = () => { if (confirm('End the performance? Everyone hears their closing line, then it stops.')) seqGo({ op: 'end' }); };
    $('.stop').onclick = () => { if (confirm('Stop everything now, without closing lines?')) seqGo({ op: 'stop' }); };
    if (spaceKey) document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(document.activeElement?.tagName || '') && !document.activeElement?.isContentEditable && !$('.go').disabled && !e.repeat) { e.preventDefault(); go(); } });
    refresh(); setInterval(refresh, 2000);
    return { refresh, paint: (status) => { if (status?.scores) { scores = { ...(scores || {}), ...status }; paint(); } } };
  };
})();
