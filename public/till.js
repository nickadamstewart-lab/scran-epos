// Scran till front end. Vanilla JS, no build step, so it runs on any tablet browser.
const $ = (s) => document.querySelector(s);
const gbp = (p) => '£' + (p / 100).toFixed(2);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  menu: { categories: [] },
  catId: null,
  basket: [],          // { key, item, mods: [modifier], qty, notes, unit }
  orderType: 'takeaway',
  orders: [],
  orderFilter: 'open',
  soldOutMode: false,
  cardMode: 'manual', // terminal | simulate | manual, from /api/config
  deliveriesEnabled: true,
  tables: [],          // floor plan from /api/tables
  tableRef: null,      // table chosen for the current eat-in order
  linkFrom: null,      // order id being linked from the Today's orders list
  staff: [],           // team list from /api/kds/staff
  takenBy: null,       // staff id on this till, remembered on this device
};
try { state.takenBy = localStorage.getItem('scran.takenBy'); } catch {}
const staffById = (id) => state.staff.find((p) => p.id === id);
// state.squareAppId is set from /api/config in square_app mode
const TYPE_LABEL = { eat_in: 'Eat in', takeaway: 'Takeaway', collection: 'Collection', delivery: 'Delivery' };

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

async function loadMenu() {
  state.menu = await api('/api/menu');
  if (!state.menu.categories.some((c) => c.id === state.catId)) state.catId = state.menu.categories[0]?.id ?? null;
  renderCats(); renderItems();
}

async function loadOrders() {
  state.orders = await api('/api/orders');
  renderOrders();
}

// ---------- Live updates (the kitchen display will listen to the same feed) ----------
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => { $('#conn').classList.add('on'); loadOrders(); };
  ws.onclose = () => { $('#conn').classList.remove('on'); setTimeout(connect, 2000); };
  ws.onmessage = (e) => {
    const { type, data } = JSON.parse(e.data);
    if (type === 'menu.updated') { state.menu = data; renderCats(); renderItems(); }
    if (type === 'kds.staff') { state.staff = data; renderWho(); renderOrders(); }
    if (type === 'tables.updated') { state.tables = data; if ($('#floorDialog').open && !floor.edit) renderFloor(); }
    if (type === 'settings.updated') { state.deliveriesEnabled = data.deliveries_enabled; renderBasket(); }
    if (type === 'order.created' || type === 'order.updated') {
      const i = state.orders.findIndex((o) => o.id === data.id);
      if (i >= 0) state.orders[i] = data; else state.orders.unshift(data);
      renderOrders(); renderBasket();
    }
  };
}

// ---------- Menu ----------
function renderCats() {
  $('#cats').innerHTML = state.menu.categories.map((c) =>
    `<button data-cat="${c.id}" class="${c.id === state.catId ? 'on' : ''}" style="--c:${esc(c.colour || '')}">${esc(c.name)}</button>`).join('');
}
function currentCat() { return state.menu.categories.find((c) => c.id === state.catId); }
function renderItems() {
  const cat = currentCat();
  $('#items').innerHTML = (cat?.items || []).map((i) =>
    `<button class="item ${i.sold_out ? 'out' : ''}" data-item="${i.id}" style="--c:${esc(cat.colour || '')}"><span class="name">${esc(i.name)}</span><span class="p">${gbp(i.price_pence)}</span></button>`).join('');
}
$('#cats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]'); if (!b) return;
  state.catId = Number(b.dataset.cat); renderCats(); renderItems();
});
$('#items').addEventListener('click', (e) => {
  const b = e.target.closest('[data-item]'); if (!b) return;
  const item = currentCat().items.find((i) => i.id === Number(b.dataset.item));
  if (state.soldOutMode) {
    api(`/api/items/${item.id}`, { method: 'PATCH', body: JSON.stringify({ sold_out: !item.sold_out }) })
      .then((menu) => { state.menu = menu; renderItems(); }).catch((err) => console.error(err));
    return;
  }
  if (item.sold_out) return;
  // Items with no options, or only optional ones, go straight in; tap the basket line to edit later
  if (item.modifier_groups.length === 0) addToBasket(item, [], 1, '');
  else openMods(item);
});

$('#deliveryToggle').onclick = async () => {
  try {
    const st = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ deliveries_enabled: !state.deliveriesEnabled }) });
    state.deliveriesEnabled = st.deliveries_enabled; renderBasket();
  } catch (err) { console.error(err); }
};

$('#soldOutBtn').onclick = () => {
  state.soldOutMode = !state.soldOutMode;
  $('#soldOutBtn').classList.toggle('on', state.soldOutMode);
  $('#soldOutBtn').textContent = state.soldOutMode ? 'Done' : 'Sold out mode';
  document.body.classList.toggle('soldout-mode', state.soldOutMode);
};

