// Scran kitchen display. Vanilla JS, no build step, so it runs on any tablet or TV browser.
// Reads the same live order feed as the till: GET /api/kds/orders on connect, then /ws events.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TYPE_LABEL = { eat_in: 'Eat in', takeaway: 'Takeaway', collection: 'Collection', delivery: 'Delivery' };
const OPEN = ['new', 'preparing', 'ready'];

const store = { get() { try { return JSON.parse(localStorage.getItem('scran.kds') || '{}'); } catch { return {}; } },
  set(v) { try { localStorage.setItem('scran.kds', JSON.stringify(v)); } catch { /* private mode */ } } };
const saved = store.get();
const urlScreen = new URLSearchParams(location.search).get('screen');
const state = {
  orders: new Map(),          // id -> order (lines carry .done)
  config: { screens: [], default: null, assign: {} }, // which categories each KDS screen shows (server)
  categories: [],             // menu category names, in menu order
  catOfItem: new Map(),       // item id -> category name, for orders pushed straight from the till
  screen: urlScreen || saved.screen || 'all',
  lockScreen: !!urlScreen,
  warnMins: saved.warnMins ?? 6,
  lateMins: saved.lateMins ?? 12,
  soundOn: saved.soundOn ?? true,
  speakOn: saved.speakOn ?? true,
  railOn: saved.railOn ?? true,
  recall: [],                 // [{ id, lineIds }] most recent last
  fresh: new Set(),           // ids to flash
  confirmChip: null,
};
const save = () => store.set(({
  screen: state.lockScreen ? saved.screen : state.screen,
  warnMins: state.warnMins, lateMins: state.lateMins, soundOn: state.soundOn, speakOn: state.speakOn, railOn: state.railOn,
}));

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}
function toast(msg) {
  const t = Object.assign(document.createElement('div'), { className: 'toast', textContent: msg });
  document.body.append(t); setTimeout(() => t.remove(), 3500);
}

async function loadOrders() {
  const list = await api('/api/kds/orders');
  state.orders = new Map(list.map((o) => [o.id, o]));
  render();
}
async function loadMenu() {
  const menu = await api('/api/menu');
  state.categories = menu.categories.map((c) => c.name);
  state.catOfItem = new Map(menu.categories.flatMap((c) => c.items.map((i) => [i.id, c.name])));
  render();
}
async function loadScreens() {
  setConfig(await api('/api/kds/screens'));
}
function setConfig(config) {
  state.config = config;
  if (state.screen !== 'all' && !config.screens.some((s) => s.id === state.screen)) state.screen = 'all';
  render();
}
async function loadStats() {
  try {
    const s = await api('/api/kds/stats');
    $('#stat').textContent = s.avg_minutes == null ? '' : `Avg ${fmtMins(s.avg_minutes)} · ${s.completed} done today`;
  } catch { /* stats are a nice-to-have */ }
}
const fmtMins = (m) => (m < 1 ? `${Math.round(m * 60)}s` : `${Math.round(m)}m`);

// ---------- Live updates ----------
let lastMsg = 0;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => { $('#conn').classList.add('on'); loadOrders().catch(() => {}); loadScreens().catch(() => {}); loadStats(); loadSettings(); };
  ws.onclose = () => { $('#conn').classList.remove('on'); setTimeout(connect, 2000); };
  ws.onmessage = (e) => {
    lastMsg = Date.now();
    const { type, data } = JSON.parse(e.data);
    if (type === 'settings.updated') { renderDelivery(data); return; }
    if (type === 'menu.updated') { loadMenu().catch(() => {}); return; }
    if (type === 'kds.screens') { setConfig(data); return; }
    if (type === 'order.created' || type === 'order.updated' || type === 'kds.lines') upsert(data, type);
  };
}

function upsert(order, type) {
  const prev = state.orders.get(order.id);
  if (!OPEN.includes(order.status)) {
    if (prev && order.status === 'cancelled') toast(`Order ${order.number} was cancelled`);
    state.orders.delete(order.id);
    render(); return;
  }
  // Till events don't carry the kitchen's ticks, so keep the ones we already know
  if (type !== 'kds.lines' && prev) {
    const done = new Map(prev.lines.map((l) => [l.id, l.done]));
    order = { ...order, lines: order.lines.map((l) => ({ ...l, done: l.done ?? done.get(l.id) ?? false })) };
  }
  if (!prev && order.status === 'new') {
    state.fresh.add(order.id); setTimeout(() => state.fresh.delete(order.id), 4000);
    if (visibleLines(order).length) { chime(); announce(order); }
  }
  state.orders.set(order.id, order);
  if (order.status === 'ready' && prev?.status !== 'ready') loadStats();
  render();
}

