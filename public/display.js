// Customer display: shows the basket as the till rings it up, the amount to pay, then the order number.
// The till decides what to show (POST /api/display); this page listens on the live feed for its till.
(() => {
  const $ = (s) => document.querySelector(s);
  const gbp = (p) => '£' + ((p || 0) / 100).toFixed(2);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const till = new URLSearchParams(location.search).get('till') || 'main';
  let shownKeys = new Set();
  let idleTimer = null;
  let publicUrl = null; // PUBLIC_URL on the server, when phones reach the till at a different address
  fetch('api/config').then((r) => r.json()).then((c) => { publicUrl = c.public_url || null; }).catch(() => {});

  // The tracker link for the customer's phone, as a QR code
  async function showQr(token) {
    $('#track').hidden = !token;
    $('#qr').innerHTML = '';
    if (!token) return;
    const base = (publicUrl || location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '')).replace(/\/?$/, '/');
    const url = `${base}track.html?o=${encodeURIComponent(token)}`;
    try {
      const svg = await (await fetch(`api/qr.svg?text=${encodeURIComponent(url)}`)).text();
      if (svg.startsWith('<svg')) $('#qr').innerHTML = svg; else $('#track').hidden = true;
    } catch { $('#track').hidden = true; }
  }

  function render(d) {
    if (!d || d.till !== till) return;
    clearTimeout(idleTimer);
    const view = d.view || 'idle';
    $('#screen').className = `screen ${view}`;
    if (view === 'paid') {
      $('#num').textContent = d.order_number ?? '';
      $('#thanks').textContent = d.customer_name ? `Thank you, ${d.customer_name.split(' ')[0]}!` : 'Thank you!';
      showQr(d.track_token);
      // Back to the welcome screen; longer when there's a QR code to scan (the next order takes over anyway)
      idleTimer = setTimeout(() => render({ till, view: 'idle' }), d.track_token ? 60000 : 15000);
      return;
    }
    if (view === 'idle') { shownKeys = new Set(); return; }
    // Basket, pay or failed: the order, with new lines flashing so the customer sees what was just added
    const keys = new Set();
    $('#lines').innerHTML = (d.lines || []).map((l) => {
      const key = `${l.name}|${l.mods.join(',')}|${l.notes}|${l.qty}`;
      keys.add(key);
      return `<li class="${shownKeys.has(key) || view !== 'basket' ? '' : 'new'}"><span class="q">${l.qty}×</span><span class="n">${esc(l.name)}</span><span class="p">${gbp(l.total_pence)}</span>`
        + (l.mods.length ? `<span class="m">${l.mods.map(esc).join(', ')}</span>` : '')
        + (l.notes ? `<span class="note">“${esc(l.notes)}”</span>` : '') + '</li>';
    }).join('');
    shownKeys = keys;
    const last = $('#lines li:last-child'); if (last && view === 'basket') last.scrollIntoView({ block: 'nearest' });
    $('#title').textContent = d.order_number ? `Order #${d.order_number}` : 'Your order';
    $('#who').textContent = d.customer_name || '';
    $('#discRow').hidden = !d.discount_pence; $('#disc').textContent = '−' + gbp(d.discount_pence);
    $('#rewardRow').hidden = !d.reward_pence; $('#reward').textContent = '−' + gbp(d.reward_pence);
    $('#total').textContent = gbp(d.total_pence);
    const paying = view === 'pay' || view === 'failed';
    $('#payBox').hidden = !paying;
    if (paying) {
      // A split bill pays in parts: show what this payment is
      $('#amount').textContent = gbp(d.amount_pence ?? d.total_pence);
      $('#payMsg').textContent = d.message || '';
    }
  }

  async function load() {
    try { render(await (await fetch(`api/display?till=${encodeURIComponent(till)}`)).json()); } catch { /* the feed will catch up */ }
  }
  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, '')}ws`);
    ws.onopen = () => { $('#conn').classList.add('on'); load(); };
    ws.onclose = () => { $('#conn').classList.remove('on'); setTimeout(connect, 2000); };
    ws.onmessage = (e) => {
      const { type, data } = JSON.parse(e.data);
      if (type === 'display.updated') render(data);
    };
  }
  // Keep the tablet's screen on
  const wake = () => navigator.wakeLock?.request('screen').catch(() => {});
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
  wake();
  connect();
})();