// ---------- Options sheet ----------
let modCtx = null; // { item, selected: Set<modId>, qty, editKey }
function openMods(item, existing) {
  modCtx = {
    item,
    selected: new Set(existing ? existing.mods.map((m) => m.id) : item.modifier_groups.flatMap((g) => g.modifiers.filter((m) => m.is_default).map((m) => m.id))),
    qty: existing?.qty ?? 1,
    editKey: existing?.key ?? null,
  };
  $('#modTitle').textContent = item.name;
  $('#modNote').value = existing?.notes ?? '';
  $('#modAdd').textContent = existing ? 'Update' : 'Add';
  renderMods();
  $('#modDialog').showModal();
}
function selectedMods() {
  return modCtx.item.modifier_groups.flatMap((g) => g.modifiers.filter((m) => modCtx.selected.has(m.id)).map((m) => ({ ...m, group_id: g.id, group_name: g.name })));
}
function renderMods() {
  const { item, selected, qty } = modCtx;
  $('#modGroups').innerHTML = item.modifier_groups.map((g) => {
    const rule = g.min_select > 0 ? `<span class="req">${g.min_select === g.max_select ? `choose ${g.min_select}` : `choose ${g.min_select}–${g.max_select}`}</span>` : (g.max_select > 1 ? `up to ${g.max_select}` : 'optional');
    return `<div class="group"><h3>${esc(g.name)} · ${rule}</h3><div class="opts">${g.modifiers.map((m) =>
      `<button type="button" class="opt ${selected.has(m.id) ? 'on' : ''}" data-g="${g.id}" data-m="${m.id}"><span>${esc(m.name)}</span>${m.price_pence ? `<small>+${gbp(m.price_pence)}</small>` : ''}</button>`).join('')}</div></div>`;
  }).join('');
  const unit = item.price_pence + selectedMods().reduce((s, m) => s + m.price_pence, 0);
  $('#modPrice').textContent = gbp(unit * qty);
  $('#modQty').textContent = qty;
  $('#modAdd').disabled = !item.modifier_groups.every((g) => g.modifiers.filter((m) => selected.has(m.id)).length >= g.min_select);
}
$('#modGroups').addEventListener('click', (e) => {
  const b = e.target.closest('[data-m]'); if (!b) return;
  const g = modCtx.item.modifier_groups.find((x) => x.id === Number(b.dataset.g));
  const id = Number(b.dataset.m);
  const inGroup = g.modifiers.filter((m) => modCtx.selected.has(m.id));
  if (modCtx.selected.has(id)) {
    if (!(g.max_select === 1 && g.min_select === 1)) modCtx.selected.delete(id);
  } else if (g.max_select === 1) {
    inGroup.forEach((m) => modCtx.selected.delete(m.id)); modCtx.selected.add(id);
  } else if (inGroup.length < g.max_select) {
    modCtx.selected.add(id);
  }
  renderMods();
});
$('#modDialog').addEventListener('click', (e) => {
  const q = e.target.closest('[data-q]'); if (!q) return;
  modCtx.qty = Math.max(1, Math.min(99, modCtx.qty + Number(q.dataset.q))); renderMods();
});
$('#modCancel').onclick = () => $('#modDialog').close();
$('#modForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const mods = selectedMods();
  const notes = $('#modNote').value.trim();
  if (modCtx.editKey) state.basket = state.basket.filter((l) => l.key !== modCtx.editKey);
  addToBasket(modCtx.item, mods, modCtx.qty, notes);
  $('#modDialog').close();
});