// ---------- Which items does this screen see? ----------
// Each item goes to the screen its menu category is assigned to; anything unassigned goes to the default screen.
const screenOf = (line) => {
  const cat = line.category ?? state.catOfItem.get(line.item_id);
  return state.config.assign[cat] || state.config.default;
};
const screenName = (id) => state.config.screens.find((s) => s.id === id)?.name || id;
const onScreen = (line, sc = state.screen) => sc === 'all' || !state.config.default || screenOf(line) === sc;
const visibleLines = (o, sc) => o.lines.filter((l) => onScreen(l, sc));
const since = (o) => Date.parse(o.paid_at || o.created_at);

function ticketsFor(st = state.screen) {
  return [...state.orders.values()]
    .filter((o) => o.status === 'new' || o.status === 'preparing')
    .filter((o) => { const v = visibleLines(o, st); return v.length && (st === 'all' || v.some((l) => !l.done)); })
    .sort((a, b) => since(a) - since(b));
}

// ---------- Render ----------
function renderScreens() {
  const tabs = [...state.config.screens, { id: 'all', name: 'All' }];
  $('#stations').innerHTML = tabs.map((s) =>
    `<button data-st="${esc(s.id)}" class="${s.id === state.screen ? 'on' : ''}">${esc(s.name)}<span class="n">${ticketsFor(s.id).length}</span></button>`).join('');
}

function elapsed(o) {
  const s = Math.max(0, Math.floor((Date.now() - since(o)) / 1000));
  const m = Math.floor(s / 60);
  return { mins: s / 60, text: m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}` };
}
const lateness = (mins) => (mins >= state.lateMins ? 'late' : mins >= state.warnMins ? 'warn' : '');

function ticketHtml(o) {
  const lines = visibleLines(o);
  const others = o.lines.filter((l) => !onScreen(l));
  const otherCounts = {};
  for (const l of others) { const n = screenName(screenOf(l)); otherCounts[n] = (otherCounts[n] || 0) + l.quantity; }
  const e = elapsed(o);
  const info = [
    o.table_ref && `Table ${esc(o.table_ref)}`,
    o.delivery_address && `📍 ${esc(o.delivery_address)}`,
    o.customer_phone && `☎ ${esc(o.customer_phone)}`,
    o.due_at && `Due ${esc(new Date(o.due_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }))}`,
  ].filter(Boolean);
  const allMine = state.screen === 'all';
  return `<article class="ticket ${lateness(e.mins)} ${state.fresh.has(o.id) ? 'fresh' : ''}" data-o="${o.id}">
    <div class="t-head">
      <span class="t-num">${o.number}</span>
      <span class="t-who">${esc(o.customer_name || '')}</span>
      <span class="t-time">⏱ ${e.text}</span>
      <div class="t-meta"><span class="type ${esc(o.order_type)}">${esc(TYPE_LABEL[o.order_type] || o.order_type)}</span>
        ${o.payment_method === 'unpaid' ? '<span class="unpaid">NOT PAID</span>' : ''}
        <span class="status">${o.status === 'new' ? 'New' : 'Preparing'}</span></div>
    </div>
    ${info.length ? `<div class="t-info">${info.map((i) => `<div>${i}</div>`).join('')}</div>` : ''}
    ${o.notes ? `<div class="t-note">${esc(o.notes)}</div>` : ''}
    <ul class="t-lines">${lines.map((l) => `<li class="t-line ${l.done ? 'done' : ''}" data-l="${l.id}">
      <span class="q">${l.quantity}×</span>
      <div><span class="n">${esc(l.name)}</span>
        ${l.modifiers?.length ? `<div class="m">${l.modifiers.map((m) => `<div>${esc(m.name)}</div>`).join('')}</div>` : ''}
        ${l.notes ? `<div class="note">⚠ ${esc(l.notes)}</div>` : ''}</div>
    </li>`).join('')}</ul>
    ${others.length ? `<div class="t-others">Also on this order: ${Object.entries(otherCounts).map(([s, n]) => `${n} for ${esc(s)}`).join(', ')}</div>` : ''}
    <div class="t-foot"><button class="bump" data-bump="${o.id}">${allMine ? 'Bump · order ready' : 'Done'}</button></div>
  </article>`;
}

function render() {
  const list = ticketsFor();
  $('#board').innerHTML = list.length ? list.map(ticketHtml).join('')
    : `<div class="empty">No orders waiting${state.screen === 'all' ? '' : ' for ' + esc(screenName(state.screen))}. Nice one.</div>`;
  renderScreens();
  renderRail();
  $('#recallBtn').disabled = !state.recall.length;
}

function renderRail() {
  $('#readyRail').hidden = !state.railOn;
  if (!state.railOn) return;
  const ready = [...state.orders.values()].filter((o) => o.status === 'ready').sort((a, b) => since(a) - since(b));
  $('#rail').innerHTML = ready.length ? ready.map((o) => `<button class="chip ${state.confirmChip === o.id ? 'confirm' : ''}" data-collect="${o.id}">
      <b>${o.number}</b><small>${state.confirmChip === o.id ? 'Tap again: collected' : esc(o.customer_name || TYPE_LABEL[o.order_type] || '')}</small></button>`).join('')
    : '<span class="none">Nothing waiting at the pass. Tap a ready order once it has gone out.</span>';
}

function tick() {
  $('#clock').textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  for (const el of document.querySelectorAll('.t-time')) {
    const o = state.orders.get(Number(el.closest('.ticket').dataset.o));
    if (!o) continue;
    const e = elapsed(o);
    el.textContent = `⏱ ${e.text}`;
    const t = el.closest('.ticket');
    t.classList.toggle('warn', lateness(e.mins) === 'warn');
    t.classList.toggle('late', lateness(e.mins) === 'late');
  }
}

// ---------- Actions ----------
async function setDone(order, lineIds, done) {
  const updated = await api(`/api/kds/orders/${order.id}/lines`, { method: 'POST', body: JSON.stringify({ line_ids: lineIds, done }) });
  upsert(updated, 'kds.lines');
  return updated;
}

$('#board').addEventListener('click', async (e) => {
  const t = e.target.closest('.ticket'); if (!t) return;
  const o = state.orders.get(Number(t.dataset.o)); if (!o) return;
  try {
    const lineEl = e.target.closest('.t-line');
    if (lineEl) {
      const l = o.lines.find((x) => x.id === Number(lineEl.dataset.l));
      await setDone(o, [l.id], !l.done);
      return;
    }
    if (e.target.closest('.bump')) {
      const ids = visibleLines(o).filter((l) => !l.done).map((l) => l.id);
      const all = state.screen === 'all' ? o.lines.filter((l) => !l.done).map((l) => l.id) : ids;
      if (!all.length) return;
      await setDone(o, all, true);
      state.recall.push({ id: o.id, lineIds: all }); state.recall = state.recall.slice(-10);
      $('#recallBtn').disabled = false;
    }
  } catch (err) { toast(err.message); loadOrders().catch(() => {}); }
});

$('#recallBtn').onclick = async () => {
  const r = state.recall.pop(); if (!r) return;
  const o = state.orders.get(r.id);
  if (!o) { toast('That order has already gone out'); render(); return; }
  try { await setDone(o, r.lineIds, false); } catch (err) { toast(err.message); }
  render();
};

$('#rail').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-collect]'); if (!b) return;
  const id = Number(b.dataset.collect);
  if (state.confirmChip !== id) { // tap twice, avoids a blocking browser dialog
    state.confirmChip = id; renderRail();
    setTimeout(() => { if (state.confirmChip === id) { state.confirmChip = null; renderRail(); } }, 3000);
    return;
  }
  state.confirmChip = null;
  try { upsert(await api(`/api/orders/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'collected' }) }), 'order.updated'); }
  catch (err) { toast(err.message); }
});

