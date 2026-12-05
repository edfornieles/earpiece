// Automatic scores per phone: each phone/earpiece gets its own score, settings (tone, spacing, length…) and voice,
// and its own Start / Hold / Next / Stop; group scores (Conversation) give several phones a role in one shared run. Used by the desk's score panel and by the Scores page.
//   const panel = ScoreRuns(element, { key, toast });  panel.paint(statusFromServer)   (it also polls by itself)
(function () {
  const css = `.srn{display:flex;flex-direction:column;gap:8px}
  .srn-row{border:1px solid var(--line,#d6d6d6);border-radius:10px;padding:8px 10px;display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}
  .srn-row.on{border-color:var(--ok,#2a7)} .srn-row.off{opacity:.55}
  .srn-row b.ph{min-width:64px} .srn-row label{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dim,#666)}
  .srn-row select{width:auto;margin:0;padding:3px 5px;font-size:13px} .srn-row button{padding:4px 11px;font-size:13px;margin:0}
  .srn-state{font-size:12px;color:var(--dim,#666)} .srn-last{flex-basis:100%;font-size:12px;color:var(--dim,#666);font-style:italic;margin:0}
  .srn-bar{flex-basis:100%;height:5px;background:rgba(127,127,127,.18);border-radius:3px;position:relative;overflow:hidden}
  .srn-bar i{position:absolute;left:0;top:0;bottom:0;background:var(--ok,#2a7)} .srn-bar span{position:absolute;top:0;bottom:0;width:1px;background:var(--fg,#000);opacity:.5}
  .srn-feed{flex-basis:100%;margin:2px 0 0;padding:0;list-style:none;max-height:180px;overflow:auto;border-top:1px solid var(--line,#ddd)}.srn-feed li{font-size:13px;padding:4px 0;border-bottom:1px dashed var(--line,#e4e4e4);display:flex;gap:8px}.srn-feed li:first-child{font-weight:600}.srn-feed time,.srn-feed em{font-size:11px;color:var(--dim,#666);font-style:normal;white-space:nowrap}.srn-feed em.proj{color:#b05a00}
  .srn-seq{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;font-size:13px}.srn-seq button{padding:4px 11px;font-size:13px;margin:0}.srn-seq label{display:inline-flex;gap:4px;align-items:center;font-size:12px;color:var(--dim,#666)}.srn-seq select{width:auto;margin:0;padding:3px 5px}
  .srn-notes{font-size:13px;display:flex;flex-direction:column;gap:6px}.srn-notes summary{cursor:pointer;color:var(--dim,#666);font-size:12px}.srn-notes div{white-space:normal;padding:4px 0}.srn-notes textarea,.srn-notes input{width:100%;box-sizing:border-box;font:inherit}
  .srn-group{border:1px dashed var(--line,#bbb);border-radius:10px;padding:8px 10px;display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;font-size:13px}.srn-group label{display:inline-flex;gap:4px;align-items:center;font-size:12px;color:var(--dim,#666)}.srn-group select{width:auto;margin:0;padding:3px 5px}.srn-group button{padding:4px 11px;font-size:13px;margin:0}.srn-tag{font-size:12px;font-weight:600;padding:2px 9px;border-radius:20px;background:var(--hot,#e8b391);color:#1a1a1a}.srn-said li em{color:#2a6fb0}.srn-noteli em{color:#7a3fb0}
.srn-lib{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px}.srn-card{border:1px solid var(--line,#d6d6d6);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:6px}.srn-card h3{margin:0;font-size:16px}.srn-card p{margin:0;font-size:13px}.srn-card .srn-who{font-size:12px;color:var(--dim,#666)}.srn-card button{align-self:flex-start;padding:4px 11px;font-size:13px;margin:4px 0 0}
  .srn-play{border:1px solid var(--ai,#9aa9e1);border-radius:10px;padding:10px 12px;display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;font-size:13px}.srn-play b{font-size:14px}.srn-play button{padding:5px 12px;font-size:13px;margin:0}.srn-play .end{background:var(--hot,#e8b391);color:#1a1a1a;border-color:var(--hot,#e8b391)}
  .srn-all{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px;color:var(--dim,#666)} .srn-all button{padding:4px 11px;font-size:13px;margin:0}`;
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const mmss = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');

  window.ScoreRuns = function (el, { key = '', toast = (m) => alert(m), about = true, edit = false, play = true } = {}) {   // play: false where the GO bar plays sequences   // edit: the Scores page (name, notes, delete)
    if (!document.getElementById('srn-css')) { const st = document.createElement('style'); st.id = 'srn-css'; st.textContent = css; document.head.appendChild(st); }
    const api = (body) => fetch('/api/scores' + (key ? '?k=' + encodeURIComponent(key) : ''), body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
      .then((r) => r.json()).then((j) => { if (j.error) throw Error(j.error); return j; });
    const drafts = {};   // phone -> { id, params, voice, role }: settings chosen for a phone that is not running yet
    const gparams = {};  // group score id -> its shared settings (Conversation: one set for everyone in it)
    const gp = (sc) => gparams[sc.id] ||= Object.fromEntries(sc.params.map((q) => [q.key, q.default]));
    let last = null, seqs = [], loaded = null, edits = {};   // edits: name/notes typed here and not saved yet   // loaded: the sequence last loaded or saved here
    const seqApi = (body) => fetch('/api/sequences' + (key ? '?k=' + encodeURIComponent(key) : ''), body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
      .then((r) => r.json()).then((j) => { if (j.error) throw Error(j.error); seqs = j.sequences || seqs; return j; });
    const loadSeq = (seq) => {
      loaded = seq; edits = {};
      for (const k of Object.keys(drafts)) delete drafts[k];
      for (const [n, v] of Object.entries(seq.phones || {})) { drafts[Number(n)] = v ? { id: v.score, params: { ...v.params }, voice: v.voice || '', role: v.role || '' } : { id: '', params: {}, voice: '' }; if (v?.role) gparams[v.score] = { ...v.params }; }
      if (last) paint(last, true);
    };
    // What each phone is set to now (running, or chosen and waiting), for saving as a sequence.
    const current = () => {
      const out = {}, d = last;
      const phones = new Set([...d.phones, ...d.runs.map((r) => r.phone), ...Object.keys(drafts).map(Number)]);
      for (const p of phones) {
        const run = d.runs.find((r) => r.phone === p), dr = drafts[p];
        const g = dr?.id && d.scores.find((x) => x.id === dr.id)?.roles;
        out[p] = run ? { score: run.id, params: run.params, voice: run.voice, role: run.role } : dr?.id ? { score: dr.id, params: g ? gp(d.scores.find((x) => x.id === dr.id)) : dr.params, voice: dr.voice || d.voiceOf?.[p] || '', role: dr.role || '' } : null;
      }
      return out;
    };
    const saveSeq = (asNew) => {
      const title = edit ? el.querySelector('[data-seq-title]')?.value?.trim() : '';
      const name = (!asNew && loaded && (title || loaded.title)) || title || prompt('Name this sequence', loaded && asNew ? loaded.title + ' (copy)' : '');
      if (!name) return;
      const notes = edit ? el.querySelector('[data-seq-notes]')?.value ?? loaded?.notes ?? '' : loaded?.notes || '';
      seqApi({ op: 'save', sequence: { id: asNew ? undefined : loaded?.id, title: name, notes, phones: current() } })
        .then((j) => { loaded = j.saved; edits = {}; toast(`Saved “${j.saved.title}”.`); paint(last, true); }).catch((e) => toast(e.message));
    };
    const draft = (phone, d) => {
      return drafts[phone] ||= { id: '', params: {}, voice: d.voiceOf?.[phone] || '' };   // no score until one is chosen
    };
    const select = (attrs, options, value, disabled) => `<select ${attrs} ${disabled ? 'disabled' : ''}>${options.map((o) => `<option value="${esc(o.value)}" ${String(value) === String(o.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;

    function row(phone, d) {
      const run = d.runs.find((r) => r.phone === phone), here = d.phones.includes(phone);
      const dr = draft(phone, d), sc = d.scores.find((s) => s.id === (run ? run.id : dr.id)) || null;
      const pick = run ? `<b>${esc(run.title)}</b>` : `<label>Score ${select(`data-f="score" data-p="${phone}"`, [{ value: '', label: 'No score' }, ...d.scores.map((s) => ({ value: s.id, label: s.title }))], dr.id, false)}</label>`;
      if (!sc) return `<div class="srn-row ${here ? '' : 'off'}"><b class="ph">Phone ${phone}</b>${pick}<span class="srn-state">${here ? 'no score: Mother as usual' : 'not connected'}</span></div>`;
      if (sc.roles) return groupRow(phone, d, sc, run, dr, here, pick);
      const vals = run ? run.params : dr.params, voice = run ? run.voice : (dr.voice || d.voiceOf?.[phone] || '');
      const params = sc.params.map((p) => `<label>${esc(p.label)} ${select(`data-f="param" data-k="${esc(p.key)}" data-p="${phone}"`, p.options, vals[p.key] ?? p.default, run && !p.live)}</label>`).join('');
      const voices = d.voices.length ? `<label>Voice ${select(`data-f="voice" data-p="${phone}"`, d.voices.map((v) => ({ value: v, label: v })), voice, false)}</label>` : '';
      const buttons = run ? `<button data-op="${run.held ? 'resume' : 'hold'}" data-p="${phone}">${run.held ? 'Resume' : 'Hold'}</button><button data-op="next" data-p="${phone}" title="Jump to the next movement">Next ›</button><button data-op="stop" data-p="${phone}">Stop</button>`
        : `<button class="primary" data-op="start" data-p="${phone}" ${here ? '' : 'disabled title="This phone is not taking part yet"'}>▶ Start</button>`;
      const state = run ? `${run.ending ? 'Ending · ' : run.held ? 'Held · ' : ''}${esc(run.movement)} · ${mmss(run.elapsed)} of ${run.minutes}:00${run.here ? '' : ' · phone not connected'}` : here ? 'ready' : 'not connected';
      const bar = run ? `<div class="srn-bar"><i style="width:${run.progress}%"></i>${run.movements.slice(0, -1).map((m) => `<span style="left:${m.until * 100}%"></span>`).join('')}</div>` : '';
      const feed = (run?.recent || []).map((l) => `<li><time>${mmss(l.secs)}</time><em class="${/Projection/.test(l.kind) ? 'proj' : ''}">${esc(l.kind)}</em><span>${esc(l.text)}</span></li>`).join('');
      const lastLine = run ? (run.ending_line ? `<p class="srn-last">Closing line: “${esc(run.ending_line)}”</p>` : '') + (feed ? `<ul class="srn-feed" title="What this participant has heard, newest first">${feed}</ul>` : `<p class="srn-last">Watching… nothing said yet.</p>`) : '';
      return `<div class="srn-row ${run ? 'on' : here ? '' : 'off'}"><b class="ph">Phone ${phone}</b>${pick}${params}${voices}${buttons}<span class="srn-state">${state}</span>${bar}${lastLine}</div>`;
    }

    // A phone in a group score (Conversation): its role and voice here; the shared settings and Start are in the group box.
    function groupRow(phone, d, sc, run, dr, here, pick) {
      const voice = run ? run.voice : (dr.voice || d.voiceOf?.[phone] || '');
      const voices = d.voices.length ? `<label>Voice ${select(`data-f="voice" data-p="${phone}"`, d.voices.map((v) => ({ value: v, label: v })), voice, false)}</label>` : '';
      if (!run) {
        const role = `<label>Role ${select(`data-f="role" data-p="${phone}"`, [{ value: '', label: 'choose…' }, ...sc.roles.map((r) => ({ value: r.key, label: r.label }))], dr.role || '', false)}</label>`;
        return `<div class="srn-row ${here ? '' : 'off'}"><b class="ph">Phone ${phone}</b>${pick}${role}${voices}<span class="srn-state">${here ? 'start it in the ' + esc(sc.title) + ' box below' : 'not connected'}</span></div>`;
      }
      const li = (xs, cls, kind) => xs.map((l) => `<li class="${cls}"><time>${mmss(l.secs)}</time><em>${esc(l.kind || kind)}</em><span>${esc(l.text)}</span></li>`).join('');
      const state = `${run.ending ? 'Ending · ' : run.held ? 'Held · ' : ''}${esc(run.movement)} · ${mmss(run.elapsed)} of ${run.minutes}:00${run.here ? '' : ' · phone not connected'}`;
      const bar = `<div class="srn-bar"><i style="width:${run.progress}%"></i>${run.movements.slice(0, -1).map((m) => `<span style="left:${m.until * 100}%"></span>`).join('')}</div>`;
      const heardFeed = li(run.recent || [], '', 'Mother'), said = li(run.said || [], 'srn-said', 'Said'), notes = li(run.notes || [], 'srn-noteli', 'Note');
      return `<div class="srn-row on"><b class="ph">Phone ${phone}</b><b>${esc(run.title)} · ${esc(run.roleLabel)}</b>${run.tag ? `<span class="srn-tag">${esc(run.tag)}</span>` : ''}${voices}<span class="srn-state">${state}</span>${bar}
        ${heardFeed ? `<ul class="srn-feed" title="What Mother has said to them, newest first">${heardFeed}</ul>` : '<p class="srn-last">Mother has not spoken to them yet.</p>'}
        ${run.role === 'obs' ? (notes ? `<ul class="srn-feed" title="Their whispered notes, newest first">${notes}</ul>` : '<p class="srn-last">No notes yet.</p>') : said ? `<ul class="srn-feed" title="What they said, as Mother heard it">${said}</ul>` : ''}</div>`;
    }
    // One box per group score in use: its shared settings, who has which role, Start (or Hold / Next / Stop while it runs).
    function groupBoxes(d, phones) {
      const out = [];
      for (const sc of d.scores.filter((x) => x.roles)) {
        const running = d.runs.filter((r) => r.id === sc.id && r.group), chosen = phones.filter((p) => !d.runs.some((r) => r.phone === p) && drafts[p]?.id === sc.id);
        if (!running.length && !chosen.length) continue;
        const vals = running.length ? running[0].params : gp(sc), first = running[0]?.phone;
        const params = sc.params.map((p) => `<label>${esc(p.label)} ${select(`data-f="gparam" data-s="${sc.id}" data-k="${esc(p.key)}"`, p.options, vals[p.key] ?? p.default, running.length && !p.live)}</label>`).join('');
        const cast = running.length ? running.map((r) => `phone ${r.phone}: ${esc(r.roleLabel)}`).join(' · ')
          : sc.roles.map((r) => { const ps = chosen.filter((p) => drafts[p].role === r.key); return `${esc(r.label)}: ${ps.length ? ps.map((p) => 'phone ' + p).join(', ') : r.min ? '<b>needed</b>' : 'none'}`; }).join(' · ');
        const ctl = running.length ? `<button data-op="${running[0].held ? 'resume' : 'hold'}" data-p="${first}">${running[0].held ? 'Resume' : 'Hold'}</button><button data-op="next" data-p="${first}">Next ›</button><button data-op="stop" data-p="${first}">Stop</button>`
          : `<button class="primary" data-op="startgroup" data-s="${sc.id}">▶ Start ${esc(sc.title)}</button>`;
        out.push(`<div class="srn-group"><b>${esc(sc.title)}</b>${params}<span class="srn-state" style="flex-basis:100%">${cast}${running.length ? '' : ' — ' + esc(sc.about)} ${sc.listens === false ? 'Runs any time, even before the session starts.' : 'Visits must be started: Mother listens through their earbuds.'}</span>${ctl}</div>`);
      }
      return out.join('');
    }
    const startGroup = (id) => {
      const sc = last.scores.find((x) => x.id === id), roles = {};
      for (const [p, dr] of Object.entries(drafts)) if (dr.id === id && dr.role && !last.runs.some((r) => r.phone === Number(p))) roles[p] = dr.role;
      const voices = Object.keys(roles).map((p) => drafts[p].voice ? api({ op: 'set', phone: Number(p), voice: drafts[p].voice }) : null).filter(Boolean);
      return Promise.all(voices).then(() => api({ op: 'start', id, params: gp(sc), roles })).then(paint).catch((e) => toast(e.message));
    };

    // The Scores page: every score as a card, with who takes part and a button to set the phones up for it.
    function library(d) {
      return `<div class="srn-lib">${d.scores.map((sc) => {
        const who = sc.roles ? sc.roles.map((r) => `${r.min === r.max ? r.min : `${r.min}–${r.max}`} × ${esc(r.label)}`).join(', ') : 'One person per phone; each phone runs its own copy';
        return `<div class="srn-card"><h3>${esc(sc.title)}</h3><p>${esc(sc.about)}</p><span class="srn-who"><b>Who:</b> ${who}</span><span class="srn-who"><b>Settings:</b> ${sc.params.map((p) => esc(p.label)).join(', ')}</span><button data-op="useScore" data-s="${sc.id}">Set up phones for ${esc(sc.title)}</button></div>`;
      }).join('')}</div>`;
    }
    // Fill the phone rows for a score: solo scores on every phone; group scores hand out roles in order (A, B, observers).
    function useScore(id) {
      const d = last, sc = d.scores.find((x) => x.id === id), slots = Array.from({ length: d.slots || 4 }, (_, i) => i + 1);
      const order = sc.roles ? sc.roles.flatMap((r) => Array(r.max ?? 1).fill(r.key)) : [];
      slots.forEach((p, i) => {
        if (d.runs.some((r) => r.phone === p)) return;
        const voice = drafts[p]?.voice || d.voiceOf?.[p] || '';
        if (sc.roles && !order[i]) { drafts[p] = { id: '', params: {}, voice }; return; }
        drafts[p] = { id, params: Object.fromEntries(sc.params.map((q) => [q.key, q.default])), voice, role: order[i] || '' };
      });
      paint(d, true);
      el.querySelector('.srn-row')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    function paint(d, force) {
      if (!d || !d.scores) return;
      if (!Array.isArray(d.runs)) { el.innerHTML = '<p class="srn-state">Mother is being updated; scores will show here after its restart.</p>'; return; }
      d.phones ||= []; d.voices ||= [];
      last = d;
      if (!force && el.contains(document.activeElement) && /^(SELECT|TEXTAREA|INPUT)$/.test(document.activeElement.tagName)) return;   // don't redraw under an open menu or typing   // don't redraw under an open menu
      const phones = [...new Set([...(edit ? Array.from({ length: d.slots || 4 }, (_, i) => i + 1) : []), ...d.phones, ...d.runs.map((r) => r.phone), ...Object.keys(drafts).map(Number).filter((n) => drafts[n]?.id)])].sort((a, b) => a - b);
      const idle = phones.filter((p) => d.phones.includes(p) && !d.runs.some((r) => r.phone === p) && draft(p, d).id && !d.scores.find((x) => x.id === drafts[p].id)?.roles);
      const L = d.lending;
      const Q = d.sequence || {}, stepsOf = (q) => q?.steps?.length || 1;
      const playBox = Q.playing ? `<div class="srn-play"><b>▶ ${esc(Q.title)}</b><span>Step ${Q.step} of ${Q.steps}: ${esc((Q.stepScores?.[Q.step - 1] || '').split(' + ').map((id) => d.scores.find((x) => x.id === id)?.title || id).join(' + '))}</span>
          <span class="srn-state">${Q.ending ? 'Ending…' : Q.error ? '⚠ ' + esc(Q.error) : Q.waiting ? 'Step finished: waiting for you to press Next step' : Q.step < Q.steps ? (Q.then === 'desk' ? 'then waits for Next step' : 'then goes on automatically') : 'last step'}</span>
          ${Q.step < Q.steps && !Q.ending ? '<button data-op="nextstep">Next step ›</button>' : ''}<button class="end" data-op="endperf" title="Everyone hears their score's closing line, then it stops">End performance</button><button data-op="stopnow" title="Cut everything at once">Stop now</button></div>`
        : d.runs.length ? `<div class="srn-play"><b>Scores running</b><button class="end" data-op="endperf" title="Everyone hears their score's closing line, then it stops">End performance</button><button data-op="stopnow" title="Cut everything at once">Stop now</button></div>`
        : loaded ? `<div class="srn-play"><b>${esc(loaded.title)}</b><span class="srn-state">${stepsOf(loaded)} step${stepsOf(loaded) > 1 ? 's' : ''}</span><button class="primary" data-op="playseq">▶ Play sequence</button><span class="srn-state">or start phones one by one below</span></div>` : '';
      const seqBar = `<div class="srn-seq"><label>Sequence ${select('data-f="seq"', [{ value: '', label: seqs.length ? 'Load a sequence…' : 'No sequences saved yet' }, ...seqs.map((q) => ({ value: q.id, label: q.title }))], loaded?.id || '', !seqs.length)}</label>
          ${loaded ? `<b>${esc(loaded.title)}</b>` : ''}<button data-op="saveseq">${loaded ? 'Save changes' : 'Save as sequence'}</button>${loaded ? '<button data-op="saveas">Save as new</button>' : ''}
          ${edit && loaded ? '<button data-op="delseq">Delete</button>' : ''}${loaded ? '<button data-op="unload" title="Clear the loaded sequence">Clear</button>' : ''}</div>
        ${edit ? `<div class="srn-notes"><input data-seq-title placeholder="Sequence name" value="${esc(edits.title ?? loaded?.title ?? '')}"><textarea data-seq-notes rows="5" placeholder="Notes for the team: what the sequence is for, what participants are told before they enter, how the voices differ, care and safety, what to watch for…">${esc(edits.notes ?? loaded?.notes ?? '')}</textarea></div>`
          : loaded?.notes ? `<details class="srn-notes" open><summary>Notes</summary><div>${esc(loaded.notes).replace(/\n/g, '<br>')}</div></details>` : ''}`;
      el.innerHTML = `<div class="srn">${edit ? library(d) : ''}${seqBar}${play ? playBox : ''}${!edit && about && d.scores[0] ? `<p class="srn-state" style="margin:0">${esc(d.scores.map((s) => s.title + ': ' + s.about).join(' '))} Choose a score for each phone (or none). Solo scores run on each phone on their own; group scores (Conversation) give each phone a role.</p>` : ''}
        ${phones.length ? phones.map((p) => row(p, d)).join('') : '<p class="srn-state">No phone is taking part yet: connect a phone and start its visit.</p>'}
        ${groupBoxes(d, phones)}
        ${idle.length || d.runs.length ? `<div class="srn-all">All phones: ${idle.length >= 1 ? `<button data-op="startall">▶ Start all (${idle.length} phone${idle.length > 1 ? 's' : ''} with a score set)</button>` : ''}${d.runs.length ? `<button data-op="hold" data-p="all">Hold all</button><button data-op="resume" data-p="all">Resume all</button><button data-op="stop" data-p="all">Stop all</button>` : ''}</div>` : ''}
        ${L ? `<p class="srn-state" style="margin:0">Cameras that turn: ${esc(L.movable.join(', ') || 'none')}${L.loans.length ? ' — ' + esc(L.loans.map((l) => `${l.camera} following ${l.phone === 'desk' ? (l.label || 'someone') + ' (from the desk)' : 'phone ' + l.phone + ' (' + (l.reason === 'lost' ? 'looking for them' : 'close-up')}${l.phone === 'desk' ? '' : ')'}, ${l.secs} s${l.sees ? ', sees them' : ''}`).join('; ')) : ''}</p>` : ''}</div>`;
    }

    const go = (body) => api(body).then(paint).catch((e) => toast(e.message));
    const startBody = (p) => { const dr = draft(p, last); return { op: 'start', id: dr.id, params: dr.params, voice: dr.voice || undefined, phones: [p] }; };
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-op]'); if (!b || !last) return;
      const op = b.dataset.op, p = b.dataset.p === 'all' ? 'all' : Number(b.dataset.p);
      if (op === 'saveseq') return saveSeq(false);
      if (op === 'saveas') return saveSeq(true);
      if (op === 'unload') { loaded = null; edits = {}; for (const k of Object.keys(drafts)) delete drafts[k]; return paint(last, true); }
      if (op === 'delseq') { if (!loaded || !confirm(`Delete the sequence “${loaded.title}”?`)) return; return seqApi({ op: 'delete', id: loaded.id }).then(() => { loaded = null; paint(last, true); }).catch((x) => toast(x.message)); }
      if (op === 'useScore') return useScore(b.dataset.s);
      const seqGo = (body) => seqApi(body).then(() => api()).then(paint).catch((x) => toast(x.message));
      if (op === 'playseq') return seqGo({ op: 'play', id: loaded.id });
      if (op === 'nextstep') return seqGo({ op: 'nextStep' });
      if (op === 'endperf') { if (!confirm('End the performance? Everyone hears their closing line, then it stops.')) return; return seqGo({ op: 'end' }); }
      if (op === 'stopnow') { if (!confirm('Stop everything now, without closing lines?')) return; return seqGo({ op: 'stop' }); }
      if (op === 'startgroup') return startGroup(b.dataset.s);
      if (op === 'start') return go(startBody(p));
      if (op === 'startall') { const idle = last.phones.filter((x) => !last.runs.some((r) => r.phone === x) && draft(x, last).id && !last.scores.find((y) => y.id === drafts[x].id)?.roles); const groups = [...new Set(Object.values(drafts).filter((dr) => dr.role && last.scores.find((y) => y.id === dr.id)?.roles).map((dr) => dr.id))]; return idle.reduce((pr, x) => pr.then(() => api(startBody(x))), Promise.resolve()).then(() => groups.reduce((pr, g) => pr.then(() => startGroup(g)), Promise.resolve())).then(() => api()).then(paint).catch((x) => toast(x.message)); }
      if (op === 'stop' && !confirm(p === 'all' ? 'Stop the score on every phone?' : `Stop the score on phone ${p}?`)) return;
      go({ op, phone: p });
    });
    el.addEventListener('change', (e) => {
      const s = e.target.closest('select[data-f]'); if (!s || !last) return;
      if (s.dataset.f === 'gparam') { const sc = last.scores.find((x) => x.id === s.dataset.s), run = last.runs.find((r) => r.id === sc.id && r.group); if (run) go({ op: 'set', phone: run.phone, params: { [s.dataset.k]: s.value } }); else gp(sc)[s.dataset.k] = s.value; s.blur(); return; }
      if (s.dataset.f === 'seq') { const q = seqs.find((x) => x.id === s.value); s.blur(); if (q) loadSeq(q); return; }
      const p = Number(s.dataset.p), run = last.runs.find((r) => r.phone === p), dr = draft(p, last);
      if (s.dataset.f === 'score') { const sc = last.scores.find((x) => x.id === s.value); drafts[p] = { id: sc?.id || '', params: sc ? Object.fromEntries(sc.params.map((q) => [q.key, q.default])) : {}, voice: dr.voice, role: '' }; s.blur(); return paint(last, true); }
      if (s.dataset.f === 'role') { dr.role = s.value; s.blur(); return paint(last, true); }
      if (s.dataset.f === 'param') { if (run) go({ op: 'set', phone: p, params: { [s.dataset.k]: s.value } }); else dr.params[s.dataset.k] = s.value; }
      if (s.dataset.f === 'voice') { dr.voice = s.value; if (run) go({ op: 'set', phone: p, voice: s.value }); }
      s.blur();
    });
    el.addEventListener('input', (e) => { if (e.target.matches('[data-seq-notes]')) edits.notes = e.target.value; if (e.target.matches('[data-seq-title]')) edits.title = e.target.value; });
    seqApi().then(() => last && paint(last, true)).catch(() => {});
    const poll = () => api().then(paint).catch(() => {});
    poll(); setInterval(() => { if (last?.runs?.length || last?.sequence?.playing || !last) poll(); else if (Math.random() < 0.34) poll(); }, 1500);
    return { paint, poll, load: loadSeq };
  };
})();