// ---------- Basket ----------
let lineSeq = 0;
function addToBasket(item, mods, qty, notes) {
  const sig = `${item.id}|${mods.map((m) => m.id).sort().join(',')}|${notes}`;
  const same = state.basket.find((l) => l.sig === sig);
  if (same) same.qty = Math.min(99, same.qty + qty);
  else state.basket.push({ key: String(++lineSeq), sig, item, mods, qty, notes, unit: item.price_pence + mods.reduce((s, m) => s + m.price_pence, 0) });
  renderBasket();
}
const basketTotal = () => state.basket.reduce((s, l) => s + l.unit * l.qty, 0);
function renderBasket() {
  $('#lines').innerHTML = state.basket.length ? state.basket.map((l) => `
    <li class="line" data-key="${l.key}">
      <div class="q"><button data-d="1">+</button><span>${l.qty}</span><button data-d="-1">−</button></div>
      <div data-edit>
        <div class="n">${esc(l.item.name)}</div>
        ${l.mods.length ? `<div class="m">${l.mods.map((m) => esc(m.name)).join(', ')}</div>` : ''}
        ${l.notes ? `<div class="note">“${esc(l.notes)}”</div>` : ''}
      </div>
      <div class="lp">${gbp(l.unit * l.qty)}</div>
    </li>`).join('') : '<li class="empty">Tap items to start an order</li>';
  $('#total').textContent = gbp(basketTotal());
  $('#payBtn').disabled = state.basket.length === 0;
  if (!state.deliveriesEnabled && state.orderType === 'delivery') state.orderType = 'takeaway';
  $('#tablePick').hidden = state.orderType !== 'eat_in';
  $('#tablePick').textContent = state.tableRef ? `Table ${state.tableRef}${busyOn(state.tableRef).length ? ' · already has orders' : ''}` : 'Choose table';
  $('#tablePick').classList.toggle('set', !!state.tableRef);
  document.querySelectorAll('.order-type button').forEach((b) => b.classList.toggle('on', b.dataset.type === state.orderType));
  $('#deliveryType').classList.toggle('off', !state.deliveriesEnabled);
  $('#deliveryType').disabled = !state.deliveriesEnabled;
  $('#deliveryType').textContent = state.deliveriesEnabled ? 'Delivery' : 'No delivery';
  $('#deliveryToggle').classList.toggle('off', !state.deliveriesEnabled);
  $('#deliveryToggle').innerHTML = `Delivery: <b>${state.deliveriesEnabled ? 'On' : 'Off'}</b>`;
}
$('#lines').addEventListener('click', (e) => {
  const li = e.target.closest('.line'); if (!li) return;
  const line = state.basket.find((l) => l.key === li.dataset.key);
  const d = e.target.closest('[data-d]');
  if (d) {
    line.qty += Number(d.dataset.d);
    if (line.qty <= 0) state.basket = state.basket.filter((l) => l !== line);
    renderBasket();
  } else if (e.target.closest('[data-edit]') && line.item.modifier_groups.length) {
    openMods(line.item, line);
  }
});
document.querySelector('.order-type').addEventListener('click', (e) => {
  const b = e.target.closest('[data-type]'); if (!b) return;
  state.orderType = b.dataset.type; renderBasket();
});
$('#clearBtn').onclick = () => { if (state.basket.length && confirmClear()) { state.basket = []; renderBasket(); } };
let clearArmed = 0;
function confirmClear() { // tap twice within 2s to clear, avoids a blocking browser dialog
  const now = Date.now();
  if (now - clearArmed < 2000) { clearArmed = 0; $('#clearBtn').textContent = 'Clear'; return true; }
  clearArmed = now; $('#clearBtn').textContent = 'Tap again';
  setTimeout(() => { $('#clearBtn').textContent = 'Clear'; }, 2000);
  return false;
}

// ---------- Payment ----------
let payMethod = null;
// ---------- Who's on the till ----------
let whoThenPay = false;
function renderWho() {
  if (state.takenBy && state.staff.length && !staffById(state.takenBy)) state.takenBy = null; // removed from the team
  const p = staffById(state.takenBy);
  $('#whoName').textContent = p ? p.name : 'choose';
  $('#whoBtn').classList.toggle('unset', !p);
  $('#whoList').innerHTML = state.staff.map((s) =>
    `<button type="button" data-staff="${esc(s.id)}" class="${s.id === state.takenBy ? 'on' : ''}" style="--c:${esc(s.colour || '')}">${esc(s.name)}</button>`).join('');
}
$('#whoBtn').onclick = () => { whoThenPay = false; renderWho(); $('#whoDialog').showModal(); };
$('#whoClose').onclick = () => $('#whoDialog').close();
$('#whoList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-staff]'); if (!b) return;
  state.takenBy = b.dataset.staff;
  try { localStorage.setItem('scran.takenBy', state.takenBy); } catch {}
  renderWho(); $('#whoDialog').close();
  if (whoThenPay) { whoThenPay = false; $('#payBtn').click(); }
});

