// Scran management: sales reports for managers. Phone first. Talks to /management/api (relative URLs).
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (p, whole = false) => {
    const v = (p || 0) / 100;
    return (v < 0 ? '−£' : '£') + Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 });
  };
  const short = (p) => { const v = (p || 0) / 100; return v >= 1000 ? `£${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : `£${Math.round(v)}`; };
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const TYPE = { eat_in: 'Eat in', takeaway: 'Takeaway', collection: 'Collection', delivery: 'Delivery' };
  const METHOD = { card: 'Card', cash: 'Cash', split: 'Split', comp: 'Comp', unpaid: 'Pay later' };
  const HOW = { square: 'back to card (Square)', sumup: 'back to card (SumUp)', cash: 'cash from till', card_machine: 'on the card machine' };
  const STATUS = { new: 'New', preparing: 'Preparing', ready: 'Ready', collected: 'Done', cancelled: 'Voided' };

  // ---------- Dates (all in London time) ----------
  const londonDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const parse = (day) => new Date(day + 'T12:00:00Z');
  const addDays = (day, n) => new Date(parse(day).getTime() + n * 86400000).toISOString().slice(0, 10);
  const span = (a, b) => Math.round((parse(b) - parse(a)) / 86400000) + 1;
  const monday = (day) => addDays(day, -((parse(day).getUTCDay() + 6) % 7));
  const monthStart = (day) => day.slice(0, 8) + '01';
  const monthEnd = (day) => { const d = parse(monthStart(day)); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
  const addMonths = (day, n) => { const d = parse(monthStart(day)); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };
  const min = (a, b) => (a < b ? a : b);
  const fmt = (day, opts) => parse(day).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });
  const dayName = (day) => fmt(day, { weekday: 'short', day: 'numeric', month: 'short' });
  const timeOf = (iso) => new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
  const whenOf = (iso) => `${dayName(londonDay(new Date(iso)))}, ${timeOf(iso)}`;

  // ---------- State ----------
  const state = { period: 'today', unit: 'day', from: londonDay(), to: londonDay(), tab: 'overview', itemsBy: 'sales', q: '', data: null, orders: null, showAllItems: false };
  const saved = JSON.parse(localStorage.getItem('scran-mgr') || '{}');
  if (saved.tab) state.tab = saved.tab;
  const remember = () => localStorage.setItem('scran-mgr', JSON.stringify({ tab: state.tab, period: state.period }));

  function setPeriod(p) {
    const t = londonDay();
    state.period = p;
    if (p === 'today') Object.assign(state, { unit: 'day', from: t, to: t });
    if (p === 'yesterday') Object.assign(state, { unit: 'day', from: addDays(t, -1), to: addDays(t, -1) });
    if (p === 'week') Object.assign(state, { unit: 'week', from: monday(t), to: t });
    if (p === 'lastweek') Object.assign(state, { unit: 'week', from: addDays(monday(t), -7), to: addDays(monday(t), -1) });
    if (p === 'month') Object.assign(state, { unit: 'month', from: monthStart(t), to: t });
    if (p === 'lastmonth') { const s = addMonths(t, -1); Object.assign(state, { unit: 'month', from: s, to: monthEnd(s) }); }
    if (p === 'last30') Object.assign(state, { unit: 'span', from: addDays(t, -29), to: t });
    if (p === 'custom') Object.assign(state, { unit: 'span' });
    remember();
  }

  function stepPeriod(dir) {
    const t = londonDay();
    if (state.unit === 'day') state.from = state.to = addDays(state.from, dir);
    else if (state.unit === 'week') { state.from = addDays(monday(state.from), 7 * dir); state.to = min(addDays(state.from, 6), t); }
    else if (state.unit === 'month') { state.from = addMonths(state.from, dir); state.to = min(monthEnd(state.from), t); }
    else { const n = span(state.from, state.to); state.from = addDays(state.from, n * dir); state.to = min(addDays(state.to, n * dir), t); }
    // Name the period again if it lands on one of the chips
    const y = addDays(t, -1);
    if (state.unit === 'day') state.period = state.from === t ? 'today' : state.from === y ? 'yesterday' : 'other';
    else if (state.unit === 'week') state.period = state.from === monday(t) ? 'week' : state.from === addDays(monday(t), -7) ? 'lastweek' : 'other';
    else if (state.unit === 'month') state.period = state.from === monthStart(t) ? 'month' : state.from === addMonths(t, -1) ? 'lastmonth' : 'other';
    else state.period = 'custom';
    load();
  }

  // Like for like: a day against the same weekday last week, a week against the week before, a month against the month before
  function compareRange() {
    if (state.unit === 'day') return { from: addDays(state.from, -7), to: addDays(state.to, -7), label: `last ${fmt(state.from, { weekday: 'long' })}` };
    if (state.unit === 'week') return { from: addDays(state.from, -7), to: addDays(state.to, -7), label: 'the week before' };
    if (state.unit === 'month') {
      const f = addMonths(state.from, -1);
      return { from: f, to: min(addDays(f, span(state.from, state.to) - 1), monthEnd(f)), label: 'the month before' };
    }
    const n = span(state.from, state.to);
    return { from: addDays(state.from, -n), to: addDays(state.from, -1), label: `the ${plural(n, 'day')} before` };
  }

  function rangeLabel() {
    const t = londonDay();
    if (state.unit === 'day') return (state.from === t ? 'Today · ' : state.from === addDays(t, -1) ? 'Yesterday · ' : '') + dayName(state.from);
    if (state.unit === 'month') return fmt(state.from, { month: 'long', year: 'numeric' }) + (state.to === t && state.from === monthStart(t) ? ' so far' : '');
    if (state.from === state.to) return dayName(state.from);
    const sameYear = state.from.slice(0, 4) === state.to.slice(0, 4);
    return `${fmt(state.from, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })} – ${fmt(state.to, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  }

  // ---------- API ----------
  async function api(path, opts = {}) {
    const r = await fetch('api/' + path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts });
    if (r.status === 401 && !path.startsWith('login')) { showLogin(); throw new Error('signed out'); }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || 'Something went wrong');
    return body;
  }
  const rangeQuery = () => `from=${state.from}&to=${state.to}`;

  // ---------- Sign in ----------
  function showLogin(msg = '') {
    $('#app').hidden = true; $('#login').hidden = false;
    $('#login-error').textContent = msg;
    setTimeout(() => $('#password').focus(), 50);
  }
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button'); btn.disabled = true;
    try {
      await api('login', { method: 'POST', body: JSON.stringify({ password: $('#password').value }) });
      $('#password').value = '';
      start();
    } catch (err) { $('#login-error').textContent = err.message; }
    btn.disabled = false;
  });
  $('#logout').addEventListener('click', async () => { await api('logout', { method: 'POST' }).catch(() => {}); showLogin(); });

  // ---------- Loading ----------
  let seq = 0;
  async function load() {
    renderPeriod();
    const my = ++seq;
    $('#view').innerHTML = '<div class="loading">Loading…</div>';
    try {
      const c = compareRange();
      const [data, orders] = await Promise.all([
        api(`summary?${rangeQuery()}&cfrom=${c.from}&cto=${c.to}`),
        state.tab === 'orders' ? api(`orders?${rangeQuery()}&q=${encodeURIComponent(state.q)}`) : null,
      ]);
      if (my !== seq) return;
      state.data = data; state.data.compare_label = c.label; state.orders = orders;
      render();
    } catch (err) {
      if (my === seq && err.message !== 'signed out') $('#view').innerHTML = `<div class="empty">${esc(err.message)}<br><button class="more" onclick="location.reload()">Try again</button></div>`;
    }
  }

  function renderPeriod() {
    for (const b of document.querySelectorAll('#chips button')) b.classList.toggle('on', b.dataset.p === state.period);
    $('#range-label').textContent = rangeLabel();
    $('#next').disabled = state.to >= londonDay();
    $('#custom').hidden = state.period !== 'custom';
    $('#from').value = state.from; $('#to').value = state.to;
    $('#from').max = $('#to').max = londonDay();
    for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === state.tab);
  }

  function render() {
    const v = $('#view');
    v.innerHTML = { overview, items, staff, orders: ordersView, refunds: refundsView }[state.tab]();
    v.querySelectorAll('[data-order]').forEach((el) => el.addEventListener('click', () => openOrder(Number(el.dataset.order))));
    bindChart(v);
    if (state.tab === 'items') v.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => { state.itemsBy = b.dataset.by; render(); }));
    if (state.tab === 'items') v.querySelector('#all-items')?.addEventListener('click', () => { state.showAllItems = true; render(); });
    if (state.tab === 'orders') {
      const box = v.querySelector('#q');
      let t;
      box.addEventListener('input', () => { clearTimeout(t); t = setTimeout(async () => {
        state.q = box.value;
        state.orders = await api(`orders?${rangeQuery()}&q=${encodeURIComponent(state.q)}`);
        v.querySelector('#order-list').outerHTML = orderList(state.orders);
        v.querySelectorAll('[data-order]').forEach((el) => el.addEventListener('click', () => openOrder(Number(el.dataset.order))));
      }, 250); });
    }
  }

  // ---------- Pieces ----------
  function change(now, before, label) {
    if (!before) return now ? `<div class="change muted">Nothing to compare with ${esc(label)}</div>` : '';
    const pct = Math.round(((now - before) / before) * 100);
    const cls = pct > 0 ? 'up' : pct < 0 ? 'down' : '';
    const arrow = pct > 0 ? '▲' : pct < 0 ? '▼' : '';
    return `<div class="change ${cls}">${arrow} ${Math.abs(pct)}% <span class="muted">vs ${esc(label)} (${money(before, true)})</span></div>`;
  }

  // Column chart, one series. points: [{ label, tip, value }]
  function columns(points, { note = '' } = {}) {
    if (!points.length || points.every((p) => !p.value)) return '<div class="empty">No sales in this period</div>';
    const W = 340, H = 150, top = 8, left = 34, bottom = 20;
    const max = Math.max(...points.map((p) => p.value)) || 1;
    const nice = niceMax(max);
    const n = points.length, slot = (W - left) / n, gap = n > 40 ? 1 : 2;
    const bw = Math.max(1, slot - gap), y = (v) => top + (H - top - bottom) * (1 - v / nice);
    const grid = [0, 0.5, 1].map((f) => `<line x1="${left}" x2="${W}" y1="${y(nice * f)}" y2="${y(nice * f)}"/><text x="${left - 6}" y="${y(nice * f) + 4}" text-anchor="end">${short(nice * f)}</text>`).join('');
    const every = Math.ceil(n / 7);
    const bars = points.map((p, i) => {
      const x = left + i * slot + gap / 2, h = Math.max(0, y(0) - y(p.value));
      const r = Math.min(4, bw / 2, h);
      // Rounded top, square base on the baseline
      const path = h ? `M${x},${y(0)}V${y(0) - h + r}Q${x},${y(0) - h} ${x + r},${y(0) - h}H${x + bw - r}Q${x + bw},${y(0) - h} ${x + bw},${y(0) - h + r}V${y(0)}Z` : '';
      return `<rect class="hit" x="${left + i * slot}" y="${top}" width="${slot}" height="${H - top - bottom + bottom}" data-tip="${esc(p.tip)}" data-i="${i}"/>`
        + (path ? `<path class="bar" d="${path}"/>` : '')
        + (i % every === 0 ? `<text x="${x + bw / 2}" y="${H - 4}" text-anchor="middle">${esc(p.label)}</text>` : '');
    }).join('');
    return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Sales chart">
      <g class="grid">${grid}</g><g class="axis">${bars}</g></svg>${note ? `<div class="chart-note">${note}</div>` : ''}</div>`;
  }
  function niceMax(v) {
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }
  // Tap or hover a column to see its numbers
  function bindChart(root) {
    const tip = $('#tip');
    const show = (el, x, y) => {
      root.querySelectorAll('.bar.sel').forEach((b) => b.classList.remove('sel'));
      el.nextElementSibling?.classList?.contains('bar') && el.nextElementSibling.classList.add('sel');
      tip.innerHTML = el.dataset.tip; tip.hidden = false;
      tip.style.left = Math.min(Math.max(x, 80), innerWidth - 80) + 'px'; tip.style.top = (y - 10) + 'px';
    };
    root.querySelectorAll('.hit').forEach((el) => {
      el.addEventListener('pointerenter', (e) => show(el, e.clientX, el.getBoundingClientRect().top + 24));
      el.addEventListener('pointerdown', (e) => show(el, e.clientX, el.getBoundingClientRect().top + 24));
      el.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { tip.hidden = true; el.nextElementSibling?.classList?.remove('sel'); } });
    });
  }
  document.addEventListener('pointerdown', (e) => { if (!e.target.classList?.contains('hit')) { $('#tip').hidden = true; document.querySelectorAll('.bar.sel').forEach((b) => b.classList.remove('sel')); } });
  addEventListener('scroll', () => { $('#tip').hidden = true; }, { passive: true });

  const meterList = (rows, { value, label, sub, max }) => {
    if (!rows.length) return '<div class="empty">Nothing yet</div>';
    const top = max ?? Math.max(...rows.map(value), 1);
    return `<ul class="list">${rows.map((r, i) => `<li>
      <div class="row"><span class="name">${label(r, i)}</span><span class="val">${r._val ?? ''}</span></div>
      ${sub ? `<div class="sub">${sub(r)}</div>` : ''}
      <div class="meter"><i style="width:${(value(r) / top) * 100}%"></i></div></li>`).join('')}</ul>`;
  };

  // ---------- Sales (overview) ----------
  function overview() {
    const d = state.data, t = d.totals;
    let chart, title;
    if (d.from === d.to) {
      title = 'Sales by hour';
      const hs = d.hours; const lo = Math.min(8, ...hs.map((h) => h.hour)), hi = Math.max(16, ...hs.map((h) => h.hour));
      const pts = [];
      for (let h = lo; h <= hi; h++) {
        const x = hs.find((e) => e.hour === h) || { orders: 0, sales_pence: 0 };
        pts.push({ label: `${h}`, value: x.sales_pence, tip: `${String(h).padStart(2, '0')}:00 · <b>${money(x.sales_pence)}</b> · ${plural(x.orders, 'order')}` });
      }
      chart = columns(pts, { note: 'Hour the order was taken' });
    } else if (d.days.length <= 62) {
      title = 'Sales by day';
      chart = columns(d.days.map((x) => ({ label: d.days.length <= 7 ? fmt(x.day, { weekday: 'short' }) : fmt(x.day, { day: 'numeric' }), value: x.sales_pence,
        tip: `${dayName(x.day)} · <b>${money(x.sales_pence)}</b> · ${plural(x.orders, 'order')}` })));
    } else {
      title = 'Sales by week';
      chart = columns(d.weeks.map((x) => ({ label: fmt(x.week, { day: 'numeric', month: 'short' }), value: x.sales_pence,
        tip: `Week of ${fmt(x.week, { day: 'numeric', month: 'short' })} · <b>${money(x.sales_pence)}</b> · ${plural(x.orders, 'order')}` })), { note: 'Weeks start on Monday' });
    }
    const pm = d.payment_methods.filter((m) => m.pence > 0);
    const pmTotal = pm.reduce((s, m) => s + m.pence, 0);
    const colour = (m) => (m === 'card' ? 'var(--series-1)' : m === 'cash' ? 'var(--series-2)' : 'var(--muted)');
    const busiest = d.days.length >= 7 ? d.weekdays : null;

    return `
      <section class="card hero">
        <div class="label">Takings after refunds</div>
        <div class="big">${money(t.net_pence)}</div>
        ${change(t.net_pence, d.previous.net_pence, d.compare_label)}
      </section>
      <div class="kpis">
        <div class="kpi"><div class="label">Orders</div><div class="val">${t.orders}</div>${d.previous.orders ? `<div class="sub">${d.previous.orders} ${esc(d.compare_label)}</div>` : ''}</div>
        <div class="kpi"><div class="label">Average order</div><div class="val">${money(t.average_pence)}</div></div>
        <button class="kpi" data-goto="refunds"><div class="label">Refunds</div><div class="val">${money(t.refunds_pence)}</div><div class="sub">${plural(d.refunds.length, 'refund')}</div></button>
        <button class="kpi" data-goto="refunds"><div class="label">Voided bills</div><div class="val">${t.voids.count}</div><div class="sub">${money(t.voids.pence)}</div></button>
        <div class="kpi"><div class="label">Discounts &amp; comps</div><div class="val">${money(t.discounts.pence + t.comps.pence)}</div><div class="sub">${plural(t.discounts.count + t.comps.count, 'bill')}</div></div>
        <div class="kpi"><div class="label">Loyalty rewards</div><div class="val">${money(t.loyalty_rewards.pence)}</div><div class="sub">${plural(t.loyalty_rewards.count, 'reward')} · ${plural(t.customers, 'member')}</div></div>
      </div>

      <section class="card"><h2>${title}<small>${money(t.sales_pence, true)}</small></h2>${chart}</section>

      <section class="card"><h2>How customers paid<small>${money(pmTotal)}</small></h2>
        ${pm.length ? `<div class="split">${pm.map((m) => `<i style="flex:${m.pence};background:${colour(m.method)}"></i>`).join('')}</div>
        <div class="legend">${pm.map((m) => `<span style="--c:${colour(m.method)}">${METHOD[m.method] || m.method} ${Math.round((m.pence / pmTotal) * 100)}%</span>`).join('')}</div>
        <ul class="list">${pm.map((m) => `<li><div class="row"><span class="name">${METHOD[m.method] || m.method} <span class="sub">· ${plural(m.count, 'payment')}</span></span><span class="val">${money(m.pence)}</span></div>
          ${m.refunded_pence ? `<div class="sub">${money(m.refunded_pence)} refunded</div>` : ''}</li>`).join('')}</ul>
        ${d.card_brands.length > 1 ? `<div class="sub muted" style="margin-top:6px">Cards: ${d.card_brands.map((b) => `${esc(b.brand.replace(/_/g, ' ').toLowerCase())} ${money(b.pence, true)}`).join(' · ')}</div>` : ''}`
        : '<div class="empty">No payments in this period</div>'}
      </section>

      <section class="card"><h2>Eat in or take away</h2>
        ${meterList(d.order_types.map((x) => ({ ...x, _val: money(x.sales_pence) })), { value: (x) => x.sales_pence, label: (x) => TYPE[x.type] || x.type, sub: (x) => `${plural(x.orders, 'order')} · avg ${money(Math.round(x.sales_pence / x.orders))}` })}
      </section>

      ${busiest ? `<section class="card"><h2>Average day of the week</h2>
        ${meterList(busiest.map((w) => ({ ...w, avg: w.days ? Math.round(w.sales_pence / w.days) : 0, _val: money(w.days ? Math.round(w.sales_pence / w.days) : 0, true) })),
          { value: (w) => w.avg, label: (w) => w.name, sub: (w) => `${w.days ? (w.orders / w.days).toFixed(1) : 0} orders a day` })}</section>` : ''}

      <section class="card"><h2>Summary</h2><div class="sum-rows">
        <div class="row"><span>Sales before discounts</span><span class="money">${money(t.gross_pence)}</span></div>
        ${t.discounts.pence ? `<div class="row"><span>Discounts</span><span class="money">−${money(t.discounts.pence)}</span></div>` : ''}
        ${t.comps.pence ? `<div class="row"><span>Comps</span><span class="money">−${money(t.comps.pence)}</span></div>` : ''}
        ${t.loyalty_rewards.pence ? `<div class="row"><span>Loyalty rewards</span><span class="money">−${money(t.loyalty_rewards.pence)}</span></div>` : ''}
        <div class="row total"><span>Sales</span><span class="money">${money(t.sales_pence)}</span></div>
        ${t.refunds_pence ? `<div class="row"><span>Refunds given</span><span class="money">−${money(t.refunds_pence)}</span></div>` : ''}
        <div class="row total"><span>Takings after refunds</span><span class="money">${money(t.net_pence)}</span></div>
        ${t.unpaid_pence ? `<div class="row muted"><span>Still to pay (pay later)</span><span class="money">${money(t.unpaid_pence)}</span></div>` : ''}
        <div class="row muted"><span>Voided bills (not counted)</span><span class="money">${money(t.voids.pence)}</span></div>
      </div></section>

      ${t.vat ? `<section class="card"><h2>VAT</h2><div class="sum-rows">
        ${t.vat.rates.map((v) => `<div class="row"><span>${v.rate_bp / 100}% on ${money(v.sales_pence)} sales</span><span class="money">${money(v.sales_vat_pence)}</span></div>`).join('')}
        ${t.vat.refunds_vat_pence ? `<div class="row"><span>VAT on refunds</span><span class="money">−${money(t.vat.refunds_vat_pence)}</span></div>` : ''}
        <div class="row total"><span>VAT due</span><span class="money">${money(t.vat.vat_pence)}</span></div>
        <div class="row muted"><span>Sales after refunds, less VAT</span><span class="money">${money(t.net_pence - t.vat.vat_pence)}</span></div>
      </div></section>` : ''}`;
  }

  // ---------- Items ----------
  function items() {
    const d = state.data, by = state.itemsBy;
    const val = (x) => (by === 'sales' ? x.sales_pence : x.quantity);
    const show = (x) => (by === 'sales' ? money(x.sales_pence) : `${x.quantity} sold`);
    const list = [...d.items].sort((a, b) => val(b) - val(a));
    const shown = state.showAllItems ? list : list.slice(0, 25);
    const cats = [...d.categories].sort((a, b) => val(b) - val(a));
    return `
      <div class="seg"><button data-by="sales" class="${by === 'sales' ? 'on' : ''}">By takings</button><button data-by="qty" class="${by === 'qty' ? 'on' : ''}">By number sold</button></div>
      <section class="card"><h2>Top items<small>${plural(list.length, 'item')}</small></h2>
        ${meterList(shown.map((x) => ({ ...x, _val: show(x) })), { value: val, max: list.length ? val(list[0]) : 1,
          label: (x, i) => `<span class="rank">${i + 1}</span>${esc(x.name)}`, sub: (x) => `${esc(x.category)} · ${by === 'sales' ? `${x.quantity} sold` : money(x.sales_pence)}` })}
        ${list.length > shown.length ? `<button class="more" id="all-items">Show all ${list.length}</button>` : ''}
      </section>
      <section class="card"><h2>Categories</h2>
        ${meterList(cats.map((x) => ({ ...x, _val: show(x) })), { value: val, label: (x) => esc(x.name), sub: (x) => (by === 'sales' ? `${x.quantity} sold` : money(x.sales_pence)) })}
      </section>
      <p class="chart-note">Item takings are before any discount on the whole bill. Voided bills aren't counted.</p>`;
  }

  // ---------- Staff ----------
  function staff() {
    const d = state.data;
    if (!d.staff.length) return '<div class="empty">No orders in this period</div>';
    return d.staff.map((p) => `<section class="card staff-card">
      <h2><span>${esc(p.name)}</span><small>${money(p.sales_pence)}</small></h2>
      <div class="stats">
        <div><b>${p.orders}</b><span>orders taken</span></div>
        <div><b>${p.orders ? money(Math.round(p.sales_pence / p.orders)) : '–'}</b><span>average</span></div>
        <div><b>${p.refunds ? money(p.refunds_pence) : '–'}</b><span>${plural(p.refunds, 'refund')}</span></div>
      </div>
      ${p.voids ? `<div class="sub muted" style="margin-top:8px">Voided ${plural(p.voids, 'bill')} worth ${money(p.voids_pence)}</div>` : ''}
    </section>`).join('') + '<p class="chart-note">Orders count for whoever was signed in on the till when they were taken. "Not recorded" is orders taken with nobody picked.</p>';
  }

  // ---------- Orders ----------
  function orderList(o) {
    if (!o) return '<div id="order-list" class="loading">Loading…</div>';
    if (!o.orders.length) return `<div id="order-list" class="empty">${state.q ? 'No orders match' : 'No orders in this period'}</div>`;
    const multiDay = state.from !== state.to;
    return `<div id="order-list"><div class="sub muted" style="margin-bottom:4px">${plural(o.total, 'order')}${o.total > o.orders.length ? `, newest ${o.orders.length} shown. Search, or download the CSV for all of them.` : ''}</div>
      ${o.orders.map((x) => `<button class="order" data-order="${x.id}">
        <span class="t">#${x.number} ${esc(x.customer_name || '')}${x.status === 'cancelled' ? '<span class="chip void">Voided</span>' : ''}${x.refunded_pence ? '<span class="chip refund">Refunded</span>' : ''}${x.payment_method === 'unpaid' ? '<span class="chip unpaid">Pay later</span>' : ''}</span>
        <span class="a">${money(x.total_pence)}</span>
        <span class="m">${multiDay ? dayName(x.business_day) + ', ' : ''}${timeOf(x.created_at)} · ${TYPE[x.order_type] || x.order_type} · ${METHOD[x.payment_method] || x.payment_method}${x.taken_by_name ? ' · ' + esc(x.taken_by_name) : ''}</span>
        <span class="m a">${plural(x.items || 0, 'item')}</span>
      </button>`).join('')}</div>`;
  }
  function ordersView() {
    return `<div class="search"><input id="q" type="search" placeholder="Ticket number, name or card last 4" value="${esc(state.q)}" enterkeyhint="search">
      <a href="api/orders.csv?${rangeQuery()}" download>CSV</a></div>
      <section class="card">${orderList(state.orders)}</section>`;
  }

  async function openOrder(id) {
    const o = await api(`orders/${id}`);
    const pay = o.payments.map((p) => `<tr><td>${METHOD[p.method] || p.method}${p.card_last4 ? ` ${esc((p.card_brand || '').replace(/_/g, ' ').toLowerCase())} ••${esc(p.card_last4)}` : ''}<div class="mods">${timeOf(p.at)}${p.by_name ? ' · ' + esc(p.by_name) : ''}</div></td><td class="r">${money(p.amount_pence)}</td></tr>`).join('');
    const refs = o.refunds.map((r) => `<tr><td>${esc(r.reason)}<div class="mods">${whenOf(r.at)} · ${HOW[r.how] || r.how}${r.by_name ? ' · ' + esc(r.by_name) : ''}</div></td><td class="r">−${money(r.amount_pence)}</td></tr>`).join('');
    $('#sheet-body').innerHTML = `<header><div><h3>#${o.number} ${esc(o.customer_name || '')}</h3>
        <div class="muted">${dayName(o.business_day)}, ${timeOf(o.created_at)} · ${TYPE[o.order_type] || o.order_type}${o.table_ref ? ' · table ' + esc(o.table_ref) : ''}${o.taken_by_name ? ' · ' + esc(o.taken_by_name) : ''}</div>
        <div class="muted">${STATUS[o.status] || o.status}</div></div>
        <button class="close" aria-label="Close">×</button></header>
      ${o.status === 'cancelled' ? `<p class="chip void" style="margin:6px 0">Voided: ${esc(o.void_reason || '')}${o.voided_by_name ? ' · ' + esc(o.voided_by_name) : ''}</p>` : ''}
      <table class="lines">${o.lines.map((l) => `<tr><td>${l.quantity} × ${esc(l.name)}${l.modifiers.length ? `<div class="mods">${l.modifiers.map((m) => esc(m.name)).join(', ')}</div>` : ''}${l.notes ? `<div class="mods">${esc(l.notes)}</div>` : ''}</td><td class="r">${money(l.line_total_pence)}</td></tr>`).join('')}
        ${o.discount_pence ? `<tr><td>${o.discount_kind === 'comp' ? 'Comp' : 'Discount'}${o.discount_reason ? `<div class="mods">${esc(o.discount_reason)}</div>` : ''}</td><td class="r">−${money(o.discount_pence)}</td></tr>` : ''}
        ${o.loyalty_reward_pence ? `<tr><td>Loyalty reward</td><td class="r">−${money(o.loyalty_reward_pence)}</td></tr>` : ''}
        <tr><td><b>Total</b></td><td class="r"><b>${money(o.total_pence)}</b></td></tr></table>
      ${pay ? `<h4>Payments</h4><table class="lines">${pay}</table>` : ''}
      ${refs ? `<h4>Refunds</h4><table class="lines">${refs}</table>` : ''}
      ${o.notes ? `<h4>Notes</h4><p>${esc(o.notes)}</p>` : ''}`;
    $('#sheet-body .close').addEventListener('click', () => $('#sheet').close());
    $('#sheet').showModal();
  }
  $('#sheet').addEventListener('click', (e) => { if (e.target === $('#sheet')) $('#sheet').close(); });

  // ---------- Refunds and voids ----------
  function refundsView() {
    const d = state.data;
    const refunds = d.refunds.length ? `<ul class="list">${d.refunds.map((r) => `<li><button class="order" data-order="${r.order_id}" style="padding:0;border:0">
        <span class="t">#${r.order_number} ${esc(r.customer_name || '')}</span><span class="a">−${money(r.amount_pence)}</span>
        <span class="m">${whenOf(r.at)} · ${METHOD[r.method] || r.method}, ${HOW[r.how] || r.how}${r.by ? ' · ' + esc(r.by) : ''}</span><span></span>
        <span class="m" style="grid-column:1/-1">“${esc(r.reason)}”</span></button></li>`).join('')}</ul>` : '<div class="empty">No refunds in this period</div>';
    const voids = d.voids.length ? `<ul class="list">${d.voids.map((v) => `<li><button class="order" data-order="${v.order_id}" style="padding:0;border:0">
        <span class="t">#${v.order_number} ${esc(v.customer_name || '')}</span><span class="a">${money(v.total_pence)}</span>
        <span class="m">${whenOf(v.at)}${v.by ? ' · ' + esc(v.by) : ''}</span><span></span>
        <span class="m" style="grid-column:1/-1">“${esc(v.reason || '')}”</span></button></li>`).join('')}</ul>` : '<div class="empty">No voided bills in this period</div>';
    return `<section class="card"><h2>Refunds<small>${money(d.totals.refunds_pence)}</small></h2>${refunds}</section>
      <section class="card"><h2>Voided bills<small>${money(d.totals.voids.pence)}</small></h2>${voids}</section>`;
  }

  // ---------- Wiring ----------
  $('#chips').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    setPeriod(b.dataset.p);
    if (b.dataset.p === 'custom') { renderPeriod(); return; }
    load();
  });
  for (const id of ['#from', '#to']) $(id).addEventListener('change', () => {
    if (!$('#from').value || !$('#to').value) return;
    state.from = min($('#from').value, $('#to').value); state.to = $('#from').value > $('#to').value ? $('#from').value : $('#to').value;
    state.unit = 'span'; load();
  });
  $('#prev').addEventListener('click', () => stepPeriod(-1));
  $('#next').addEventListener('click', () => stepPeriod(1));
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.tab = b.dataset.tab; remember(); scrollTo(0, 0);
    if (state.tab === 'orders' && !state.orders) load(); else { renderPeriod(); render(); }
  });
  $('#view').addEventListener('click', (e) => {
    const g = e.target.closest('[data-goto]'); if (!g) return;
    state.tab = g.dataset.goto; remember(); renderPeriod(); render(); scrollTo(0, 0);
  });
  // Keep today's numbers fresh while the page is open
  setInterval(() => { if (!document.hidden && state.to === londonDay() && !$('#app').hidden && !$('#sheet').open) load(); }, 120000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#app').hidden && state.to === londonDay()) load(); });

  async function start() {
    $('#login').hidden = true; $('#app').hidden = false;
    setPeriod(saved.period && saved.period !== 'custom' && saved.period !== 'other' ? saved.period : 'today');
    load();
  }

  api('session').then((s) => {
    $('#test-badge').hidden = !s.test_mode;
    if (!s.set_up) return showLogin('The manager password has not been set up on the server yet.');
    s.signed_in ? start() : showLogin();
  }).catch(() => showLogin('Can’t reach the server. Check the connection and reload.'));
})();
