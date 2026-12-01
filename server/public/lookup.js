// "Look me up": the review of what a web search found about someone's public work (they asked for it at the end
// of the consent page). Shown on the last sign-up page and on "Your sessions". They keep, reword or remove each
// line, or say it isn't them. Only what they keep is used. Usage: LookupReview(element, token).
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  window.LookupReview = function (el, token) {
    const url = '/signup/api/lookup?t=' + encodeURIComponent(token);
    let timer = null, editing = false;
    const call = (body) => fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}).then((r) => r.json());
    function render(d) {
      if (!d || d.error || !d.asked) { el.hidden = true; return; }
      el.hidden = false;
      const head = '<h2 class="lk-h">What we found about you</h2>';
      if (d.status === 'searching') { el.innerHTML = head + '<p class="dim">Looking for your public work… This takes a minute. You can carry on: it will be here, and on your sessions page.</p>'; return poll(); }
      if (d.status === 'failed') { el.innerHTML = head + '<p class="dim">The search didn\'t work this time.</p><button class="ghost lk-retry">Try again</button>'; return; }
      if (d.status === 'none') { el.innerHTML = head + `<p class="dim">We couldn't find public work we were sure was yours${d.note ? ` (${esc(d.note)})` : ''}. Nothing will be used.</p><button class="ghost lk-retry">Search again</button>`; return; }
      if (d.status === 'rejected') { el.innerHTML = head + `<p class="dim">${d.rejected === 'not me' ? 'You told us that wasn\'t you.' : 'You asked us not to use it.'} Nothing from the search will be used.</p>`; return; }
      if (d.status === 'confirmed' && !editing) {
        el.innerHTML = head + '<p class="dim">You said Mother and the team may use this:</p><ul class="lk-list">' + d.confirmed.map((t) => `<li>${esc(t)}</li>`).join('') + '</ul><button class="ghost lk-edit">Change</button> <button class="ghost lk-none">Don\'t use any of it</button>';
        return;
      }
      const items = d.status === 'confirmed' ? d.confirmed.map((text) => ({ text })) : d.items;
      el.innerHTML = head + `<p>${d.who ? esc(d.who) + ' ' : ''}Is this you?</p><p class="dim">Untick anything you'd rather we didn't use, or change the wording. Only what you keep is used, by the team and by Mother in your performance.</p>` +
        items.map((x, i) => `<div class="lk-item"><label class="check"><input type="checkbox" checked data-i="${i}"> <span class="dim">${esc(x.source || '')}</span></label><textarea data-i="${i}" rows="2">${esc(x.text)}</textarea></div>`).join('') +
        '<button class="lk-keep">Yes, that\'s me: use what\'s ticked</button><button class="ghost lk-notme">That\'s not me</button><button class="ghost lk-none">Don\'t use any of it</button>';
    }
    function poll() { clearTimeout(timer); timer = setTimeout(load, 4000); }
    function load() { if (editing) return; call().then(render, () => poll()); }
    el.addEventListener('click', (e) => {
      const t = e.target;
      if (t.matches('.lk-retry')) call({ op: 'retry' }).then(() => setTimeout(load, 500));
      if (t.matches('.lk-edit')) { editing = true; call().then(renderEdit); }
      if (t.matches('.lk-keep')) { const keep = [...el.querySelectorAll('.lk-item')].filter((r) => r.querySelector('input').checked).map((r) => r.querySelector('textarea').value.trim()).filter(Boolean);
        editing = false; call({ keep }).then(render); }
      if (t.matches('.lk-notme')) { editing = false; call({ reject: 'notme' }).then(render); }
      if (t.matches('.lk-none')) { editing = false; call({ reject: 'none' }).then(render); }
    });
    el.addEventListener('focusin', (e) => { if (e.target.matches('textarea')) editing = true; });
    function renderEdit(d) { editing = false; render({ ...d, status: 'ready', items: (d.confirmed || []).map((text) => ({ text })), who: '' }); editing = true; }
    load();
  };
})();