$('#payBtn').onclick = () => {
  // Every order records who took it: ask first if nobody is set on this till
  if (state.staff.length && !staffById(state.takenBy)) { whoThenPay = true; renderWho(); $('#whoDialog').showModal(); return; }
  payMethod = null;
  $('#custName').value = '';
  $('#custPhone').value = ''; $('#custAddress').value = '';
  $('#deliveryFields').hidden = state.orderType !== 'delivery';
  const onTable = state.orderType === 'eat_in' && state.tableRef ? busyOn(state.tableRef) : [];
  $('#linkRow').hidden = !onTable.length;
  $('#linkCheck').checked = true;
  if (onTable.length) $('#linkText').textContent = `Link with Table ${state.tableRef}'s order${onTable.length > 1 ? 's' : ''} ${onTable.map((o) => '#' + o.number + (o.customer_name ? ` (${o.customer_name})` : '')).join(', ')}`;
  $('#cashGiven').value = '';
  $('#payError').hidden = true;
  const total = basketTotal();
  $('#payTotal').textContent = gbp(total);
  $('#custLabel').textContent = { collection: 'Customer name (needed for collection)', delivery: 'Customer name' }[state.orderType] || 'Customer name (optional)';
  $('#cardHint').textContent = { terminal: 'sent to the card reader', simulate: 'test reader', manual: 'on the card machine', square_app: 'in the Square app' }[state.cardMode];
  const notes = [500, 1000, 2000, 5000].filter((n) => n >= total).slice(0, 3);
  $('#quickCash').innerHTML = [`<button type="button" data-cash="${total}">Exact</button>`, ...notes.map((n) => `<button type="button" data-cash="${n}">${gbp(n)}</button>`)].join('');
  renderPay();
  $('#payDialog').showModal();
};
function cashGivenPence() {
  const v = parseFloat($('#cashGiven').value);
  return Number.isFinite(v) ? Math.round(v * 100) : null;
}
function renderPay() {
  document.querySelectorAll('[data-pay]').forEach((b) => b.classList.toggle('on', b.dataset.pay === payMethod));
  $('#cashPanel').hidden = payMethod !== 'cash';
  const total = basketTotal();
  const given = cashGivenPence();
  $('#changeDue').textContent = gbp(given != null && given >= total ? given - total : 0);
  const needsName = (state.orderType === 'collection' || state.orderType === 'delivery') && !$('#custName').value.trim();
  const needsAddress = state.orderType === 'delivery' && (!$('#custPhone').value.trim() || !$('#custAddress').value.trim());
  $('#payConfirm').disabled = !payMethod || needsName || needsAddress || (payMethod === 'cash' && (given == null || given < total));
  $('#payConfirm').textContent = needsName ? 'Name needed' : needsAddress ? 'Phone and address needed' : (payMethod === 'card' && state.cardMode !== 'manual' ? (state.cardMode === 'terminal' ? 'Send to card reader' : 'Take card payment') : 'Confirm order');
}
['#custName', '#custPhone', '#custAddress'].forEach((id) => $(id).addEventListener('input', renderPay));
document.querySelector('.pay-methods').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pay]'); if (!b) return;
  payMethod = b.dataset.pay; renderPay();
});
$('#quickCash').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cash]'); if (!b) return;
  $('#cashGiven').value = (Number(b.dataset.cash) / 100).toFixed(2); renderPay();
});
$('#cashGiven').addEventListener('input', renderPay);
$('#payCancel').onclick = () => $('#payDialog').close();
$('#payConfirm').onclick = async () => {
  $('#payConfirm').disabled = true;
  try {
    const order = await api('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        order_type: state.orderType,
        customer_name: $('#custName').value,
        taken_by: staffById(state.takenBy) ? state.takenBy : undefined,
        table_ref: state.orderType === 'eat_in' ? state.tableRef : undefined,
        link_to_order_id: !$('#linkRow').hidden && $('#linkCheck').checked ? busyOn(state.tableRef)[0]?.id : undefined,
        customer_phone: state.orderType === 'delivery' ? $('#custPhone').value : undefined,
        delivery_address: state.orderType === 'delivery' ? $('#custAddress').value : undefined,
        payment_method: payMethod,
        cash_tendered_pence: payMethod === 'cash' ? cashGivenPence() : undefined,
        lines: state.basket.map((l) => ({ item_id: l.item.id, quantity: l.qty, modifier_ids: l.mods.map((m) => m.id), notes: l.notes })),
      }),
    });
    $('#payDialog').close();
    state.basket = []; state.tableRef = null; renderBasket();
    if (order.status === 'pending_payment') startCard(order);
    else showDone(order);
  } catch (err) {
    $('#payError').textContent = err.message; $('#payError').hidden = false; $('#payConfirm').disabled = false;
  }
};
function showDone(order) {
  $('#doneNumber').textContent = order.number;
  const change = order.cash_tendered_pence != null ? ` · Change ${gbp(order.cash_tendered_pence - order.total_pence)}` : '';
  const by = staffById(order.taken_by);
  $('#doneDetail').textContent = `${by ? 'Taken by ' + by.name + ' · ' : ''}${order.customer_name ? order.customer_name + ' · ' : ''}${TYPE_LABEL[order.order_type]}${order.table_ref ? ' · Table ' + order.table_ref : ''} · ${gbp(order.total_pence)} ${order.payment_method}${change}`;
  $('#doneDialog').showModal();
}
$('#doneBtn').onclick = () => $('#doneDialog').close();