$('#stations').addEventListener('click', (e) => {
  const b = e.target.closest('[data-st]'); if (!b) return;
  state.screen = b.dataset.st; state.lockScreen = false;
  try { history.replaceState(null, '', state.screen === 'all' ? location.pathname : `?screen=${encodeURIComponent(state.screen)}`); } catch { /* sandboxed preview */ }
  save(); render();
});

// ---------- Deliveries on/off (shared with the till) ----------
let shop = null; let pillConfirm = false;
async function loadSettings() { try { renderDelivery(await api('/api/settings')); } catch { /* older server */ } }
function renderDelivery(settings) {
  shop = settings; const b = $('#deliveryPill');
  if (!shop || !('deliveries_enabled' in shop)) { b.hidden = true; return; }
  b.hidden = false;
  b.classList.toggle('off', !shop.deliveries_enabled); b.classList.toggle('confirm', pillConfirm);
  b.textContent = pillConfirm ? `Tap again: turn ${shop.deliveries_enabled ? 'off' : 'on'}` : `Deliveries ${shop.deliveries_enabled ? 'on' : 'off'}`;
}
$('#deliveryPill').onclick = async () => {
  if (!pillConfirm) { pillConfirm = true; renderDelivery(shop); setTimeout(() => { pillConfirm = false; renderDelivery(shop); }, 3000); return; }
  pillConfirm = false;
  try { renderDelivery(await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ deliveries_enabled: !shop.deliveries_enabled }) })); }
  catch (err) { toast(err.message); }
};

