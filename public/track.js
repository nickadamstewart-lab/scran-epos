// Customer's phone: follow an order from the QR code on the customer display.
// First offers loyalty (with a "not now"), then shows the order going through the kitchen, live.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const token = new URLSearchParams(location.search).get('o') || '';
  const api = `api/track/${encodeURIComponent(token)}`;
  const skipKey = `scran.track.skip.${token}`;
  const time = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }) : '');
  let view = null;
  let timer = null;
  let wasReady = false;

  const show = (id) => ['#loading', '#missing', '#join', '#track'].forEach((s) => { $(s).hidden = s !== id; });
  const skipped = () => { try { return localStorage.getItem(skipKey) === '1'; } catch { return false; } };

  async function load() {
    clearTimeout(timer);
    try {
      const res = await fetch(api, { cache: 'no-store' });
      if (res.status === 404) { show('#missing'); return; }
      if (!res.ok) throw new Error();
      view = await res.json();
      $('#dot').classList.remove('off'); $('#liveText').textContent = 'Updates by itself';
      render();
    } catch {
      $('#dot').classList.add('off'); $('#liveText').textContent = 'Reconnecting…';
    }
    // Every 4 seconds while it's being made; slower once it's ready; stop once it's collected
    const done = view && ['collected', 'cancelled'].includes(view.stage);
    if (!done) timer = setTimeout(load, view?.stage === 'ready' ? 15000 : 4000);
  }

  function render() {
    if (view.can_join && !skipped() && $('#track').hidden) return renderJoin();
    show('#track');
    renderTrack();
  }

  // ---------- Loyalty first ----------
  function renderJoin() {
    if (!$('#join').hidden) return; // keep what they're typing
    show('#join');
    $('#jNum').textContent = view.number;
    $('#jHello').textContent = view.name ? `Thanks, ${view.name}!` : 'Thanks for your order!';
    if (view.name && !$('#jName').value) $('#jName').value = view.name;
    $('#jEarn').hidden = !view.would_earn;
    $('#jEarn').innerHTML = view.would_earn ? `Join now and this order earns you <b>${view.would_earn} sausage${view.would_earn > 1 ? 's' : ''}</b>.` : '';
    $('#jText').hidden = !view.texts_offered;
  }
  $('#joinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#jError').hidden = true; $('#jBtn').disabled = true;
    try {
      const res = await fetch(`${api}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: $('#jName').value, phone: $('#jPhone').value, email: $('#jEmail').value, marketing_ok: $('#jMarketing').checked }) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'That didn’t work. Try again?');
      view = body; view.just_joined = body.joined;
      show('#track'); renderTrack();
    } catch (err) {
      $('#jError').textContent = err.message; $('#jError').hidden = false;
    } finally { $('#jBtn').disabled = false; }
  });
  $('#skip').onclick = () => { try { localStorage.setItem(skipKey, '1'); } catch { /* private browsing */ } show('#track'); renderTrack(); };

  // ---------- The order, live ----------
  const ORDER = ['placed', 'started', 'cooking', 'ready'];
  function renderTrack() {
    const v = view;
    $('#tNum').textContent = v.number;
    $('#tName').textContent = v.name ? `· ${v.name}` : '';
    const chefs = v.chefs.length ? v.chefs.join(' & ') : null;
    const eatIn = v.order_type === 'eat_in';
    const stage = v.stage === 'collected' ? 'ready' : v.stage === 'scheduled' ? 'placed' : v.stage;
    const at = ORDER.indexOf(stage);
    const head = {
      paying: ['Waiting for payment', 'Your order goes to the kitchen as soon as it’s paid.'],
      scheduled: [`Order booked for ${time(v.scheduled_for)}`, 'We’ll start making it shortly before then.'],
      placed: ['Order placed', 'It’s in the queue. The kitchen will pick it up shortly.'],
      started: [chefs ? `${chefs} is on it` : 'The kitchen has your order', 'Your order is being worked on now.'],
      cooking: ['Cooking', `${v.items_done} of ${v.items_total} done${chefs ? `. ${chefs} is making it.` : ''}`],
      ready: [eatIn ? 'Ready!' : 'Ready to collect!', eatIn ? `We’re bringing it over${v.table ? ` to table ${v.table}` : ''}.` : 'Come to the counter and show this screen.'],
      collected: ['Enjoy!', 'Thanks for coming to Scran.'],
      cancelled: ['Order cancelled', 'Please speak to us at the counter.'],
    }[v.stage] || ['Your order', ''];
    if (chefs && v.stage === 'started' && v.chefs.length > 1) head[0] = `${chefs} are on it`;
    $('#headline').textContent = head[0];
    $('#subline').textContent = head[1];
    $('#statusCard').className = `card status ${stage}`;

    const steps = [
      [v.scheduled_for ? `Order placed, for ${time(v.scheduled_for)}` : 'Order placed', time(v.placed_at)],
      [chefs ? `Being worked on by ${chefs}` : 'Picked up by the kitchen', ''],
      ['Cooking', at >= 2 && v.items_total ? `${v.items_done} of ${v.items_total} done` : '', at === 2 ? v.items_done / Math.max(1, v.items_total) : null],
      [eatIn ? 'Ready' : 'Ready to collect', time(v.ready_at)],
    ];
    $('#steps').innerHTML = v.stage === 'cancelled' ? '<li class="now"><span class="dot">!</span><span class="t">Cancelled</span></li>'
      : steps.map(([t, d, frac], i) => {
        const cls = i < at || (i === at && i === 3) ? 'done' : i === at ? 'now' : '';
        return `<li class="${cls}"><span class="dot">${cls === 'done' ? '✓' : i + 1}</span><span class="t">${esc(t)}`
          + (d ? `<span class="d">${esc(d)}</span>` : '')
          + (frac != null ? `<span class="bar2"><i style="width:${Math.round(frac * 100)}%"></i></span>` : '') + '</span></li>';
      }).join('');

    // Loyalty
    const m = v.member;
    $('#member').hidden = !m;
    if (m) {
      const thanks = v.just_joined === 'new' ? `Welcome to Scran Sausages${m.first_name ? `, ${esc(m.first_name)}` : ''}!`
        : v.just_joined === 'existing' ? 'You’re already a member, so we’ve added this order to your sausages.' : `You’re collecting sausages${m.first_name ? `, ${esc(m.first_name)}` : ''}.`;
      $('#member').innerHTML = `<span class="big">🌭</span><div><b>${thanks}</b><br>`
        + (v.just_joined === 'existing' ? `This order earns ${m.earned}.` : `You have <b>${m.sausages}</b>${m.earned ? ` (${m.earned} from this order)` : ''}.`
          + (m.reward_ready ? ' That’s £5 off next time!' : ` ${Math.max(0, v.loyalty.sausages_for_reward - m.sausages)} more for £5 off.`)) + '</div>';
    }
    $('#textCard').hidden = !v.texts.possible || v.texts.sent || ['ready', 'collected', 'cancelled'].includes(v.stage);
    $('#textOn').checked = v.texts.on;

    $('#lines').innerHTML = v.lines.map((l) => `<li class="${l.done ? 'done' : ''}"><b>${l.qty}×</b> ${esc(l.name)}</li>`).join('');

    if (v.stage === 'ready' && !wasReady) { navigator.vibrate?.([200, 100, 200]); document.title = '✅ Ready! · Scran'; }
    wasReady = v.stage === 'ready';
  }
  $('#textOn').onchange = async () => {
    try {
      const res = await fetch(api, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text_when_ready: $('#textOn').checked }) });
      if (res.ok) { view = { ...(await res.json()), just_joined: view.just_joined }; renderTrack(); }
    } catch { /* stays as it was */ }
  };

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });
  if (!/^\d+-[\w-]{12}$/.test(token)) show('#missing'); else load();
})();