// ---------- Card reader ----------
// The order is saved as pending_payment, the total is sent to the Square Terminal, and we poll
// until the customer has paid. Only then does the order go to the kitchen.
const card = { order: null, timer: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cardView(status, { spinning = true, bad = false, actions = [] } = {}) {
  $('#cardStatus').textContent = status;
  $('#cardStatus').classList.toggle('bad', bad);
  $('#cardSpinner').hidden = !spinning;
  $('#cardActions').innerHTML = actions.map(([id, label, cls]) => `<button type="button" class="${cls || 'ghost'}" data-card="${id}">${label}</button>`).join('');
}
// Square Point of Sale app on the same iPad/iPhone takes the card, then returns to /square-callback.html
function handOffToSquare(order) {
  sessionStorage.setItem('scran.pendingOrder', String(order.id));
  const data = {
    amount_money: { amount: String(order.total_pence), currency_code: 'GBP' },
    callback_url: `${location.origin}/square-callback.html`,
    client_id: state.squareAppId,
    version: '1.3',
    notes: `Scran order ${order.number}`,
    state: String(order.id),
    options: { supported_tender_types: ['CARD_FROM_READER', 'KEYED_IN_CARD'] },
  };
  location.href = 'square-commerce-v1://payment/create?data=' + encodeURIComponent(JSON.stringify(data));
}
async function startCard(order) {
  card.order = order;
  if (state.cardMode === 'square_app') {
    $('#cardAmount').textContent = gbp(order.total_pence);
    $('#cardCash').hidden = true;
    cardView('Opening Square…');
    if (!$('#cardDialog').open) $('#cardDialog').showModal();
    handOffToSquare(order);
    return;
  }
  $('#cardAmount').textContent = gbp(order.total_pence);
  $('#cardCash').hidden = true;
  cardView('Sending to the card reader…');
  if (!$('#cardDialog').open) $('#cardDialog').showModal();
  try {
    await api(`/api/orders/${order.id}/card`, { method: 'POST' });
    pollCard();
  } catch (err) {
    cardFailed(err.message);
  }
}
async function pollCard() {
  cardView('Customer to tap, insert or swipe their card', { actions: [['cancel', 'Cancel card payment']] });
  for (;;) {
    await sleep(1500);
    if (!card.order) return;
    let r;
    try { r = await api(`/api/orders/${card.order.id}/card`); }
    catch (err) { cardFailed(err.message); return; }
    if (r.checkout.status === 'completed') { $('#cardDialog').close(); card.order = null; showDone(r.order); return; }
    if (r.checkout.status === 'cancelled') {
      const why = { BUYER_CANCELED: 'Customer cancelled on the reader', SELLER_CANCELED: 'Card payment cancelled', TIMED_OUT: 'Reader timed out' }[r.checkout.reason] || 'Card was not taken';
      cardFailed(why); return;
    }
  }
}
function cardFailed(message) {
  cardView(message, { spinning: false, bad: true, actions: [['retry', 'Try card again', 'primary'], ['cash', 'Take cash instead'], ['void', 'Cancel order']] });
}
$('#cardActions').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-card]'); if (!b || !card.order) return;
  const o = card.order;
  b.disabled = true;
  try {
    if (b.dataset.card === 'cancel') {
      await api(`/api/orders/${o.id}/card/cancel`, { method: 'POST' }); // the poll loop reports the outcome
    } else if (b.dataset.card === 'retry') {
      startCard(o);
    } else if (b.dataset.card === 'cash') {
      const notes = [500, 1000, 2000, 5000].filter((n) => n >= o.total_pence).slice(0, 3);
      $('#cardQuickCash').innerHTML = [`<button type="button" data-cash="${o.total_pence}">Exact</button>`, ...notes.map((n) => `<button type="button" data-cash="${n}">${gbp(n)}</button>`)].join('');
      $('#cardCashGiven').value = '';
      $('#cardCash').hidden = false;
      cardView('Take cash', { spinning: false, actions: [['void', 'Cancel order'], ['cashdone', 'Confirm cash', 'primary']] });
      renderCardCash();
    } else if (b.dataset.card === 'cashdone') {
      const given = cardCashPence();
      const order = await api(`/api/orders/${o.id}/cash`, { method: 'POST', body: JSON.stringify({ cash_tendered_pence: given }) });
      card.order = null; $('#cardDialog').close(); showDone(order);
    } else if (b.dataset.card === 'void') {
      await api(`/api/orders/${o.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) });
      card.order = null; $('#cardDialog').close();
    }
  } catch (err) {
    cardFailed(err.message);
  }
});
function cardCashPence() { const v = parseFloat($('#cardCashGiven').value); return Number.isFinite(v) ? Math.round(v * 100) : null; }
function renderCardCash() {
  const given = cardCashPence(); const total = card.order?.total_pence ?? 0;
  $('#cardChange').textContent = gbp(given != null && given >= total ? given - total : 0);
  const ok = $('#cardActions [data-card="cashdone"]'); if (ok) ok.disabled = given == null || given < total;
}
$('#cardQuickCash').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cash]'); if (!b) return;
  $('#cardCashGiven').value = (Number(b.dataset.cash) / 100).toFixed(2); renderCardCash();
});
$('#cardCashGiven').addEventListener('input', renderCardCash);
$('#cardDialog').addEventListener('cancel', (e) => e.preventDefault()); // Esc mustn't hide a payment in progress

// ---------- Today's orders ----------
const OPEN = ['new', 'preparing', 'ready'];
const NEXT = { new: 'preparing', preparing: 'ready', ready: 'collected' };
const NEXT_LABEL = { new: 'Start', preparing: 'Mark ready', ready: 'Collected' };
function renderOrders() {
  $('#openCount').textContent = state.orders.filter((o) => OPEN.includes(o.status)).length;
  const list = state.orderFilter === 'open' ? state.orders.filter((o) => OPEN.includes(o.status)) : state.orders;
  const from = state.orders.find((o) => o.id === state.linkFrom);
  const banner = from ? `<li class="link-banner"><span>Tap "Link here" on the order to join #${from.number} with</span><button data-linkcancel>Cancel</button></li>` : '';
  $('#orderList').innerHTML = banner + (list.length ? list.map((o) => `
    <li class="order-card ${state.linkFrom && state.linkFrom !== o.id ? 'link-target' : ''}">
      <div class="num">${o.number}</div>
      <div>
        <span class="status ${o.status}">${o.status}</span>
        ${staffById(o.taken_by) ? `<span class="staff-chip" style="--c:${esc(staffById(o.taken_by).colour || '')}">${esc(staffById(o.taken_by).name)}</span>` : ''}
        ${o.table_ref ? `<span class="grp">Table ${esc(o.table_ref)}</span>` : ''}
        ${o.group_id != null ? `<span class="grp">Linked: ${state.orders.filter((x) => x.group_id === o.group_id && x.id !== o.id).map((x) => '#' + x.number).join(' ')}</span>` : ''}
        <span class="meta">${new Date(o.created_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })} · ${TYPE_LABEL[o.order_type]}${o.customer_name ? ' · ' + esc(o.customer_name) : ''} · ${gbp(o.total_pence)} ${o.payment_method}</span>
        ${o.order_type === 'delivery' ? `<div class="addr">${esc(o.delivery_address)} · ${esc(o.customer_phone)}</div>` : ''}
        <ul>${o.lines.map((l) => `<li>${l.quantity}× ${esc(l.name)}${l.modifiers.length ? ` <span class="meta">(${l.modifiers.map((m) => esc(m.name)).join(', ')})</span>` : ''}${l.notes ? ` <span class="meta">“${esc(l.notes)}”</span>` : ''}</li>`).join('')}</ul>
      </div>
      <div class="acts">
        ${NEXT[o.status] ? `<button data-o="${o.id}" data-s="${NEXT[o.status]}">${NEXT_LABEL[o.status]}</button>` : ''}
        ${OPEN.includes(o.status) ? `<button data-o="${o.id}" data-s="cancelled">Cancel</button>` : ''}
        ${state.linkFrom && state.linkFrom !== o.id && OPEN.includes(o.status) ? `<button data-linkto="${o.id}">Link here</button>` : ''}
        ${!state.linkFrom && OPEN.includes(o.status) ? `<button data-linkfrom="${o.id}">Link…</button>` : ''}
        ${!state.linkFrom && o.group_id != null ? `<button data-unlink="${o.id}">Unlink</button>` : ''}
      </div>
    </li>`).join('') : '<li class="meta">No orders here yet.</li>');
}
$('#ordersBtn').onclick = () => { renderOrders(); $('#ordersDialog').showModal(); };
$('#ordersClose').onclick = () => { state.linkFrom = null; $('#ordersDialog').close(); };
$('#orderFilter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-f]'); if (!b) return;
  state.orderFilter = b.dataset.f;
  document.querySelectorAll('#orderFilter button').forEach((x) => x.classList.toggle('on', x === b));
  renderOrders();
});
$('#orderList').addEventListener('click', async (e) => {
  const l = e.target.closest('[data-linkfrom],[data-linkto],[data-unlink],[data-linkcancel]');
  if (l) {
    try {
      if (l.dataset.linkfrom) state.linkFrom = Number(l.dataset.linkfrom);
      else if (l.dataset.linkcancel != null) state.linkFrom = null;
      else if (l.dataset.linkto) {
        await api(`/api/orders/${state.linkFrom}/link`, { method: 'POST', body: JSON.stringify({ to_order_id: Number(l.dataset.linkto) }) });
        state.linkFrom = null;
      } else if (l.dataset.unlink) await api(`/api/orders/${l.dataset.unlink}/link`, { method: 'DELETE' });
    } catch (err) { l.textContent = err.message; }
    renderOrders();
    return;
  }
  const b = e.target.closest('[data-o]'); if (!b) return;
  b.disabled = true;
  try { await api(`/api/orders/${b.dataset.o}`, { method: 'PATCH', body: JSON.stringify({ status: b.dataset.s }) }); }
  catch (err) { b.disabled = false; b.textContent = err.message; }
});