// ---------- Settings ----------
$('#settingsBtn').onclick = () => {
  $('#warnMins').value = state.warnMins; $('#lateMins').value = state.lateMins;
  $('#soundOn').checked = state.soundOn; $('#speakOn').checked = state.speakOn; $('#railOn').checked = state.railOn;
  draft = { ...state.config.assign };
  renderAssign();
  $('#settings').showModal();
};
// Which categories go to which screen. Shared by every KDS unit, saved on the server.
let draft = {};
function renderAssign() {
  const { screens, default: def } = state.config;
  const cats = [...new Set([...state.categories, ...Object.keys(draft)])];
  $('#assign').innerHTML = cats.map((c) => `<div class="arow"><span>${esc(c)}</span><div class="seg">${screens.map((s) =>
    `<button data-cat="${esc(c)}" data-sc="${esc(s.id)}" class="${(draft[c] || def) === s.id ? 'on' : ''}">${esc(s.name)}</button>`).join('')}</div></div>`).join('')
    || '<p class="muted">The menu has not loaded yet.</p>';
}
$('#assign').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]'); if (!b) return;
  draft[b.dataset.cat] = b.dataset.sc; renderAssign();
});
$('#settingsClose').onclick = async () => {
  state.warnMins = Math.max(1, Number($('#warnMins').value) || 6);
  state.lateMins = Math.max(state.warnMins + 1, Number($('#lateMins').value) || 12);
  state.soundOn = $('#soundOn').checked; state.speakOn = $('#speakOn').checked; state.railOn = $('#railOn').checked;
  save(); $('#settings').close(); render();
  const def = state.config.default;
  const same = (a, b) => state.categories.every((c) => (a[c] || def) === (b[c] || def));
  if (!same(draft, state.config.assign)) {
    try { setConfig(await api('/api/kds/screens', { method: 'PUT', body: JSON.stringify({ ...state.config, assign: draft }) })); }
    catch (err) { toast(err.message); }
  }
};

// ---------- Chime and screen wake ----------
let audio;
function chime() {
  if (!state.soundOn || !audio) return;
  const t = audio.currentTime;
  [[880, 0], [1320, 0.18]].forEach(([f, d]) => {
    const osc = audio.createOscillator(); const g = audio.createGain();
    osc.frequency.value = f; osc.type = 'sine';
    g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.4, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.35);
    osc.connect(g).connect(audio.destination); osc.start(t + d); osc.stop(t + d + 0.4);
  });
}
// Read new orders aloud, e.g. "New eat in order for Alex. 1 Bacon and Sausage Sandwich, White, Butter. 1 Americano."
// Each screen only reads out its own items. Uses the device's built-in voice (British English if it has one).
const SPOKEN_TYPE = { eat_in: 'eat in', takeaway: 'takeaway', collection: 'collection', delivery: 'delivery' };
const sayable = (t) => String(t).replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
function orderSpeech(order, lines) {
  // Each item is its own sentence so the voice pauses between them: "1 Bacon Sandwich, White, Butter."
  const items = lines.map((l) => [`${l.quantity} ${sayable(l.name)}`, ...(l.modifiers || []).map((m) => sayable(m.name)),
    ...(l.notes ? [sayable(l.notes)] : [])].join(', ') + '.');
  const who = order.customer_name ? `for ${sayable(order.customer_name)}` : `number ${order.number}`;
  return `New ${SPOKEN_TYPE[order.order_type] || sayable(order.order_type)} order ${who}. ${items.join(' ')}`;
}
let voice;
function pickVoice() {
  const vs = window.speechSynthesis?.getVoices() || [];
  voice = vs.find((v) => v.lang === 'en-GB' && v.localService) || vs.find((v) => v.lang === 'en-GB') || vs.find((v) => v.lang?.startsWith('en'));
}
window.speechSynthesis?.addEventListener?.('voiceschanged', pickVoice);
function announce(order) {
  if (!state.speakOn || !window.speechSynthesis || !$('#start').hidden) return;
  const u = new SpeechSynthesisUtterance(orderSpeech(order, visibleLines(order)));
  if (!voice) pickVoice();
  if (voice) u.voice = voice;
  u.lang = voice?.lang || 'en-GB'; u.rate = 0.95;
  setTimeout(() => speechSynthesis.speak(u), 600); // after the chime; queued if several orders land together
}

let wakeLock;
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported: set auto-lock to Never on the iPad */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wakeLock) keepAwake(); });
$('#start').onclick = () => {
  try { audio = new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch { /* no sound */ }
  keepAwake();
  try { speechSynthesis.speak(new SpeechSynthesisUtterance('')); pickVoice(); } catch { /* no speech: chime only */ } // iPad needs a tap first
  $('#start').hidden = true;
};

// ---------- Start ----------
Promise.all([loadMenu(), loadScreens()]).catch(() => {}).finally(render);
connect();
setInterval(tick, 1000); tick();
// Safety net: if the feed has been quiet for a while, re-read the orders
setInterval(() => { if (Date.now() - lastMsg > 30000) loadOrders().catch(() => {}); }, 30000);
