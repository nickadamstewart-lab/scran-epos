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
  finishing: new Map(),       // id -> { lineId, at, timer }: last item ticked, ready goes out after a few seconds unless undone
  config: { screens: [], default: null, assign: {} }, // which categories each KDS screen shows (server)
  categories: [],             // menu category names, in menu order
  catOfItem: new Map(),       // item id -> category name, for orders pushed straight from the till
  screen: urlScreen || saved.screen || 'all',
  lockScreen: !!urlScreen,
  warnMins: saved.warnMins ?? 6,
  lateMins: saved.lateMins ?? 12,
  soundOn: saved.soundOn ?? true,
  speakOn: saved.speakOn ?? true,
  notifyOn: saved.notifyOn ?? null, // null: on for every screen except the default (Kitchen) screen
  notices: [],                // pop-ups about other screens' progress
  railOn: saved.railOn ?? true,
  staff: [],                  // [{ id, name, colour }] the team, shared
  shift: {},                  // { screenId: [staffId] } who is in today
  pickerFor: null,            // ticket showing the "who's working it" picker
  recall: [],                 // [{ id, lineIds }] most recent last
  fresh: new Set(),           // ids to flash
  confirmChip: null,
};
const save = () => store.set(({
  screen: state.lockScreen ? saved.screen : state.screen,
  warnMins: state.warnMins, lateMins: state.lateMins, soundOn: state.soundOn, speakOn: state.speakOn, notifyOn: state.notifyOn, railOn: state.railOn,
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
  const list = await api('api/kds/orders');
  state.orders = new Map(list.map((o) => [o.id, o]));
  render();
}
async function loadMenu() {
  const menu = await api('api/menu');
  state.categories = menu.categories.map((c) => c.name);
  state.catOfItem = new Map(menu.categories.flatMap((c) => c.items.map((i) => [i.id, c.name])));
  state.stationItems = menu.categories.flatMap((c) => c.items.map((i) => ({ station: i.station, cat: c.name })));
  render();
}
async function loadScreens() {
  setConfig(await api('api/kds/screens'));
}
function setConfig(config) {
  state.config = config;
  if (state.screen !== 'all' && !config.screens.some((s) => s.id === state.screen)) state.screen = 'all';
  render();
}
async function loadTeam() {
  const [staff, shift] = await Promise.all([api('api/kds/staff'), api('api/kds/shift')]);
  state.staff = staff; state.shift = shift;
  if (!$('#start').hidden) startPick = null; // pick up today's team on the morning screen
  render();
}
async function loadStats() {
  try {
    const s = await api('api/kds/stats');
    $('#stat').textContent = s.avg_minutes == null ? '' : `Avg ${fmtMins(s.avg_minutes)} · ${s.completed} done today`;
  } catch { /* stats are a nice-to-have */ }
}
const fmtMins = (m) => (m < 1 ? `${Math.round(m * 60)}s` : `${Math.round(m)}m`);

// ---------- Live updates ----------
let lastMsg = 0;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, "")}ws`);
  ws.onopen = () => { $('#conn').classList.add('on'); loadOrders().catch(() => {}); loadScreens().catch(() => {}); loadTeam().catch(() => {}); loadStats(); loadSettings(); };
  ws.onclose = () => { $('#conn').classList.remove('on'); setTimeout(connect, 2000); };
  ws.onmessage = (e) => {
    lastMsg = Date.now();
    const { type, data } = JSON.parse(e.data);
    if (type === 'settings.updated') { renderDelivery(data); return; }
    if (type === 'menu.updated') { loadMenu().catch(() => {}); return; }
    if (type === 'kds.screens') { setConfig(data); return; }
    if (type === 'kds.staff') { state.staff = data; render(); return; }
    if (type === 'kds.shift') { state.shift = data; if (!$('#start').hidden) startPick = null; render(); return; }
    if (type === 'order.created' || type === 'order.updated' || type === 'kds.lines') upsert(data, type);
  };
}

function upsert(order, type) {
  const prev = state.orders.get(order.id);
  if (!OPEN.includes(order.status)) {
    // A void must reach the cook straight away, so it stays on screen until someone taps it
    const mine = prev && (state.screen === 'all' || visibleLines(prev).length > 0);
    if (mine && order.status === 'cancelled' && !order.quiet) { // quiet: cleared in bulk from test mode, no STOP needed
      notice('void', order, `STOP: ${order.customer_name ? esc(order.customer_name) + "'s order" : 'Order ' + order.number} was cancelled${order.void_reason ? ` (${esc(order.void_reason)})` : ''}`);
      tones([[440, 0], [330, 0.25]], 0.45);
      speak(`Stop. ${order.customer_name ? sayable(order.customer_name) + "'s order" : 'An order'} has been cancelled`);
    }
    state.orders.delete(order.id);
    render(); return;
  }
  // Till events don't carry the kitchen's ticks, so keep the ones we already know
  if (type !== 'kds.lines' && prev) {
    const done = new Map(prev.lines.map((l) => [l.id, l.done]));
    order = { ...order, claims: order.claims ?? prev.claims, lines: order.lines.map((l) => ({ ...l, done: l.done ?? done.get(l.id) ?? false })) };
  }
  if (!prev && order.status === 'new') {
    state.fresh.add(order.id); setTimeout(() => state.fresh.delete(order.id), 4000);
    if (visibleLines(order).length) { chime(); announce(order); }
  }
  if (prev) notifyProgress(prev, order);
  if (prev && (order.amendments?.length || 0) > (prev.amendments?.length || 0)) {
    const a = order.amendments.at(-1);
    // A changed item has to be made again, so it loses its tick (the server does the same)
    const changed = new Set(a.changes.filter((c) => c.kind === 'changed').map((c) => c.line_id));
    if (changed.size) order = { ...order, lines: order.lines.map((l) => (changed.has(l.id) ? { ...l, done: false } : l)) };
    if (changesHere(order, a).length) {
      tones([[880, 0], [660, 0.2], [880, 0.4]], 0.45);
      speak(sayAmendment(order, a));
      notice('amend', order, `${order.customer_name ? esc(order.customer_name) + "'s order" : 'Order ' + order.number} was changed: ${changesHere(order, a).map(changeText).join(' ')}`);
    }
  }
  state.orders.set(order.id, order);
  if (order.status === 'ready' && prev?.status !== 'ready') loadStats();
  render();
}

// ---------- Notifications from other screens ----------
// e.g. front of house hears "Brendan has started Alex's order" and "Alex's order is ready to collect"
const notifying = () => state.screen !== 'all' && (state.notifyOn ?? state.screen !== state.config.default);
const sayName = (o) => (o.customer_name ? `${sayable(o.customer_name)}'s order` : `A ${SPOKEN_TYPE[o.order_type] || ''} order`);
const startedSeen = new Set(); // one "started" pop-up per order and screen
function notifyProgress(prev, o) {
  if (!notifying()) return;
  for (const sc of state.config.screens) {
    if (sc.id === state.screen) continue;
    const lines = visibleLines(o, sc.id); if (!lines.length) continue;
    const where = o.table_ref ? ` · Table ${o.table_ref}` : '';
    const wasDone = visibleLines(prev, sc.id).every((l) => l.done);
    const nowDone = lines.every((l) => l.done);
    if (nowDone && !wasDone) {
      const whole = o.status === 'ready';
      const part = whole ? 'order' : `${sc.name.toLowerCase()} items`;
      const label = o.customer_name ? `${esc(o.customer_name)}'s ${esc(part)}` : whole ? `Order ${o.number}` : `Order ${o.number} ${esc(part)}`;
      notice('ready', o, `<span class="sr">Scran's ready!</span> ${label} ${whole ? 'is' : 'are'} ready to collect${esc(where)}`);
      readyChime();
      const type = SPOKEN_TYPE[o.order_type] || '';
      // Nick's call: front of house hears "Scran's ready!" first, then whose it is
      speak(`Scran's ready! ${whole ? `${sayName(o)}${o.table_ref ? `, table ${sayable(o.table_ref)}` : ''}`
        : o.customer_name ? `${sayable(o.customer_name)}'s ${sc.name.toLowerCase()} items${o.table_ref ? `, table ${sayable(o.table_ref)}` : ''}`
          : `${sc.name} items for a ${type} order`}.`, { always: true });
      continue;
    }
    const by = person(o.claims?.[sc.id]);
    const started = (by && prev.claims?.[sc.id] !== o.claims?.[sc.id])
      || (!prev.claims?.[sc.id] && !o.claims?.[sc.id] && !visibleLines(prev, sc.id).some((l) => l.done) && lines.some((l) => l.done));
    const key = `${o.id}:${sc.id}`;
    if (started && !startedSeen.has(key)) {
      startedSeen.add(key);
      const who = by || workerOf(o, sc.id);
      notice('started', o, `${who ? `<b style="color:${esc(who.colour)}">${esc(who.name)}</b>` : esc(sc.name)} has started ${o.customer_name ? esc(o.customer_name) + "'s" : 'order ' + o.number} ${esc(sc.name.toLowerCase())} items${esc(where)}`, who);
      softTone();
    }
  }
}
function notice(kind, o, html, who) {
  const n = { id: Math.random().toString(36).slice(2), kind, html, colour: who?.colour, at: Date.now(), orderId: o.id };
  state.notices = [n, ...state.notices.filter((x) => !(x.orderId === o.id && x.kind === 'started' && kind === 'ready'))].slice(0, 6);
  if (kind === 'started') setTimeout(() => { state.notices = state.notices.filter((x) => x.id !== n.id); renderNotices(); }, 10000);
  renderNotices();
}
function renderNotices() {
  $('#notices').innerHTML = state.notices.map((n) => `<button class="notice ${n.kind}" data-n="${n.id}" ${n.colour ? `style="--c:${esc(n.colour)}"` : ''}>
    <span class="ic">${n.kind === 'ready' ? '✅' : n.kind === 'void' ? '⛔' : n.kind === 'amend' ? '✏️' : '👩‍🍳'}</span><span class="tx">${n.html}</span>
    <span class="tm">${new Date(n.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}${n.kind === 'ready' ? ' · tap when collected' : n.kind === 'void' ? ' · tap to clear' : ''}</span></button>`).join('');
}
$('#notices').addEventListener('click', (e) => {
  const b = e.target.closest('[data-n]'); if (!b) return;
  state.notices = state.notices.filter((x) => x.id !== b.dataset.n); renderNotices();
});

// ---------- Which items does this screen see? ----------
// Each item goes to the screen its menu category is assigned to; anything unassigned goes to the default screen.
const screenOf = (line) => {
  const cat = line.category ?? state.catOfItem.get(line.item_id);
  if (cat == null && line.station) return stationScreen(line.station); // custom items typed in at the till
  return state.config.assign[cat] || state.config.default;
};
// A custom item has a station but no menu category: send it where most of that station's menu items go
function stationScreen(station) {
  const votes = {};
  for (const i of state.stationItems || []) if (i.station === station) {
    const sc = state.config.assign[i.cat] || state.config.default; votes[sc] = (votes[sc] || 0) + 1;
  }
  return Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] || state.config.default;
}
const screenName = (id) => state.config.screens.find((s) => s.id === id)?.name || id;
const onScreen = (line, sc = state.screen) => sc === 'all' || !state.config.default || screenOf(line) === sc;
// Items taken off by an amendment (removed_at) are shown struck through but never count as work
const visibleLines = (o, sc) => o.lines.filter((l) => !l.removed_at && l.station !== 'none' && onScreen(l, sc));
const removedLines = (o, sc) => o.lines.filter((l) => l.removed_at && onScreen(l, sc));

// ---------- Amended orders ----------
// The till adds { id, at, by, changes: [{ kind: added|removed|changed|note, line_id, name, quantity, before, after }] }
// to order.amendments. Each unit shows the newest one until someone taps "Got it".
const ackKey = (o) => `scran.kds.amend.${o.id}`;
const acked = (o) => { try { return localStorage.getItem(ackKey(o)); } catch { return null; } };
const lineOf = (o, id) => o.lines.find((l) => l.id === id);
function changesHere(o, a) {
  return (a?.changes || []).filter((c) => c.kind === 'note' || state.screen === 'all' || !c.line_id || (lineOf(o, c.line_id) && onScreen(lineOf(o, c.line_id))));
}
function pendingAmendment(o) {
  const a = o.amendments?.at(-1);
  if (!a || o._ack || String(acked(o)) === String(a.id)) return null;
  return changesHere(o, a).length ? a : null;
}
// Lines added or changed by the amendment still waiting for "Got it" are highlighted
function isNewLine(o, l) {
  const a = pendingAmendment(o);
  return !!a && a.changes.some((c) => c.line_id === l.id && (c.kind === 'added' || c.kind === 'changed'));
}
function changeText(c) {
  if (c.kind === 'added') return `<span class="ch-add">+ ${c.quantity ?? ''} ${esc(c.name)}</span>`;
  if (c.kind === 'removed') return `<span class="ch-rem">− ${c.quantity ?? ''} ${esc(c.name)}</span>`;
  if (c.kind === 'note') return `<span class="ch-chg">Note: ${c.after ? `“${esc(c.after)}”` : 'removed'}</span>`;
  return `<span class="ch-chg">${esc(c.name)}: ${esc(changeDetail(c))}</span>`;
}
// "1x Large Breakfast" → "1x Large Breakfast ("No beans")" reads as: now "No beans"
function changeDetail(c) {
  const strip = (t) => String(t || '').replace(new RegExp(`^\\d+x ${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`), '').replace(/^\((.*)\)$/, '$1').trim();
  const qty = (t) => String(t || '').match(/^(\d+)x /)?.[1];
  const parts = [];
  if (qty(c.before) && qty(c.after) && qty(c.before) !== qty(c.after)) parts.push(`now ${qty(c.after)}`);
  const a = strip(c.after), b = strip(c.before);
  if (a !== b) parts.push(a ? `now ${a}` : `was ${b}, now plain`);
  return parts.join(', ') || 'changed';
}
function amendHtml(o) {
  const a = pendingAmendment(o); if (!a) return '';
  const who = person(a.by);
  const at = new Date(a.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  return `<div class="amend"><div class="am-title">⚠ ORDER CHANGED <span>${at}${who ? ' by ' + esc(who.name) : ''}</span></div>
    <div class="am-list">${changesHere(o, a).map(changeText).join('')}</div>
    <button class="am-ok" data-ack="${o.id}">Got it</button></div>`;
}
function sayAmendment(o, a) {
  const parts = changesHere(o, a).map((c) => c.kind === 'added' ? `add ${c.quantity ?? ''} ${sayable(c.name)}`
    : c.kind === 'removed' ? `take off ${c.quantity ?? ''} ${sayable(c.name)}`
    : c.kind === 'note' ? (c.after ? `new note, ${sayable(c.after)}` : 'note removed')
    : `${sayable(c.name)}, ${sayable(changeDetail(c).replace(/[“”"]/g, ''))}`);
  return `${o.customer_name ? sayable(o.customer_name) + "'s order" : 'An order'} has changed. ${parts.join('. ')}.`;
}
// A scheduled order's clock starts when it reached the kitchen (30 minutes before it's due), not when it was taken
const since = (o) => Date.parse(o.released_at || o.paid_at || o.created_at);
const clock = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

function ticketsFor(st = state.screen) {
  return [...state.orders.values()]
    .filter((o) => o.status === 'new' || o.status === 'preparing')
    .filter((o) => { const v = visibleLines(o, st); return v.length && (st === 'all' || state.finishing.has(o.id) || v.some((l) => !l.done)); })
    .sort(byGroup);
}

// ---------- Linked orders ----------
// Separate orders for the same table are cooked and served together, so their tickets sit side by side.
// Linked by the till (group_id), or simply sat at the same table
const groupKey = (o) => (o.group_id ? `g:${o.group_id}` : o.table_ref ? `t:${String(o.table_ref).trim().toLowerCase()}` : null);
function groupOf(o) {
  const k = groupKey(o); if (!k) return [];
  const table = o.table_ref && String(o.table_ref).trim().toLowerCase();
  return [...state.orders.values()].filter((x) => x.id !== o.id && OPEN.includes(x.status)
    && (groupKey(x) === k || (o.group_id && x.group_id === o.group_id) || (table && String(x.table_ref ?? '').trim().toLowerCase() === table)));
}
// Oldest group first; within a group, oldest order first
function byGroup(a, b) {
  const start = (o) => Math.min(since(o), ...groupOf(o).map(since));
  return start(a) - start(b) || (groupKey(a) || '').localeCompare(groupKey(b) || '') || since(a) - since(b);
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

// ---------- Who's working a ticket ----------
const person = (id) => state.staff.find((p) => p.id === id);
const onShift = (sc = state.screen) => (state.shift[sc] || []).map(person).filter(Boolean);
// The person working this ticket on a screen: whoever claimed it, or the only person in today
function workerOf(o, sc = state.screen) {
  const claimed = person(o.claims?.[sc]);
  if (claimed) return claimed;
  const team = onShift(sc);
  return team.length === 1 ? team[0] : null;
}

function claimHtml(o) {
  if (state.screen === 'all') {
    const parts = state.config.screens.filter((sc) => visibleLines(o, sc.id).length).map((sc) => {
      const w = workerOf(o, sc.id);
      return `<span class="who-chip" style="${w ? `--c:${esc(w.colour)}` : ''}">${esc(sc.name)}: ${w ? esc(w.name) : 'not started'}</span>`;
    });
    return `<div class="claims">${parts.join('')}</div>`;
  }
  const w = workerOf(o);
  const picker = state.pickerFor === o.id ? `<div class="picker">${(onShift().length ? onShift() : state.staff).map((p) =>
    `<button data-claim="${esc(p.id)}" style="--c:${esc(p.colour)}">${esc(p.name)}</button>`).join('')}
    <button data-claim="" class="unclaim">Not started</button></div>` : '';
  return `<button class="claim ${w ? 'on' : ''}" data-pick="${o.id}">${w ? `Being worked on by <b>${esc(w.name)}</b>` : 'Not started · tap to take it'}</button>${picker}`;
}

function ticketHtml(o) {
  const lines = visibleLines(o);
  const others = o.lines.filter((l) => l.station !== 'none' && !onScreen(l));
  const e = elapsed(o);
  const info = [
    o.table_ref && `Table ${esc(o.table_ref)}`,
    groupOf(o).length && `<span class="link">🔗 ${o.table_ref ? 'Same table as' : 'Linked with'} ${groupOf(o).map((x) => esc(x.customer_name || `order ${x.number}`)).join(', ')}</span>`,
    o.delivery_address && `📍 ${esc(o.delivery_address)}`,
    o.customer_phone && `☎ ${esc(ukPhone(o.customer_phone))}`,
    o.due_at && `Due ${esc(new Date(o.due_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }))}`,
  ].filter(Boolean);
  const allMine = state.screen === 'all';
  const worker = allMine ? null : workerOf(o);
  const fin = state.finishing.get(o.id);
  return `<article class="ticket ${groupOf(o).length ? 'linked' : ''} ${lateness(e.mins)} ${state.fresh.has(o.id) ? 'fresh' : ''} ${worker ? 'claimed' : ''}" data-o="${o.id}"${worker ? ` style="--c:${esc(worker.colour)}"` : ''}>
    <div class="t-head">
      <span class="t-num">${o.number}</span>
      <span class="t-who">${esc(o.customer_name || '')}</span>
      <span class="t-time">⏱ ${e.text}</span>
      <div class="t-meta"><span class="type ${esc(o.order_type)}">${esc(TYPE_LABEL[o.order_type] || o.order_type)}</span>
        ${o.source === 'just_eat' ? `<span class="je">JUST EAT${o.external_ref ? ' #' + esc(o.external_ref) : ''}</span>` : ''}
        ${o.source === 'online' ? '<span class="online">ONLINE</span>' : ''}
        ${o.scheduled_for ? `<span class="sched">FOR ${esc(clock(o.scheduled_for))}</span>` : ''}
        ${o.payment_method === 'unpaid' ? '<span class="unpaid">NOT PAID</span>' : ''}
        ${person(o.taken_by) ? `<span class="taker" style="--c:${esc(person(o.taken_by).colour)}">Taken by ${esc(person(o.taken_by).name)}</span>` : ''}
</div>
    </div>
    ${claimHtml(o)}
    ${amendHtml(o)}
    ${info.length ? `<div class="t-info">${info.map((i) => `<div>${i}</div>`).join('')}</div>` : ''}
    ${o.notes ? `<div class="t-note">${esc(o.notes)}</div>` : ''}
    <ul class="t-lines">${lines.map((l) => `<li class="t-line ${l.done || fin?.lineId === l.id ? 'done' : ''} ${isNewLine(o, l) ? 'is-new' : ''}" data-l="${l.id}">
      <span class="q">${l.quantity}×</span>
      <div><span class="n">${esc(l.name)}</span>
        ${l.modifiers?.length ? `<div class="m">${optionNames(l.modifiers).map((m) => `<div>${esc(m)}</div>`).join('')}</div>` : ''}
        ${l.notes ? `<div class="note">⚠ ${esc(l.notes)}</div>` : ''}</div>
    </li>`).join('')}${removedLines(o).filter((l) => pendingAmendment(o)).map((l) => `<li class="t-line removed">
      <span class="q">${l.quantity}×</span><div><span class="n">${esc(l.name)}</span> <span class="rm-tag">REMOVED</span></div></li>`).join('')}</ul>
    ${others.length ? `<div class="t-others">Also on this order: ${state.config.screens.filter((sc) => sc.id !== state.screen && visibleLines(o, sc.id).length).map((sc) => {
      const ls = visibleLines(o, sc.id); const n = ls.reduce((t, l) => t + l.quantity, 0);
      const w = workerOf(o, sc.id);
      const st = ls.every((l) => l.done) ? '<b class="ok">ready ✓</b>' : w && (o.claims?.[sc.id] || ls.some((l) => l.done)) ? `<b style="color:${esc(w.colour)}">${esc(w.name)} on it</b>` : 'not started';
      return `${n} for ${esc(sc.name)} · ${st}`;
    }).join(', ')}</div>` : ''}
    ${fin ? `<div class="t-foot"><div class="finishing"><span class="fin-bar" style="animation-duration:${READY_GRACE_MS}ms;animation-delay:-${Date.now() - fin.at}ms"></span>
      <span class="fin-txt">✓ Ready</span><button class="fin-undo" data-undo="${o.id}">Undo</button></div></div>` : ''}
  </article>`;
}

function render() {
  const list = ticketsFor();
  $('#board').innerHTML = list.length ? list.map(ticketHtml).join('')
    : `<div class="empty">No orders waiting${state.screen === 'all' ? '' : ' for ' + esc(screenName(state.screen))}. Nice one.</div>`;
  renderScreens();
  renderTeamBtn();
  renderVoiceBtn();
  if (!$('#start').hidden) renderStart();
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
async function claim(order, staffId) {
  upsert(await api(`api/kds/orders/${order.id}/claim`, { method: 'POST', body: JSON.stringify({ screen: state.screen, staff_id: staffId }) }), 'kds.lines');
}
async function setDone(order, lineIds, done) {
  const updated = await api(`api/kds/orders/${order.id}/lines`, { method: 'POST', body: JSON.stringify({ line_ids: lineIds, done }) });
  upsert(updated, 'kds.lines');
  return updated;
}

$('#board').addEventListener('click', async (e) => {
  const t = e.target.closest('.ticket'); if (!t) return;
  const o = state.orders.get(Number(t.dataset.o)); if (!o) return;
  try {
    const ack = e.target.closest('[data-ack]');
    if (ack) {
      try { localStorage.setItem(ackKey(o), String(o.amendments.at(-1).id)); } catch { /* private mode: banner clears on reload */ o._ack = true; }
      render(); return;
    }
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      if (!state.staff.length) { toast('Add your team under ⚙ first'); return; }
      const team = onShift();
      // One person in and nobody has claimed it yet: tapping just confirms it's theirs
      if (team.length === 1 && !o.claims?.[state.screen]) { await claim(o, team[0].id); return; }
      state.pickerFor = state.pickerFor === o.id ? null : o.id; render(); return;
    }
    const c = e.target.closest('[data-claim]');
    if (c) { state.pickerFor = null; await claim(o, c.dataset.claim || null); return; }
    if (e.target.closest('[data-undo]')) { cancelFinishing(o.id); render(); return; }
    const lineEl = e.target.closest('.t-line');
    if (lineEl && !lineEl.classList.contains('removed')) {
      const l = o.lines.find((x) => x.id === Number(lineEl.dataset.l)); if (!l) return;
      // Tapping the item that's counting down is the same as Undo
      if (state.finishing.get(o.id)?.lineId === l.id) { cancelFinishing(o.id); render(); return; }
      cancelFinishing(o.id);
      // Ticking the last item marks this screen's part ready. That tells front of house, the customer board and
      // can text the customer, so it waits a few seconds first in case it was a mis-tap.
      if (!l.done && visibleLines(o).every((x) => x.id === l.id || x.done)) { startFinishing(o, l.id); return; }
      await setDone(o, [l.id], !l.done);
      return;
    }
  } catch (err) { toast(err.message); loadOrders().catch(() => {}); }
});

// ---------- Last item ticked: ready after a short grace period ----------
const READY_GRACE_MS = 4000;
function startFinishing(o, lineId) {
  const timer = setTimeout(() => finishNow(o.id), READY_GRACE_MS);
  state.finishing.set(o.id, { lineId, at: Date.now(), timer });
  render();
}
function cancelFinishing(id) {
  const f = state.finishing.get(id); if (!f) return;
  clearTimeout(f.timer); state.finishing.delete(id);
}
async function finishNow(id) {
  const f = state.finishing.get(id); if (!f) return;
  state.finishing.delete(id);
  const o = state.orders.get(id);
  if (!o || !o.lines.some((l) => l.id === f.lineId && !l.removed_at)) { render(); return; } // cancelled or amended away meanwhile
  try {
    await setDone(o, [f.lineId], true);
    state.recall.push({ id, lineIds: [f.lineId] }); state.recall = state.recall.slice(-10);
    $('#recallBtn').disabled = false;
  } catch (err) { toast(err.message); loadOrders().catch(() => {}); }
  render();
}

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
  try { upsert(await api(`api/orders/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'collected' }) }), 'order.updated'); }
  catch (err) { toast(err.message); }
});

$('#stations').addEventListener('click', (e) => {
  const b = e.target.closest('[data-st]'); if (!b) return;
  selectScreen(b.dataset.st); render();
});

// UK numbers on screen start with 0, not +44: "+447700900123" → "07700 900123". Stored numbers are left as they are.
function ukPhone(p) {
  if (!p) return p || '';
  const t = String(p).replace(/[\s()-]/g, '');
  const local = /^(\+44|0044)\d{9,10}$/.test(t) ? '0' + t.replace(/^(\+44|0044)/, '').replace(/^0/, '') : t;
  return /^0\d{10}$/.test(local) ? `${local.slice(0, 5)} ${local.slice(5)}` : String(p);
}

// ---------- Deliveries on/off (shared with the till) ----------
let shop = null; let pillConfirm = false;
async function loadSettings() { try { renderDelivery(await api('api/settings')); } catch { /* older server */ } }
function renderDelivery(settings) {
  shop = settings; const b = $('#deliveryPill');
  if (!shop || !('deliveries_enabled' in shop)) { b.hidden = true; return; }
  b.hidden = false;
  b.classList.toggle('off', !shop.deliveries_enabled); b.classList.toggle('confirm', pillConfirm);
  b.innerHTML = pillConfirm ? `Tap again: turn ${shop.deliveries_enabled ? 'off' : 'on'}` : `<span class="lbl">Deliveries </span>${shop.deliveries_enabled ? 'on' : 'off'}`;
}
$('#deliveryPill').onclick = async () => {
  if (!pillConfirm) { pillConfirm = true; renderDelivery(shop); setTimeout(() => { pillConfirm = false; renderDelivery(shop); }, 3000); return; }
  pillConfirm = false;
  try { renderDelivery(await api('api/settings', { method: 'PATCH', body: JSON.stringify({ deliveries_enabled: !shop.deliveries_enabled }) })); }
  catch (err) { toast(err.message); }
};

function selectScreen(id) {
  state.screen = id; state.lockScreen = false; state.pickerFor = null;
  try { history.replaceState(null, '', id === 'all' ? location.pathname : `?screen=${encodeURIComponent(id)}`); } catch { /* sandboxed preview */ }
  save();
}

// ---------- Finished orders ----------
// Today's finished orders for this screen, newest first. Ones still open can be brought back.
async function openDone() {
  $('#doneList').innerHTML = '<li class="muted">Loading…</li>';
  $('#doneDialog').showModal();
  let finished = [];
  try { finished = await api('api/kds/done'); } catch (err) { toast(err.message); }
  // Plus open orders where this screen has finished its part (e.g. drinks done, food still cooking)
  const partDone = [...state.orders.values()].filter((o) => ['new', 'preparing'].includes(o.status) && state.screen !== 'all'
    && visibleLines(o).length && visibleLines(o).every((l) => l.done)).map((o) => ({ ...o, finished_at: o.updated_at }));
  const seen = new Set();
  const list = [...partDone, ...finished].filter((o) => !seen.has(o.id) && seen.add(o.id) && visibleLines(o).length)
    .sort((a, b) => String(b.finished_at).localeCompare(String(a.finished_at)));
  $('#doneNote').textContent = state.screen === 'all' ? 'Every screen.' : `Showing ${screenName(state.screen)} items only.`;
  $('#doneList').innerHTML = list.length ? list.map(doneRow).join('') : '<li class="muted">Nothing finished yet today.</li>';
}
function doneRow(o) {
  const t = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  const mins = Math.max(0, Math.round((Date.parse(o.finished_at) - since(o)) / 60000));
  const w = state.screen === 'all' ? null : workerOf(o);
  const status = o.status === 'cancelled' ? `<span class="st-cancel">Cancelled${o.void_reason ? ': ' + esc(o.void_reason) : ''}</span>`
    : o.status === 'collected' ? '<span class="st-coll">Collected</span>'
    : o.status === 'ready' ? '<span class="st-ready">Ready, waiting</span>' : `<span class="st-part">${esc(screenName(state.screen))} done, rest still going</span>`;
  const canRecall = OPEN.includes(o.status) && state.orders.has(o.id);
  return `<li class="done-row" data-o="${o.id}">
    <div class="dr-head"><b class="dr-num">${o.number}</b> <b>${esc(o.customer_name || '')}</b>
      <span class="type ${esc(o.order_type)}">${esc(TYPE_LABEL[o.order_type] || o.order_type)}</span> ${status}
      <span class="dr-time">${t(o.finished_at)} · ${mins} min${w ? ` · <b style="color:${esc(w.colour)}">${esc(w.name)}</b>` : ''}</span></div>
    <div class="dr-items">${visibleLines(o).map((l) => `${l.quantity}× ${esc(l.name)}${l.modifiers?.length ? ` <span class="muted">(${optionNames(l.modifiers).map(esc).join(', ')})</span>` : ''}`).join(' · ')}</div>
    ${canRecall ? `<button class="ghost dr-recall" data-recall="${o.id}">↶ Bring back</button>` : ''}
  </li>`;
}
$('#doneBtn').onclick = openDone;
$('#doneClose').onclick = () => $('#doneDialog').close();
$('#doneList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-recall]'); if (!b) return;
  const o = state.orders.get(Number(b.dataset.recall)); if (!o) return;
  try { await setDone(o, visibleLines(o).map((l) => l.id), false); $('#doneDialog').close(); } catch (err) { toast(err.message); }
});

// ---------- Settings ----------
$('#settingsBtn').onclick = () => {
  $('#warnMins').value = state.warnMins; $('#lateMins').value = state.lateMins;
  $('#soundOn').checked = state.soundOn; $('#speakOn').checked = state.speakOn; $('#notifyOn').checked = notifying() || (state.screen === 'all' && !!state.notifyOn); $('#railOn').checked = state.railOn;
  draft = { ...state.config.assign };
  staffDraft = state.staff.map((p) => ({ ...p })); renderStaff();
  // Demo orders only exist in test mode
  demo = null; $('#demoRow').hidden = true; $('#demoClear').hidden = true;
  api('api/demo').then((d) => { demo = d; $('#demoRow').hidden = !d.available; $('#demoClear').hidden = !d.available; $('#demoOn').checked = !!d.enabled; if (d.every_seconds) $('#demoLbl').textContent = `Test mode: send a pretend order every ${d.every_seconds} seconds`; }).catch(() => {});
  renderAssign();
  renderCustomerSettings();
  $('#settings').showModal();
};
// What customers see (shared, saved on the server straight away)
async function renderCustomerSettings() {
  try {
    const [settings, config] = await Promise.all([api('api/settings'), api('api/config')]);
    document.querySelectorAll('[data-setting]').forEach((b) => { b.checked = !!settings[b.dataset.setting]; });
    $('#smsNote').textContent = config.sms_provider === 'none' ? '(no text provider set up yet, so texts are only logged, not sent)' : '';
  } catch { /* older server */ }
}
document.querySelectorAll('[data-setting]').forEach((b) => b.addEventListener('change', async () => {
  try { await api('api/settings', { method: 'PATCH', body: JSON.stringify({ [b.dataset.setting]: b.checked }) }); }
  catch (err) { b.checked = !b.checked; toast(err.message); }
}));
let demo = null; // { available, enabled, every_seconds } from /api/demo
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
  state.soundOn = $('#soundOn').checked; state.speakOn = $('#speakOn').checked;
  if ($('#notifyOn').checked !== notifying()) state.notifyOn = $('#notifyOn').checked; state.railOn = $('#railOn').checked;
  save(); $('#settings').close(); render();
  if (JSON.stringify(staffDraft) !== JSON.stringify(state.staff)) {
    try { state.staff = await api('api/kds/staff', { method: 'PUT', body: JSON.stringify(staffDraft) }); render(); }
    catch (err) { toast(err.message); }
  }
  if (demo?.available && $('#demoOn').checked !== demo.enabled) {
    try { await api('api/demo', { method: 'PUT', body: JSON.stringify({ enabled: $('#demoOn').checked }) }); } catch (err) { toast(err.message); }
  }
  const def = state.config.default;
  const same = (a, b) => state.categories.every((c) => (a[c] || def) === (b[c] || def));
  if (!same(draft, state.config.assign)) {
    try { setConfig(await api('api/kds/screens', { method: 'PUT', body: JSON.stringify({ ...state.config, assign: draft }) })); }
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
// The choices on a line as people read them: "1 White sugar" picked three times is "3 White sugar".
const optionNames = (mods = []) => {
  const n = new Map(); for (const m of mods) n.set(m.name, (n.get(m.name) || 0) + 1);
  return [...n].map(([name, k]) => (k === 1 ? name : /^1 /.test(name) ? `${k} ${name.slice(2)}` : `${k} × ${name}`));
};
const sayable = (t) => String(t).replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
function orderSpeech(order, lines) {
  // Each item is its own sentence so the voice pauses between them: "1 Bacon Sandwich, White, Butter."
  const items = lines.map((l) => [`${l.quantity} ${sayable(l.name)}`, ...optionNames(l.modifiers).map(sayable),
    ...(l.notes ? [sayable(l.notes)] : [])].join(', ') + '.');
  const who = order.customer_name ? ` for ${sayable(order.customer_name)}` : '';
  const via = order.source === 'just_eat' ? 'Just Eat ' : order.source === 'online' ? 'online ' : '';
  const when = order.scheduled_for ? ` It's wanted for ${clock(order.scheduled_for)}.` : '';
  return `New ${order.scheduled_for ? 'scheduled ' : ''}${via}${SPOKEN_TYPE[order.order_type] || sayable(order.order_type)} order${who}.${when} ${items.join(' ')}`;
}
let voice;
function pickVoice() {
  const vs = window.speechSynthesis?.getVoices() || [];
  voice = vs.find((v) => v.lang === 'en-GB' && v.localService) || vs.find((v) => v.lang === 'en-GB') || vs.find((v) => v.lang?.startsWith('en'));
}
window.speechSynthesis?.addEventListener?.('voiceschanged', pickVoice);
function speak(text, { always = false } = {}) {
  // "always" lines (Scran's ready!) still play with the voice off, unless the chime is off too
  if ((!state.speakOn && !(always && state.soundOn)) || !window.speechSynthesis || !audio) return;
  const u = new SpeechSynthesisUtterance(text);
  if (!voice) pickVoice();
  if (voice) u.voice = voice;
  u.lang = voice?.lang || 'en-GB'; u.rate = 0.95;
  setTimeout(() => speechSynthesis.speak(u), 700);
}
function tones(notes, vol = 0.4) {
  if (!state.soundOn || !audio) return;
  const t = audio.currentTime;
  notes.forEach(([f, d]) => {
    const osc = audio.createOscillator(); const g = audio.createGain();
    osc.frequency.value = f; osc.type = 'sine';
    g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(vol, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.35);
    osc.connect(g).connect(audio.destination); osc.start(t + d); osc.stop(t + d + 0.4);
  });
}
const readyChime = () => tones([[660, 0], [880, 0.15], [1100, 0.3]]); // rising: ready to collect
const softTone = () => tones([[740, 0]], 0.2);                         // gentle: someone started
function announce(order) {
  if (!state.speakOn || !window.speechSynthesis || !audio) return;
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
function unlockSoundAndScreen() {
  if (audio) return;
  try { audio = new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch { /* no sound */ }
  keepAwake();
  try { speechSynthesis.speak(new SpeechSynthesisUtterance('')); pickVoice(); } catch { /* no speech: chime only */ } // iPad needs a tap first
}

// ---------- Morning start: this unit's screen and who's working today ----------
let startPick = null; // staff ids being picked on the start screen
function renderStart() {
  const scs = [...state.config.screens, { id: 'all', name: 'All' }];
  $('#startScreens').innerHTML = scs.map((sc) => `<button data-sc="${esc(sc.id)}" class="${sc.id === state.screen ? 'on' : ''}">${esc(sc.name)}</button>`).join('');
  const show = state.screen !== 'all';
  $('#startTeamWrap').hidden = !show;
  if (!show) return;
  if (startPick == null) startPick = new Set(state.shift[state.screen] || []);
  $('#startQ').textContent = `Who's working on ${screenName(state.screen)} today?`;
  $('#startTeam').innerHTML = state.staff.length ? state.staff.map((p) =>
    `<button data-p="${esc(p.id)}" class="${startPick.has(p.id) ? 'on' : ''}" style="--c:${esc(p.colour)}">${esc(p.name)}</button>`).join('')
    : '<p class="muted">No team set up yet. Add names under ⚙ once you start.</p>';
}
function openStart(title) {
  startPick = null; $('#startTitle').textContent = title; $('#startBtn').textContent = title === 'Good morning' ? 'Start' : 'Done';
  renderStart(); $('#start').hidden = false;
}
$('#startScreens').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sc]'); if (!b) return;
  selectScreen(b.dataset.sc); startPick = null; renderStart();
});
$('#startTeam').addEventListener('click', (e) => {
  const b = e.target.closest('[data-p]'); if (!b) return;
  startPick.has(b.dataset.p) ? startPick.delete(b.dataset.p) : startPick.add(b.dataset.p); renderStart();
});
$('#startBtn').onclick = async () => {
  unlockSoundAndScreen();
  if (state.screen !== 'all' && state.staff.length && startPick) {
    try { state.shift = await api('api/kds/shift', { method: 'PUT', body: JSON.stringify({ screen: state.screen, staff_ids: [...startPick] }) }); }
    catch (err) { toast(err.message); }
  }
  $('#start').hidden = true; render();
};
$('#teamBtn').onclick = () => openStart('Who\'s in today?');
function renderTeamBtn() {
  const team = state.screen === 'all' ? [] : onShift();
  $('#teamBtn').hidden = state.screen === 'all';
  $('#teamBtn').innerHTML = team.length ? team.map((p) => `<span class="dot" style="--c:${esc(p.colour)}">${esc(p.name.slice(0, 1).toUpperCase())}</span>`).join('') : 'Who\'s in?';
}

// ---------- Voice on/off (one tap, in the header) ----------
function renderVoiceBtn() {
  const b = $('#voiceBtn');
  b.textContent = state.speakOn ? '🔊 Voice on' : '🔇 Voice off';
  b.classList.toggle('off', !state.speakOn);
}
$('#voiceBtn').onclick = () => {
  state.speakOn = !state.speakOn;
  if (!state.speakOn) { try { speechSynthesis.cancel(); } catch { /* no speech */ } } // stop mid-sentence too
  save(); renderVoiceBtn();
};

// ---------- Team editor (in settings) ----------
let staffDraft = [];
const COLOURS = ['#2f6fd6', '#1f9d55', '#c9861a', '#8a3fd1', '#d6457a', '#14a3a3', '#e0662a', '#6b7a2a'];
function renderStaff() {
  $('#staffList').innerHTML = staffDraft.map((p, i) => `<div class="srow"><span class="nm">${esc(p.name)}</span>
    ${COLOURS.map((c) => `<button class="swatch ${p.colour === c ? 'on' : ''}" style="--c:${c}" data-i="${i}" data-c="${c}" aria-label="Colour"></button>`).join('')}
    <button class="rm" data-rm="${i}" aria-label="Remove ${esc(p.name)}">✕</button></div>`).join('') || '<p class="muted">No one yet.</p>';
}
$('#staffList').addEventListener('click', (e) => {
  const sw = e.target.closest('[data-c]');
  if (sw) { staffDraft[sw.dataset.i].colour = sw.dataset.c; renderStaff(); return; }
  const rm = e.target.closest('[data-rm]');
  if (rm) { staffDraft.splice(Number(rm.dataset.rm), 1); renderStaff(); }
});
$('#addStaff').onclick = () => {
  const name = $('#newStaff').value.trim(); if (!name) return;
  const used = new Set(staffDraft.map((p) => p.colour));
  staffDraft.push({ name, colour: COLOURS.find((c) => !used.has(c)) || COLOURS[staffDraft.length % COLOURS.length] });
  $('#newStaff').value = ''; renderStaff();
};
$('#newStaff').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#addStaff').click(); });

// ---------- Start ----------
Promise.all([loadMenu(), loadScreens()]).catch(() => {}).finally(render);
connect();
setInterval(tick, 1000); tick();
// Safety net: if the feed has been quiet for a while, re-read the orders
setInterval(() => { if (Date.now() - lastMsg > 30000) loadOrders().catch(() => {}); }, 30000);

// Test mode only: take every open order off the till and kitchen screens (they're kept as cancelled)
$('#demoClear').addEventListener('click', async () => {
  if (!confirm('Cancel every open order on the till and kitchen screens?')) return;
  try { const r = await api('api/demo/clear', { method: 'POST' }); toast(`Cleared ${r.cleared} order${r.cleared === 1 ? '' : 's'}`); }
  catch (err) { toast(err.message); }
});