// ---------- Floor plan ----------
const SVGNS = 'http://www.w3.org/2000/svg';
const floor = { edit: null, sel: -1, drag: null };
// Open orders sitting at a table, newest first
function busyOn(label) {
  return state.orders.filter((o) => o.table_ref === label && ['new', 'preparing', 'ready'].includes(o.status));
}
function renderFloor() {
  const tables = floor.edit || state.tables;
  const svg = $('#floorSvg');
  svg.classList.toggle('editing', !!floor.edit);
  svg.innerHTML = tables.map((t, i) => {
    const busy = !floor.edit && busyOn(t.label);
    const sel = floor.edit ? i === floor.sel : t.label === state.tableRef;
    const cx = t.x + t.w / 2, cy = t.y + t.h / 2;
    const shape = t.shape === 'round'
      ? `<ellipse class="shape" cx="${cx}" cy="${cy}" rx="${t.w / 2}" ry="${t.h / 2}"/>`
      : `<rect class="shape" x="${t.x}" y="${t.y}" width="${t.w}" height="${t.h}" rx="12"/>`;
    const sub = busy && busy.length ? busy.map((o) => '#' + o.number).join(' ') : `${t.seats} seats`;
    return `<g class="tbl ${busy && busy.length ? 'busy' : ''} ${sel ? 'sel' : ''}" data-i="${i}">${shape}
      <text class="lbl" x="${cx}" y="${cy - (t.h > 70 ? 10 : 0)}">${esc(t.label)}</text>
      ${t.h > 70 ? `<text class="sub" x="${cx}" y="${cy + 26}">${esc(sub)}</text>` : ''}</g>`;
  }).join('');
  $('#floorTitle').textContent = floor.edit ? 'Edit floor plan' : 'Choose a table';
  $('#floorEditBar').hidden = !floor.edit;
  $('#floorEdit').hidden = !!floor.edit;
  $('#floorNone').hidden = !!floor.edit;
  $('#feCancel').hidden = $('#feSave').hidden = !floor.edit;
  if (floor.edit) {
    const t = floor.edit[floor.sel];
    for (const id of ['#feLabel', '#feSeats', '#feShape', '#feDelete', '#feWider', '#feNarrower']) $(id).disabled = !t;
    $('#feLabel').value = t?.label ?? ''; $('#feSeats').value = t?.seats ?? '';
    $('#feShape').textContent = t?.shape === 'round' ? 'Make square' : 'Make round';
  }
}
function svgPoint(evt) {
  const svg = $('#floorSvg'); const pt = svg.createSVGPoint();
  pt.x = evt.clientX; pt.y = evt.clientY;
  return pt.matrixTransform(svg.getScreenCTM().inverse());
}
$('#tablePick').onclick = () => { floor.edit = null; $('#floorError').hidden = true; renderFloor(); $('#floorDialog').showModal(); };
$('#floorClose').onclick = () => { floor.edit = null; $('#floorDialog').close(); };
$('#floorNone').onclick = () => { state.tableRef = null; $('#floorDialog').close(); renderBasket(); };
$('#floorSvg').addEventListener('pointerdown', (e) => {
  const g = e.target.closest('.tbl'); if (!g) { if (floor.edit) { floor.sel = -1; renderFloor(); } return; }
  const i = Number(g.dataset.i);
  if (!floor.edit) { state.tableRef = state.tables[i].label; $('#floorDialog').close(); renderBasket(); return; }
  floor.sel = i;
  const p = svgPoint(e); const t = floor.edit[i];
  floor.drag = { dx: p.x - t.x, dy: p.y - t.y };
  $('#floorSvg').setPointerCapture(e.pointerId);
  renderFloor();
});
$('#floorSvg').addEventListener('pointermove', (e) => {
  if (!floor.edit || !floor.drag) return;
  const p = svgPoint(e); const t = floor.edit[floor.sel];
  t.x = Math.max(0, Math.min(1000 - t.w, Math.round((p.x - floor.drag.dx) / 10) * 10));
  t.y = Math.max(0, Math.min(600 - t.h, Math.round((p.y - floor.drag.dy) / 10) * 10));
  renderFloor();
});
$('#floorSvg').addEventListener('pointerup', () => { floor.drag = null; });
$('#floorEdit').onclick = () => { floor.edit = state.tables.map((t) => ({ ...t })); floor.sel = -1; renderFloor(); };
$('#feCancel').onclick = () => { floor.edit = null; $('#floorError').hidden = true; renderFloor(); };
const selT = () => floor.edit?.[floor.sel];
$('#feLabel').addEventListener('input', () => { if (selT()) { selT().label = $('#feLabel').value; renderFloorKeepFocus('#feLabel'); } });
$('#feSeats').addEventListener('input', () => { if (selT()) { selT().seats = Number($('#feSeats').value) || 1; renderFloorKeepFocus('#feSeats'); } });
function renderFloorKeepFocus(id) { const el = $(id); const pos = el.selectionStart; renderFloor(); el.focus(); try { el.setSelectionRange(pos, pos); } catch {} }
$('#feShape').onclick = () => { const t = selT(); if (!t) return; t.shape = t.shape === 'round' ? 'rect' : 'round'; if (t.shape === 'round') t.h = t.w = Math.min(t.w, 160); renderFloor(); };
$('#feWider').onclick = () => { const t = selT(); if (!t) return; t.w = Math.min(600, t.w + 20); if (t.shape === 'round') t.h = t.w; renderFloor(); };
$('#feNarrower').onclick = () => { const t = selT(); if (!t) return; t.w = Math.max(40, t.w - 20); if (t.shape === 'round') t.h = t.w; renderFloor(); };
$('#feDelete').onclick = () => { if (floor.sel < 0) return; floor.edit.splice(floor.sel, 1); floor.sel = -1; renderFloor(); };
$('#feAdd').onclick = () => {
  const nums = floor.edit.map((t) => Number(t.label)).filter(Number.isFinite);
  floor.edit.push({ label: String((nums.length ? Math.max(...nums) : 0) + 1), x: 440, y: 250, w: 120, h: 90, shape: 'rect', seats: 4 });
  floor.sel = floor.edit.length - 1; renderFloor();
};
$('#feSave').onclick = async () => {
  try {
    state.tables = await api('/api/tables', { method: 'PUT', body: JSON.stringify(floor.edit) });
    floor.edit = null; $('#floorError').hidden = true; renderFloor();
  } catch (err) { $('#floorError').textContent = err.message; $('#floorError').hidden = false; }
};

// ---------- Clock ----------
const tick = () => { $('#clock').textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }); };
tick(); setInterval(tick, 10_000);

renderBasket();
api('/api/kds/staff').then((st) => { state.staff = st; renderWho(); renderOrders(); }).catch(() => {});
api('/api/tables').then((t) => { state.tables = t; }).catch(() => {});
api('/api/config').then((c) => {
  state.cardMode = c.card_mode; state.squareAppId = c.square_application_id; state.deliveriesEnabled = c.deliveries_enabled !== false; renderBasket();
}).catch(() => {});

// Back from the Square app: show the order number, or the retry/cash/cancel options
(async () => {
  const q = new URLSearchParams(location.search);
  const id = q.get('paid') || q.get('unpaid');
  if (!id) return;
  history.replaceState(null, '', '/');
  try {
    const order = await api(`/api/orders/${encodeURIComponent(id)}`);
    if (q.get('paid') && order.status !== 'pending_payment') { showDone(order); return; }
    if (order.status !== 'pending_payment') return;
    card.order = order;
    $('#cardAmount').textContent = gbp(order.total_pence);
    $('#cardCash').hidden = true;
    $('#cardDialog').showModal();
    const reason = q.get('reason');
    cardFailed(reason === 'payment_canceled' ? 'Card payment cancelled in Square' : `Card not taken${reason ? ` (${reason})` : ''}`);
  } catch (err) { console.error(err); }
})();
loadMenu().catch((e) => { $('#items').innerHTML = `<p class="error">Couldn't load the menu: ${esc(e.message)}</p>`; });
connect();
