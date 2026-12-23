// Scran till front end. Vanilla JS, no build step, so it runs on any tablet browser.
const $ = (s) => document.querySelector(s);
const gbp = (p) => '£' + (p / 100).toFixed(2);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// UK numbers on screen start with 0, not +44: "+447700900123" → "07700 900123". Stored numbers are left as they are.
function ukPhone(p) {
  if (!p) return p || '';
  const t = String(p).replace(/[\s()-]/g, '');
  const local = /^(\+44|0044)\d{9,10}$/.test(t) ? '0' + t.replace(/^(\+44|0044)/, '').replace(/^0/, '') : t;
  return /^0\d{10}$/.test(local) ? `${local.slice(0, 5)} ${local.slice(5)}` : String(p);
}
const state = {
  amend: null, // { order } while front of house is changing an order that's in the kitchen
  menu: { categories: [] },
  catId: null,
  popular: [], // [{ item_id, count }] most ordered first (last 4 weeks)
  basket: [],          // { key, item, mods: [modifier], qty, notes, unit }
  orderType: 'takeaway',
  orders: [],
  orderFilter: 'open',
  ordersDay: null, // null = today (live); otherwise YYYY-MM-DD
  pastOrders: null,
  tx: null,
  soldOutMode: false,
  cardMode: 'manual', // terminal | sumup | simulate | square_app | manual, from /api/config
  cardProvider: null, // 'SumUp' or 'Square' when the till drives a reader
  deliveriesEnabled: true,
  phoneOrders: false,
  kitchenDelay: 0,
  loyalty: { min_spend_pence: 1000, sausages_for_reward: 5, reward_pence: 500 }, // from /api/config
  member: null, // loyalty member on the order being paid
  useReward: false,
  tables: [],          // floor plan from /api/tables
  tableRef: null,      // table chosen for the current eat-in order
  linkFrom: null,      // order id being linked from the Today's orders list
  staff: [],           // team list from /api/kds/staff
  takenBy: null,       // staff id on this till, remembered on this device
  discount: null,      // { kind: 'percent'|'amount', value, reason, label } for the current basket
};
const REASONS = {
  discount: ['Staff', 'Loyalty', 'Regular', 'Complaint', 'Manager'],
  comp: ['Complaint', 'Wrong order', 'Staff meal', 'Owner', 'Long wait'],
  void: ['Wrong order', 'Customer left', 'Mistake', 'Test order', 'Refund'],
  refund: ['Wrong order', 'Food quality', 'Long wait', 'Changed their mind', 'Charged twice'],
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

// ---------- Customer display ----------
// A tablet facing the customer shows what's in the basket, then the amount to pay, then their order number
// (display.html). This till sends it what to show. Open the till as ?till=2 to pair a second till with display.html?till=2.
const tillId = (() => {
  try {
    const q = new URLSearchParams(location.search).get('till');
    if (q) localStorage.setItem('scran.tillId', q);
    return localStorage.getItem('scran.tillId') || 'main';
  } catch { return 'main'; }
})();
const disp = { timer: null, sticky: false, last: '' }; // sticky: showing pay/paid until the next order starts
function display(view, extra = {}) {
  const body = JSON.stringify({ till: tillId, view, ...extra });
  if (body === disp.last) return;
  disp.last = body;
  clearTimeout(disp.timer);
  disp.timer = setTimeout(() => { fetch('api/display', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => {}); }, 120);
}
const displayLine = (name, qty, total, mods = [], notes = '') => ({ name, qty, total_pence: total, mods, notes: notes || '' });
// The basket being rung up (and, in the pay screen, the total after any loyalty reward)
function displayBasket() {
  if (state.amend) return; // changing an order already paid for: nothing for the customer to check
  if (!state.basket.length) { if (!disp.sticky) display('idle'); return; }
  disp.sticky = false;
  const paying = $('#payDialog')?.open;
  const sub = basketSubtotal();
  display('basket', {
    lines: state.basket.map((l) => displayLine(l.item.name, l.qty, l.unit * l.qty, l.mods.map((m) => m.name), l.notes)),
    subtotal_pence: sub, discount_pence: discountOf(sub) || null,
    reward_pence: paying ? rewardOf() || null : null,
    total_pence: paying ? payTotal() : basketTotal(),
  });
}
// An order that's been saved and is waiting for (part of) its payment
function displayOrder(view, order, extra = {}) {
  disp.sticky = true;
  display(view, {
    lines: liveLines(order).map((l) => displayLine(l.name, l.quantity, l.line_total_pence, (l.modifiers || []).map((m) => m.name), l.notes)),
    subtotal_pence: order.subtotal_pence ?? null, discount_pence: order.discount_pence || null, reward_pence: order.loyalty_reward_pence || null,
    total_pence: order.total_pence, order_id: order.id, order_number: order.number, customer_name: order.customer_name || '', ...extra,
  });
}

async function loadMenu() {
  state.menu = await api('api/menu');
  await loadPopular(false);
  // Open on Popular once there's enough history to be useful
  if (state.catId == null) state.catId = state.popular.length >= 4 ? 'popular' : state.menu.categories[0]?.id ?? null;
  if (state.catId !== 'popular' && state.catId !== 'search' && !state.menu.categories.some((c) => c.id === state.catId)) state.catId = state.menu.categories[0]?.id ?? null;
  renderCats(); renderItems();
}
// Most ordered items, refreshed shortly after each new order
async function loadPopular(render = true) {
  try { state.popular = await api('api/popular'); } catch { state.popular = []; }
  if (render && state.catId === 'popular') renderItems();
}
let popularTimer;
const refreshPopular = () => { clearTimeout(popularTimer); popularTimer = setTimeout(loadPopular, 1500); };

async function loadOrders() {
  state.orders = await api('api/orders?upcoming=1'); // today's, plus any scheduled for later days
  renderOrders();
}

// ---------- Live updates (the kitchen display will listen to the same feed) ----------
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, "")}ws`);
  ws.onopen = () => { $('#conn').classList.add('on'); loadOrders(); };
  ws.onclose = () => { $('#conn').classList.remove('on'); setTimeout(connect, 2000); };
  ws.onmessage = (e) => {
    const { type, data } = JSON.parse(e.data);
    if (type === 'menu.updated') { state.menu = data; renderCats(); renderItems(); }
    if (type === 'kds.staff') { state.staff = data; renderWho(); renderOrders(); }
    if (type === 'tables.updated') { state.tables = data; if ($('#floorDialog').open && !floor.edit) renderFloor(); }
    if (type === 'cash.updated' && $('#cashDialog').open && !Object.keys(cash.counts).length) loadCash().catch(() => {});
    if (type === 'phone.transfer') toast(`Phone: a caller is being put through to you${data?.reason ? ` (${String(data.reason).replace(/_/g, ' ')})` : ''}${data?.summary ? `: ${data.summary}` : ''}`);
    if (type === 'phone.alert') { toast(`URGENT from the phone: ${data?.summary || ''}`); loadPhoneDesk().catch(() => {}); }
    if (type === 'phone.transcript') addTranscript(data);
    if (type === 'printer.problem') { toast(data.message, 8000); if ($('#printerDialog').open) loadPrinter().catch(() => {}); }
    if ((type === 'printer.job' || type === 'printer.status') && $('#printerDialog').open) loadPrinter().catch(() => {});
    if (type === 'phone.callback' || type === 'phone.call') loadPhoneDesk().then(() => { if ($('#phoneDialog').open && phoneDesk.tab === 'today') renderPhoneDesk(); }).catch(() => {});
    if (type === 'booking.alert') toast(data?.kind === 'cancelled'
      ? `Booking cancelled online: ${data.booking.customer_name}, ${data.booking.party_size} at ${data.booking.time} on ${niceDate(data.booking.date)}`
      : `New online booking: ${data.booking.customer_name}, ${data.booking.party_size} at ${data.booking.time} on ${niceDate(data.booking.date)}${data.booking.allergy_notes ? `. Allergies: ${data.booking.allergy_notes}` : ''}`);
    if (type === 'bookings.updated' && $('#phoneDialog').open) Promise.all([loadBookings(), loadPhoneDesk()]).then(renderPhoneDesk).catch(() => {});
    if (type === 'settings.updated') { state.deliveriesEnabled = data.deliveries_enabled; readPhoneSettings(data); renderBasket(); }
    if (type === 'order.created' || (type === 'order.updated' && data.status === 'cancelled')) refreshPopular();
    if (type === 'popular.reset') { state.popular = []; loadPopular(true); }
    if (type === 'order.created' || type === 'order.updated') {
      const i = state.orders.findIndex((o) => o.id === data.id);
      if (i >= 0) state.orders[i] = data; else state.orders.unshift(data);
      renderOrders(); renderBasket();
    }
  };
}

// ---------- Menu ----------
function renderCats() {
  if (catDrag?.active) { catDrag.stale = true; return; } // don't redraw under a finger that's dragging
  $('#cats').innerHTML = `<button data-cat="search" class="search ${state.catId === 'search' ? 'on' : ''}">🔍 Search</button><button data-cat="popular" class="popular ${state.catId === 'popular' ? 'on' : ''}">★ Popular</button>` + state.menu.categories.map((c) =>
    `<button data-cat="${c.id}" class="${c.id === state.catId ? 'on' : ''}" style="--c:${esc(c.colour || '')}">${esc(c.name)}</button>`).join('');
}
const POPULAR_SHOWN = 20;
function popularCat() {
  const byId = new Map(state.menu.categories.flatMap((c) => c.items.map((i) => [i.id, { ...i, colour: c.colour }])));
  const items = state.popular.map((p) => byId.get(p.item_id) && { ...byId.get(p.item_id), ordered: p.count }).filter(Boolean).slice(0, POPULAR_SHOWN);
  return { id: 'popular', name: 'Popular', items };
}
// ---------- Search ----------
// Type part of a name ("bac sand" finds Bacon Sandwich). With nothing typed it shows the items picked from search
// lately, newest first, kept on this till.
const RECENT_KEY = 'scran.recentSearch';
const RECENT_MAX = 12;
const search = { q: '', recent: (() => { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } })() };
const allItems = () => state.menu.categories.flatMap((c) => c.items.map((i) => ({ ...i, colour: c.colour, category: c.name })));
function searchCat() {
  const words = search.q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    const byId = new Map(allItems().map((i) => [i.id, i]));
    return { id: 'search', items: search.recent.map((id) => byId.get(id)).filter(Boolean), recent: true };
  }
  const score = (i) => {
    const name = i.name.toLowerCase(), hay = name + ' ' + i.category.toLowerCase();
    if (!words.every((w) => hay.includes(w))) return -1;
    const nameWords = name.split(/\s+/);
    // Whole name starts with it, then a word in the name starts with each typed word, then anywhere
    return (name.startsWith(words[0]) ? 4 : 0) + words.filter((w) => nameWords.some((n) => n.startsWith(w))).length * 2 + words.filter((w) => name.includes(w)).length;
  };
  const items = allItems().map((i) => [score(i), i]).filter(([n]) => n >= 0).sort((a, b) => b[0] - a[0] || a[1].name.length - b[1].name.length || a[1].name.localeCompare(b[1].name)).map(([, i]) => i);
  return { id: 'search', items };
}
function rememberSearch(item) {
  search.recent = [item.id, ...search.recent.filter((id) => id !== item.id)].slice(0, RECENT_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(search.recent)); } catch { /* private mode */ }
}
function renderSearch() {
  if (!$('#itemSearch')) {
    $('#items').innerHTML = `<div class="search-bar"><input id="itemSearch" type="search" placeholder="Search the menu, e.g. bacon" autocomplete="off" enterkeyhint="search" value="${esc(search.q)}"><button type="button" class="ghost" id="searchClear" aria-label="Clear search">✕</button></div><div class="search-results" id="searchResults"></div>`;
  }
  const cat = searchCat();
  const tile = (i) => `<button class="item ${i.sold_out ? 'out' : ''}" data-item="${i.id}" style="--c:${esc(i.colour || '')}"><span class="name">${esc(i.name)}</span><span class="p">${gbp(i.price_pence)}<small class="cat-tag">${esc(i.category)}</small></span></button>`;
  $('#searchResults').innerHTML = cat.recent
    ? (cat.items.length ? `<p class="meta search-head">Recently searched for${search.recent.length ? ' <button type="button" class="link" id="searchForget">Clear</button>' : ''}</p>${cat.items.map(tile).join('')}` : '<p class="meta search-head">Type to find any item on the menu. Items you pick from a search show here next time.</p>')
    : (cat.items.length ? cat.items.map(tile).join('') : `<p class="meta search-head">Nothing on the menu matches “${esc(search.q)}”.</p>`);
}
$('#items').addEventListener('input', (e) => { if (e.target.id === 'itemSearch') { search.q = e.target.value; renderSearch(); } });
$('#items').addEventListener('keydown', (e) => {
  // Enter adds the top result, like tapping it
  if (e.target.id === 'itemSearch' && e.key === 'Enter') { const first = $('#searchResults [data-item]'); if (first && search.q.trim()) first.click(); }
});

function currentCat() { return state.catId === 'search' ? searchCat() : state.catId === 'popular' ? popularCat() : state.menu.categories.find((c) => c.id === state.catId); }
function renderItems() {
  if (itemHold?.active) return; // don't redraw under a finger that's dragging (it redraws on letting go)
  $('#items').classList.toggle('searching', state.catId === 'search');
  if (state.catId === 'search') return renderSearch();
  const cat = currentCat();
  const popular = cat?.id === 'popular';
  const tile = (i, n) => `<button class="item ${i.sold_out ? 'out' : ''} ${!popular && i.subgroup ? 'in-sub' : ''}" data-item="${i.id}" data-sub="${popular ? '' : esc(i.subgroup || '')}" style="--c:${esc(i.colour || cat.colour || '')}">${popular ? `<span class="rank" title="Ordered ${i.ordered} in the last 4 weeks">${n + 1}</span>` : ''}<span class="name">${esc(i.name)}</span><span class="p">${gbp(i.price_pence)}${i.stock_count != null && !i.sold_out ? `<small class="left ${i.stock_count <= 3 ? 'low' : ''}">${i.stock_count} left</small>` : ''}</span></button>`;
  let body;
  if (popular) body = (cat?.items || []).map(tile).join('');
  else {
    // Loose items first, then each subcategory (e.g. Fizzy drinks) as a title header with its items underneath.
    // Tap a header to open or close it; they start closed.
    body = (cat?.items || []).filter((i) => !i.subgroup).map((i) => tile(i)).join('') + CUSTOM_TILE;
    const seen = new Set();
    for (const i of cat?.items || []) {
      if (!i.subgroup || seen.has(i.subgroup)) continue;
      seen.add(i.subgroup);
      const members = cat.items.filter((x) => x.subgroup === i.subgroup), open = openSubs.has(`${cat.id}:${i.subgroup}`);
      const out = members.filter((x) => x.sold_out).length;
      body += `<button type="button" class="sub-head ${open ? 'open' : ''}" data-group="${esc(i.subgroup)}" style="--c:${esc(cat.colour || '')}" aria-expanded="${open}"><b class="chev">${open ? '▾' : '▸'}</b><span class="name">${esc(i.subgroup)}</span><span class="muted">${members.length}${out ? ` · ${out} sold out` : ''}</span></button>`;
      if (open) body += members.map(tile).join('');
    }
  }
  $('#items').innerHTML = (popular && !cat.items.length ? '<p class="meta popular-empty">Popular fills in by itself as orders come in: the most ordered item goes first.</p>' : '')
    + body;
}
const CUSTOM_TILE = '<button class="item custom" data-custom><span class="name">+ Custom item</span><span class="p">any price</span></button>';
const openSubs = new Set(); // "categoryId:Fizzy drinks" for each subcategory that's open
// ---------- Reorder categories: press and hold, then drag ----------
// Holding a category for a moment picks it up; drag it up or down and let go. The order is saved for every till.
// Search and Popular always stay at the top. A quick swipe still scrolls the list as normal.
let catDrag = null; // { btn, startY, timer, active, moved, stale }
let suppressCatClick = false;
const HOLD_MS = 350;
$('#cats').addEventListener('pointerdown', (e) => {
  suppressCatClick = false;
  const btn = e.target.closest('[data-cat]');
  if (!btn || !/^\d+$/.test(btn.dataset.cat) || e.button > 0) return;
  catDrag = { btn, startY: e.clientY, active: false, moved: false, stale: false, pointerId: e.pointerId };
  catDrag.timer = setTimeout(() => {
    if (!catDrag) return;
    catDrag.active = true;
    btn.classList.add('dragging'); $('#cats').classList.add('reordering');
    try { btn.setPointerCapture(catDrag.pointerId); } catch { /* already released */ }
    navigator.vibrate?.(15);
  }, HOLD_MS);
});
// Moves and the release are watched on the whole window: moving the button in the list loses its pointer capture
window.addEventListener('pointermove', (e) => {
  if (!catDrag) return;
  if (!catDrag.active) { if (Math.abs(e.clientY - catDrag.startY) > 8) { clearTimeout(catDrag.timer); catDrag = null; } return; } // a scroll
  e.preventDefault();
  const list = $('#cats');
  const others = [...list.querySelectorAll('[data-cat]')].filter((b) => b !== catDrag.btn && /^\d+$/.test(b.dataset.cat));
  const before = others.find((b) => { const r = b.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
  if (before) { if (catDrag.btn.nextElementSibling !== before) { list.insertBefore(catDrag.btn, before); catDrag.moved = true; } }
  else if (list.lastElementChild !== catDrag.btn) { list.appendChild(catDrag.btn); catDrag.moved = true; }
  // Scroll the list when dragging near its top or bottom edge
  const r = list.getBoundingClientRect();
  if (e.clientY < r.top + 40) list.scrollTop -= 12; else if (e.clientY > r.bottom - 40) list.scrollTop += 12;
});
// Stop the page scrolling under a finger that's dragging (iPad ignores touch-action once a touch has started)
window.addEventListener('touchmove', (e) => { if (catDrag?.active) e.preventDefault(); }, { passive: false });
async function endCatDrag() {
  if (!catDrag) return;
  clearTimeout(catDrag.timer);
  const { active, moved, btn, stale } = catDrag;
  catDrag = null;
  if (!active) return;
  btn.classList.remove('dragging'); $('#cats').classList.remove('reordering');
  suppressCatClick = true; // letting go isn't a tap (cleared by the next press)
  if (!moved) { if (stale) renderCats(); return; }
  const ids = [...$('#cats').querySelectorAll('[data-cat]')].map((b) => b.dataset.cat).filter((c) => /^\d+$/.test(c)).map(Number);
  const byId = new Map(state.menu.categories.map((c) => [c.id, c]));
  state.menu = { ...state.menu, categories: ids.map((id) => byId.get(id)).filter(Boolean) };
  renderCats();
  try { state.menu = await api('api/categories/order', { method: 'PUT', body: JSON.stringify({ ids }) }); renderCats(); }
  catch (err) { console.error(err); state.menu = await api('api/menu').catch(() => state.menu); renderCats(); }
}
window.addEventListener('pointerup', endCatDrag);
window.addEventListener('pointercancel', endCatDrag);
$('#cats').addEventListener('contextmenu', (e) => { if (e.target.closest('[data-cat]')) e.preventDefault(); }); // no long-press menu

$('#cats').addEventListener('click', (e) => {
  if (suppressCatClick) return;
  const b = e.target.closest('[data-cat]'); if (!b) return;
  const was = state.catId;
  state.catId = ['popular', 'search'].includes(b.dataset.cat) ? b.dataset.cat : Number(b.dataset.cat); renderCats(); renderItems();
  if (state.catId === 'search') { const box = $('#itemSearch'); if (was === 'search') { search.q = ''; box.value = ''; renderSearch(); } box.focus(); }
});
$('#items').addEventListener('click', (e) => {
  if (e.target.id === 'searchClear') { search.q = ''; $('#itemSearch').value = ''; renderSearch(); $('#itemSearch').focus(); return; }
  if (e.target.id === 'searchForget') { search.recent = []; try { localStorage.removeItem(RECENT_KEY); } catch { /* ignore */ } renderSearch(); return; }
  if (e.target.closest('[data-custom]') && !state.soldOutMode) { openCustom(); return; }
  const g = e.target.closest('[data-group]');
  if (g) { const k = `${state.catId}:${g.dataset.group}`; openSubs.has(k) ? openSubs.delete(k) : openSubs.add(k); renderItems(); return; }
  const b = e.target.closest('[data-item]'); if (!b) return;
  const item = currentCat().items.find((i) => i.id === Number(b.dataset.item));
  if (state.soldOutMode) {
    api(`api/items/${item.id}`, { method: 'PATCH', body: JSON.stringify({ sold_out: !item.sold_out }) })
      .then((menu) => { state.menu = menu; renderItems(); }).catch((err) => console.error(err));
    return;
  }
  if (item.sold_out) return;
  if (state.catId === 'search') {
    rememberSearch(item);
    // Ready for the next search, unless an options sheet is about to open
    if (search.q) { search.q = ''; $('#itemSearch').value = ''; renderSearch(); }
  }
  // Items with no options, or only optional ones, go straight in; tap the basket line to edit later
  if (item.modifier_groups.length === 0) addToBasket(item, [], 1, '');
  else openMods(item);
});

$('#deliveryToggle').onclick = async () => {
  try {
    const st = await api('api/settings', { method: 'PATCH', body: JSON.stringify({ deliveries_enabled: !state.deliveriesEnabled }) });
    state.deliveriesEnabled = st.deliveries_enabled; renderBasket();
  } catch (err) { console.error(err); }
};

// Phone line: on/off, and extra minutes the kitchen wants added to the waits the phone agent quotes
const DELAY_STEPS = [0, 5, 10, 15, 20, 30];
function readPhoneSettings(s) {
  state.phone = { ...(state.phone || {}), ...s };
  if (typeof s.phone_orders_enabled === 'boolean') state.phoneOrders = s.phone_orders_enabled;
  if (Number.isInteger(s.kitchen_delay_minutes)) state.kitchenDelay = s.kitchen_delay_minutes;
  const p = state.phone;
  const label = !p.phone_agent_enabled ? 'Off' : p.phone_sandbox ? 'Test' : 'On';
  $('#phoneToggle').classList.toggle('off', !p.phone_agent_enabled);
  $('#phoneToggle').querySelector('b').textContent = label;
  $('#delayBtn').classList.toggle('on', state.kitchenDelay > 0);
  $('#delayBtn').innerHTML = `Delay: <b>${state.kitchenDelay ? `+${state.kitchenDelay} min` : 'none'}</b>`;
  if ($('#phoneDialog').open && phoneDesk.tab !== 'answers' && phoneDesk.tab !== 'prompts') renderPhoneDesk();
}
async function patchSettings(patch) {
  try { readPhoneSettings(await api('api/settings', { method: 'PATCH', body: JSON.stringify(patch) })); return true; } catch (err) { showPhoneError(err.message); return false; }
}

// ---------- Phone desk ----------
const phoneDesk = { tab: 'today', data: null, bookingsDate: null, bookings: [], day: null };
const PHONE_CAPS = [['bookings', 'Table bookings'], ['transfers', 'Put callers through to staff'], ['callbacks', 'Take callback requests'],
  ['feedback', 'Take feedback and complaints'], ['cafe_info', 'Answer café questions'], ['slam_info', 'Answer Scran Slam questions'], ['payment_links', 'Text payment links (not built yet)']];
const CAFE_TOPICS = ['location', 'parking', 'accessibility', 'facilities', 'table_reservations', 'walk_ins', 'dogs', 'children', 'dietary_options', 'gift_cards', 'events', 'general'];
const SLAM_TOPICS = ['booking_requirements', 'price', 'challenge_contents', 'challenge_rules', 'time_limit', 'prizes', 'eligibility', 'age_restrictions', 'leaderboard', 'current_record', 'filming', 'championship', 'availability', 'general'];
const DAYS = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];
const topicLabel = (t) => t.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
// A second tap within 5 seconds confirms a button that can't be undone (block, end call, put through).
// The browser's own confirm box doesn't show on every till, so the button itself asks.
const armed = { key: null, until: 0 };
const isArmed = (key) => armed.key === key && Date.now() < armed.until;
function armOrGo(b, key, label) {
  if (isArmed(key)) { armed.key = null; return true; }
  const was = b.textContent; armed.key = key; armed.until = Date.now() + 5000;
  b.textContent = label; b.classList.add('armed');
  setTimeout(() => { if (!isArmed(key) && b.isConnected && b.textContent === label) { b.textContent = was; b.classList.remove('armed'); } }, 5100);
  return false;
}
const localDate = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(d);
const niceDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const niceTime = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
function showPhoneError(msg) { const e = $('#phoneError'); if (!e) return; e.textContent = msg || ''; e.hidden = !msg; }

async function loadPhoneDesk() {
  phoneDesk.data = await api('api/phone-admin');
  if (!phoneDesk.spend || Date.now() - phoneDesk.spendAt > 5 * 60000) { phoneDesk.spendAt = Date.now(); loadSpend(); }
  const open = phoneDesk.data.callbacks.filter((c) => c.status === 'open').length + phoneDesk.data.feedback.filter((f) => f.status === 'open' && f.priority === 'urgent').length;
  $('#phoneBadge').hidden = !open; $('#phoneBadge').textContent = open;
  // Calls on the line now: the Phone button goes red with the number of calls
  const live = phoneDesk.data.calls.filter((c) => c.status?.live).length;
  $('#phoneToggle').classList.toggle('live', live > 0);
  $('#phoneLive').hidden = !live; $('#phoneLive').textContent = `📞 ${live}`;
  $('#phoneToggle').title = live ? `${live} call${live > 1 ? 's' : ''} on the line now` : 'Phone line: switches, bookings, callbacks';
}
// Keep the Phone button's live-call count right even when nobody opens the phone screen
loadPhoneDesk().catch(() => {});
setInterval(() => { if (!document.hidden) loadPhoneDesk().catch(() => {}); }, 15000);
async function loadBookings() {
  phoneDesk.bookingsDate ||= localDate();
  phoneDesk.day = await api(`api/phone-admin/bookings?date=${phoneDesk.bookingsDate}`);
  phoneDesk.bookings = phoneDesk.day.bookings;
}

// The phone line's real bill this month (only when the server has OPENAI_ADMIN_KEY)
// The phone line's real bill this month, in pounds, added to the 24-hour line (staff don't need to know who the supplier is)
function spendText(s) {
  return s?.available && s.month_gbp != null ? ` · this month £${s.month_gbp.toFixed(2)}` : '';
}
async function loadSpend() {
  try { phoneDesk.spend = await api('api/phone-admin/openai-spend'); const el = document.getElementById('monthSpend'); if (el) el.textContent = spendText(phoneDesk.spend); } catch { /* leave it */ }
}
// What a call cost: the real figure once it has ended, otherwise its length at the estimated rate per minute (~)
function callCost(c, live) {
  if (c.cost_pence != null) return ` <span class="call-cost" title="What this call cost">${pennies(c.cost_pence)}</span>`;
  if (live || !c.ended_at) return '';
  const est = ((new Date(c.ended_at) - new Date(c.started_at)) / 60000) * (state.phone?.phone_cost_per_minute_pence ?? 5);
  return ` <span class="call-cost" title="Estimated from the call's length">~${pennies(Math.max(0, est))}</span>`;
}
const pennies = (p) => (p == null ? '' : p < 100 ? `${p < 10 ? p.toFixed(1) : Math.round(p)}p` : `£${(p / 100).toFixed(2)}`);

// Call length as 4:05 (or 1:02:10 for anything over an hour)
function callLength(ms) {
  const t = Math.max(0, Math.round(ms / 1000)); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
function callDuration(c, live) {
  if (live) return `<span class="call-len" data-since="${esc(c.started_at)}">${callLength(Date.now() - new Date(c.started_at))}</span>`;
  if (!c.ended_at) return '';
  return `<span class="call-len">${callLength(new Date(c.ended_at) - new Date(c.started_at))}</span>`;
}
// Live calls count up every second
setInterval(() => { document.querySelectorAll('.call-len[data-since]').forEach((el) => { el.textContent = callLength(Date.now() - new Date(el.dataset.since)); }); }, 1000);

const blockedSet = () => new Set((phoneDesk.data?.blocked || []).map((b) => b.number));

// One card per call: when, who, what it came to (✓ sorted / ! not sorted / LIVE), tap for the conversation
phoneDesk.openCalls = new Set();
function callCard(c) {
  const st = c.status || {};
  const pill = st.live ? '<span class="call-pill live">● LIVE</span>'
    : `<span class="call-pill ${st.complete ? 'ok' : 'warn'}">${st.complete ? '✓' : '!'} ${esc(st.label || '')}</span>`;
  const open = st.live || phoneDesk.openCalls.has(c.call_id);
  if (st.live) phoneDesk.openCalls.add(c.call_id);
  return `<div class="call-card${st.live ? ' live' : ''}" data-call="${esc(c.call_id)}">
    <button type="button" class="call-head" data-call-toggle="${esc(c.call_id)}">
      <span><b>${niceTime(c.started_at)}</b> ${esc(c.caller ? ukPhone(c.caller) : 'Withheld number')}${c.sandbox ? ' <small class="muted">test</small>' : ''} ${callDuration(c, st.live)}${callCost(c, st.live)}</span>${pill}
    </button>
    ${st.live ? `<div class="call-acts"><button type="button" class="call-send${isArmed(`send:${c.call_id}`) ? ' armed' : ''}" data-send-staff="${esc(c.call_id)}">${isArmed(`send:${c.call_id}`) ? 'Tap again to put through' : '📞 Send to Scran phone'}</button><button type="button" class="call-end${isArmed(`end:${c.call_id}`) ? ' armed' : ''}" data-end-call="${esc(c.call_id)}">${isArmed(`end:${c.call_id}`) ? 'Tap again to end' : '✕ End call'}</button></div>` : ''}
    ${c.summary ? `<small class="call-sum">${esc(c.summary)}</small>` : ''}
    ${!st.live && c.caller ? `<div class="call-block">${blockedSet().has(c.caller)
      ? `<span class="muted">Blocked</span> <button type="button" class="ghost" data-unblock-number="${esc(c.caller)}">Unblock</button>`
      : `<button type="button" class="ghost${isArmed(`block:${c.caller}`) ? ' armed' : ''}" data-block-number="${esc(c.caller)}" data-block-call="${esc(c.call_id)}">${isArmed(`block:${c.caller}`) ? `Tap again to block ${esc(ukPhone(c.caller))}` : 'Block number'}</button>`}</div>` : ''}
    <div class="call-transcript" ${open ? '' : 'hidden'}>${c.transcript_lines || st.live ? '<p class="muted">Loading…</p>' : '<p class="muted">No transcript: they are deleted 2 hours after the call.</p>'}</div>
  </div>`;
}
function transcriptHtml(lines) {
  return lines.map((l) => `<p class="tline ${l.who}" data-line="${l.id}"><b>${l.who === 'ai' ? 'Scran' : 'Caller'}</b> <span>${esc(l.text)}</span></p>`).join('') || '<p class="muted">Nothing said yet.</p>';
}
async function loadTranscript(id) {
  const box = document.querySelector(`.call-card[data-call="${CSS.escape(id)}"] .call-transcript`);
  if (!box) return;
  try { const { lines } = await api(`api/phone-admin/calls/${encodeURIComponent(id)}/transcript`); box.innerHTML = transcriptHtml(lines); box.scrollTop = box.scrollHeight; } catch { /* stays as it was */ }
}
function addTranscript({ call_id, line_id, who, delta }) {
  const box = document.querySelector(`.call-card[data-call="${CSS.escape(call_id)}"] .call-transcript`);
  if (!box || box.hidden) return;
  let line = box.querySelector(`[data-line="${line_id}"] span`);
  if (!line) {
    box.querySelector('p.muted')?.remove();
    box.insertAdjacentHTML('beforeend', transcriptHtml([{ id: line_id, who, text: '' }]));
    line = box.querySelector(`[data-line="${line_id}"] span`);
  }
  line.textContent += delta; box.scrollTop = box.scrollHeight;
}

function renderPhoneDesk() {
  const p = state.phone || {}; const d = phoneDesk.data; const body = $('#phoneBody');
  const sw = (key, label, on, hint = '') => `<label class="phone-switch"><input type="checkbox" data-set="${key}" ${on ? 'checked' : ''}><span><b>${esc(label)}</b>${hint ? `<small>${esc(hint)}</small>` : ''}</span></label>`;
  if (phoneDesk.tab === 'today') {
    if (!d) { body.innerHTML = '<p class="muted">Loading…</p>'; return; }
    const today = localDate();
    const bookings = d.bookings.filter((b) => b.date === today);
    const urgent = d.feedback.filter((f) => f.status === 'open' && f.priority === 'urgent');
    body.innerHTML = `
      <div class="phone-quick">
        ${sw('phone_agent_enabled', 'Answer the phone', p.phone_agent_enabled, 'The AI answers calls. Off = callers hear busy.')}
        ${sw('phone_sandbox', 'Test mode', p.phone_sandbox, 'Nothing real is ordered or booked')}
        ${sw('phone_orders_enabled', 'Take phone orders', p.phone_orders_enabled)}
        ${sw('ignore_opening_hours', 'Ignore opening hours', p.ignore_opening_hours, 'For testing: take orders even when closed')}
        ${sw('deliveries_enabled', 'Deliveries', p.deliveries_enabled)}
      </div>
      ${urgent.length ? `<h3 class="phone-h urgent">Urgent</h3>${urgent.map((f) => `<div class="phone-row urgent"><div><b>${esc(topicLabel(f.feedback_type))}</b> ${esc(f.summary)}<small>${esc(f.customer_name || 'No name')} ${esc(ukPhone(f.customer_phone))} · ${niceTime(f.created_at)}</small></div><button type="button" class="ghost" data-fb-done="${f.id}">Dealt with</button></div>`).join('')}` : ''}
      <h3 class="phone-h">Calls</h3>
      ${d.usage ? `<div class="phone-usage${d.usage.spend_cap_pence && d.usage.spend_pence >= d.usage.spend_cap_pence ? ' over' : ''}"><span class="muted">Last 24 hours: ${d.usage.calls}${d.usage.calls_cap ? ` of ${d.usage.calls_cap}` : ''} calls · ${d.usage.minutes} min · £${(d.usage.spend_pence / 100).toFixed(2)}${d.usage.spend_cap_pence ? ` of £${(d.usage.spend_cap_pence / 100).toFixed(2)} cap` : ''}<span id="monthSpend">${spendText(phoneDesk.spend)}</span></span>
        ${d.usage.spend_cap_pence ? '<button type="button" class="ghost" data-cap-plus="1000">+£10 to cap</button>' : ''}</div>` : ''}
      ${d.calls.slice(0, 15).map(callCard).join('') || '<p class="muted">No calls yet.</p>'}
      <h3 class="phone-h">Ring back</h3>
      ${d.callbacks.filter((c) => c.status === 'open').map((c) => `<div class="phone-row${c.reason === 'confirm_order' ? ' urgent' : ''}"><div><b>${esc(c.customer_name)}</b> <a href="tel:${esc(c.customer_phone)}">${esc(ukPhone(c.customer_phone))}</a> · ${esc(topicLabel(c.reason))}<small>${esc(c.summary || '')}${c.preferred_time ? ` · prefers ${esc(c.preferred_time)}` : ''} · ${niceTime(c.created_at)}</small></div><button type="button" class="ghost" data-cb-done="${c.id}">Done</button></div>`).join('') || '<p class="muted">Nobody to ring back.</p>'}
      <h3 class="phone-h">Booked in today</h3>
      ${bookings.map(bookingRow).join('') || '<p class="muted">No bookings today.</p>'}
      ${d.feedback.filter((f) => f.priority !== 'urgent' && f.status === 'open').length ? `<h3 class="phone-h">Feedback</h3>${d.feedback.filter((f) => f.priority !== 'urgent' && f.status === 'open').map((f) => `<div class="phone-row"><div><b>${esc(topicLabel(f.feedback_type))}</b> ${esc(f.summary)}<small>${esc(f.customer_name || 'No name')} · ${niceTime(f.created_at)}</small></div><button type="button" class="ghost" data-fb-done="${f.id}">Read</button></div>`).join('')}` : ''}
      <details class="phone-diag"${(d.line_log || []).slice(0, 3).some((l) => !l.ok) ? ' open' : ''}><summary>Phone line diagnostics</summary>
        ${d.line ? `<p class="muted">Server: OpenAI key ${d.line.api_key ? '✓' : '<b>missing</b>'} · webhook secret ${d.line.webhook_secret ? '✓' : '<b>missing</b>'} · ${esc(d.line.voice)} · ${esc(d.line.model)}</p>` : ''}
        ${(d.line_log || []).slice(0, 6).map((l) => `<div class="phone-row${l.ok ? '' : ' urgent'}"><div><b>${niceTime(l.at)}</b> ${esc(l.step)}${l.detail ? `<small>${esc(l.detail)}</small>` : ''}</div></div>`).join('') || '<p class="muted">No calls have reached the till yet. If you have rung, the call is not getting from OpenAI to the till: check the webhook URL in OpenAI.</p>'}
      </details>`;
    for (const id of phoneDesk.openCalls) loadTranscript(id);
  } else if (phoneDesk.tab === 'bookings') {
    const day = phoneDesk.day || { blocks: [], slots: [], times: [], tables: 0, closed_dates: [] };
    const closed = day.closed_dates.includes(phoneDesk.bookingsDate) || !day.times.length;
    const live = phoneDesk.bookings.filter((b) => b.status !== 'cancelled');
    body.innerHTML = `
      <div class="phone-datebar"><button type="button" class="ghost" data-bday="-1">‹</button><input type="date" id="bkDate" value="${phoneDesk.bookingsDate}"><button type="button" class="ghost" data-bday="1">›</button>
        <span class="muted">${live.reduce((n, b) => n + b.party_size, 0)} people in ${live.length} ${live.length === 1 ? 'booking' : 'bookings'}${closed ? ' · <b>closed for bookings</b>' : ''}</span></div>
      ${day.slots.length ? `<div class="bk-grid" aria-label="Tables free at each time">${day.slots.map((x) => `<span class="${x.tables_free ? '' : 'full'}"><b>${esc(x.time)}</b>${x.tables_free}/${day.tables}</span>`).join('')}</div>` : ''}
      ${phoneDesk.bookings.map(bookingRow).join('') || '<p class="muted">No bookings this day.</p>'}
      ${day.blocks.length ? `<h3 class="phone-h">Not taking bookings</h3>${day.blocks.map((k) => `<div class="phone-row"><div><b>${k.from_time === '00:00' && k.to_time === '24:00' ? 'All day' : `${esc(k.from_time)} to ${esc(k.to_time)}`}</b>${k.reason ? ` · ${esc(k.reason)}` : ''}</div><button type="button" class="ghost" data-unblock="${k.id}">Reopen</button></div>`).join('')}` : ''}
      <h3 class="phone-h">Add a booking</h3>
      ${day.times.length ? `<form id="bkForm" class="phone-form">
        <select name="time" required>${day.times.map((t) => `<option ${t === '12:00' ? 'selected' : ''}>${t}</option>`).join('')}</select><input name="party_size" type="number" min="1" max="100" required placeholder="People" value="2">
        <input name="customer_name" required placeholder="Name" maxlength="60"><input name="customer_phone" placeholder="Phone" maxlength="30">
        <input name="requirements" placeholder="Allergies, highchair, wheelchair…" maxlength="300"><button type="submit" class="primary">Book</button>
      </form>` : '<p class="muted">No booking times this day (closed, or no opening hours).</p>'}
      <h3 class="phone-h">Stop bookings</h3>
      <form id="blockForm" class="phone-form">
        <input name="from_time" type="time" step="1800" aria-label="From"><input name="to_time" type="time" step="1800" aria-label="To">
        <input name="reason" placeholder="Why (staff only)" maxlength="200"><button type="submit" class="ghost">Block these times</button>
        <button type="button" class="ghost" data-closeday="1">Close the whole day</button>
      </form>
      <p class="muted">Bookings already made stay put: ring them if they need to move. Closing a day also stops the phone line and the website taking bookings for it.</p>`;
  } else if (phoneDesk.tab === 'settings') {
    const caps = p.ai_capabilities || {}; const hrs = p.opening_hours || {};
    body.innerHTML = `
      <h3 class="phone-h">What the phone line can do</h3>
      <div class="phone-quick">${PHONE_CAPS.map(([k, l]) => `<label class="phone-switch"><input type="checkbox" data-cap="${k}" ${caps[k] ? 'checked' : ''}><span><b>${esc(l)}</b></span></label>`).join('')}</div>
      <form id="phoneSetForm" class="phone-grid">
        <label>Staff number to put callers through to<input name="staff_phone_number" value="${esc(p.staff_phone_number || '')}" placeholder="01709 123456"></label>
        <label>Greeting <small class="muted">{good_morning} says Good morning or Good afternoon</small><input name="phone_greeting" value="${esc(!p.phone_greeting || p.phone_greeting === 'Hello, Scran?' ? '{good_morning}, Scran?' : p.phone_greeting)}" placeholder="{good_morning}, Scran?"></label>
        <h3 class="phone-h span">Spending caps <small class="muted">Over the last 24 hours. 0 = no limit. A call over a cap hears busy.</small></h3>
        <label>Calls from one number<input name="phone_cap_calls_per_caller" type="number" min="0" value="${p.phone_cap_calls_per_caller}"></label>
        <label>Calls in total<input name="phone_cap_calls_per_day" type="number" min="0" value="${p.phone_cap_calls_per_day}"></label>
        <label>Calls at the same time<input name="phone_cap_live_calls" type="number" min="0" value="${p.phone_cap_live_calls}"></label>
        <label>Longest call (minutes)<input name="phone_cap_call_minutes" type="number" min="0" value="${p.phone_cap_call_minutes}"></label>
        <label>Spend cap (£)<input name="phone_cap_spend" type="number" min="0" step="0.01" value="${(p.phone_cap_spend_pence / 100).toFixed(2)}"></label>
        <label>Cost per minute, estimate (p)<input name="phone_cost_per_minute_pence" type="number" min="0" value="${p.phone_cost_per_minute_pence}"></label>
        <label class="span">Our own numbers, never capped <small class="muted">Comma separated, for testing. Still one call at a time from each.</small><input name="phone_cap_exempt_numbers" value="${esc(p.phone_cap_exempt_numbers || '')}" placeholder="07700 900123, 01709 123456"></label>
        <label>Most of one item per phone order<input name="phone_max_item_quantity" type="number" min="0" value="${p.phone_max_item_quantity ?? 10}"></label>
        <label>Orders over (£) get a check call<input name="phone_order_check" type="number" min="0" step="0.01" value="${((p.phone_order_check_pence ?? 6000) / 100).toFixed(2)}"></label>
        <label class="phone-switch span"><input type="checkbox" data-set="phone_withheld_to_staff" ${p.phone_withheld_to_staff ? 'checked' : ''}><span><b>Withheld numbers go to the Scran phone</b><small>Instead of the AI. Needs the staff number above.</small></span></label>
        ${(phoneDesk.data?.blocked || []).length ? `<div class="span"><b>Blocked numbers</b>${phoneDesk.data.blocked.map((x) => `<div class="phone-row"><div>${esc(ukPhone(x.number))}<small>since ${niceTime(x.at)}</small></div><button type="button" class="ghost" data-unblock-number="${esc(x.number)}">Unblock</button></div>`).join('')}</div>` : ''}
        <h3 class="phone-h span">Yorkshire voice <small class="muted">One per line. Used from the next call.</small></h3>
        <label>Words and phrases to use<textarea name="phone_words_use" rows="8" maxlength="4000">${esc(p.phone_words_use || '')}</textarea></label>
        <label>Words to avoid<textarea name="phone_words_avoid" rows="8" maxlength="4000">${esc(p.phone_words_avoid || '')}</textarea></label>
        <h3 class="phone-h span">Opening hours <small class="muted">Like 08:00-15:00. Empty = closed.</small></h3>
        ${DAYS.map(([k, l]) => `<label>${l}<input name="h_${k}" value="${esc(hrs[k] || '')}" placeholder="closed"></label>`).join('')}
        <label class="span">Special days <small class="muted">One per line: 2026-12-25 closed, or 2026-12-24 09:00-12:00</small>
          <textarea name="special_hours" rows="3">${esc(Object.entries(p.special_hours || {}).map(([dte, h]) => `${dte} ${h || 'closed'}`).join('\n'))}</textarea></label>
        <h3 class="phone-h span">Table bookings</h3>
        <label>Tables we take bookings for<input name="booking_tables" type="number" min="1" value="${p.booking_tables}"></label>
        <label>Seats at each table<input name="booking_table_seats" type="number" min="1" value="${p.booking_table_seats}"></label>
        <label>Biggest party the phone and website book<input name="booking_max_party" type="number" min="1" value="${p.booking_max_party}"></label>
        <label>A booking lasts (minutes)<input name="booking_duration_minutes" type="number" min="15" value="${p.booking_duration_minutes}"></label>
        <label>Times every (minutes)<input name="booking_slot_minutes" type="number" min="5" value="${p.booking_slot_minutes}"></label>
        <label>Last booking, minutes before close<input name="booking_last_minutes" type="number" min="0" value="${p.booking_last_minutes}"></label>
        <label>Book up to (days ahead)<input name="booking_days_ahead" type="number" min="0" value="${p.booking_days_ahead}"></label>
        <h3 class="phone-h span">Orders and delivery</h3>
        <label>Shortest wait quoted (minutes)<input name="phone_min_wait_minutes" type="number" min="0" value="${p.phone_min_wait_minutes}"></label>
        <label>Extra minutes per order in the kitchen<input name="phone_minutes_per_queued_order" type="number" min="0" value="${p.phone_minutes_per_queued_order}"></label>
        <label>Delivery travel time (minutes)<input name="delivery_extra_minutes" type="number" min="0" value="${p.delivery_extra_minutes}"></label>
        <label>Delivery postcodes<input name="delivery_postcodes" value="${esc(p.delivery_postcodes || '')}" placeholder="S65, S60 3"></label>
        <label>Delivery charge (£)<input name="delivery_charge" inputmode="decimal" value="${((p.delivery_charge_pence || 0) / 100).toFixed(2)}"></label>
        <label>Delivery minimum (£)<input name="delivery_min" inputmode="decimal" value="${((p.delivery_min_spend_pence || 0) / 100).toFixed(2)}"></label>
        <footer class="span"><button type="submit" class="primary">Save settings</button></footer>
      </form>`;
  } else if (phoneDesk.tab === 'answers') {
    const area = (group, t, v) => `<label>${esc(topicLabel(t))}<textarea data-${group}="${t}" rows="2" placeholder="Not set: the phone offers staff instead">${esc(v || '')}</textarea></label>`;
    body.innerHTML = `<p class="muted">What the phone line may tell callers. Leave one empty and it says it'll get someone to help instead of guessing. Opening hours and payment come from Settings.</p>
      <form id="answersForm" class="phone-grid one">
        <h3 class="phone-h">Café</h3>${CAFE_TOPICS.map((t) => area('cafe', t, p.cafe_info?.[t])).join('')}
        <h3 class="phone-h">Scran Slam</h3>${SLAM_TOPICS.map((t) => area('slam', t, p.slam_info?.[t])).join('')}
        <footer><button type="submit" class="primary">Save answers</button></footer></form>`;
  } else {
    body.innerHTML = `<p class="muted">Leave a prompt empty to use the built-in one. Changes apply from the next call.</p>
      <form id="promptsForm" class="phone-grid one">
        <label>Voice (how it speaks; {greeting} is replaced by the greeting)<textarea name="phone_voice_prompt" rows="8">${esc(p.phone_voice_prompt || '')}</textarea></label>
        <label>Backend (how it handles orders, bookings and questions)<textarea name="phone_backend_prompt" rows="14">${esc(p.phone_backend_prompt || '')}</textarea></label>
        <footer><button type="submit" class="primary">Save prompts</button></footer></form>`;
  }
}

const BOOKED_BY = { online: 'booked online', ai_telephone: 'booked by phone', till: 'booked on the till' };
function bookingRow(b) {
  const st = { confirmed: '', arrived: 'Arrived', no_show: 'No show', cancelled: b.cancelled_by === 'guest' ? 'Cancelled by guest' : 'Cancelled' }[b.status];
  const tables = b.tables?.length ? ` · table${b.tables.length > 1 ? 's' : ''} ${b.tables.join(' + ')}` : '';
  return `<div class="phone-row booking ${esc(b.status)}"><div><b>${esc(b.time)}</b> ${esc(b.customer_name)} · ${b.party_size} ${b.party_size === 1 ? 'person' : 'people'}${tables}${b.slam_count ? ` · ${b.slam_count} doing the Slam` : b.purpose && b.purpose !== 'general_visit' ? ` · ${esc(topicLabel(b.purpose))}` : ''}${st ? ` · <i>${st}</i>` : ''}
    ${b.allergy_notes ? `<small class="bk-allergy">Allergies: ${esc(b.allergy_notes)}</small>` : ''}
    <small>${esc(b.ref)}${b.date !== localDate() ? ` · ${niceDate(b.date)}` : ''}${b.customer_phone ? ` · ${esc(ukPhone(b.customer_phone))}` : ''}${b.requirements ? ` · ${esc(b.requirements)}` : ''}${b.notes ? ` · ${esc(b.notes)}` : ''}${BOOKED_BY[b.source] ? ` · ${BOOKED_BY[b.source]}` : ''}${b.guest_text && b.guest_text.includes('failed') ? ` · <b>${esc(b.guest_text)}</b>` : ''}</small></div>
    ${b.status === 'confirmed' ? `<span class="phone-acts"><button type="button" class="ghost" data-bk="${b.id}" data-st="arrived">Arrived</button><button type="button" class="ghost" data-bk="${b.id}" data-st="no_show">No show</button><button type="button" class="ghost" data-bk="${b.id}" data-st="cancelled">Cancel</button></span>`
      : `<span class="phone-acts"><button type="button" class="ghost" data-bk="${b.id}" data-st="confirmed">Undo</button></span>`}</div>`;
}

const pence = (v) => Math.round(Number(String(v).replace(/[£,\s]/g, '')) * 100);
async function openPhoneDesk() {
  showPhoneError('');
  $('#phoneDialog').showModal();
  renderPhoneDesk();
  try { await Promise.all([loadPhoneDesk(), loadBookings(), api('api/settings').then((s) => { state.phone = { ...(state.phone || {}), ...s }; })]); renderPhoneDesk(); }
  catch (err) { showPhoneError(err.message); }
}
$('#phoneToggle').onclick = openPhoneDesk;
$('#phoneClose').onclick = () => $('#phoneDialog').close();
$('#phoneTabs').addEventListener('change', async (e) => {
  phoneDesk.tab = e.target.value; showPhoneError(''); renderPhoneDesk();
  if (phoneDesk.tab === 'bookings') { await loadBookings().catch((err) => showPhoneError(err.message)); renderPhoneDesk(); }
});
$('#phoneBody').addEventListener('change', async (e) => {
  const t = e.target;
  if (t.dataset.set) patchSettings({ [t.dataset.set]: t.checked });
  if (t.dataset.cap) patchSettings({ ai_capabilities: { [t.dataset.cap]: t.checked } });
  if (t.id === 'bkDate' && t.value) { phoneDesk.bookingsDate = t.value; await loadBookings().catch((err) => showPhoneError(err.message)); renderPhoneDesk(); }
});
$('#phoneBody').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (b?.dataset.callToggle) { // open or close a call's conversation
    const id = b.dataset.callToggle; const box = b.closest('.call-card').querySelector('.call-transcript');
    box.hidden = !box.hidden;
    if (box.hidden) phoneDesk.openCalls.delete(id); else { phoneDesk.openCalls.add(id); loadTranscript(id); }
    return;
  }
  if (b?.dataset.blockNumber) { // blocked numbers hear busy from now on
    if (!armOrGo(b, `block:${b.dataset.blockNumber}`, `Tap again to block ${ukPhone(b.dataset.blockNumber)}`)) return;
    try { await api('api/phone-admin/blocked', { method: 'POST', body: JSON.stringify({ number: b.dataset.blockNumber, call_id: b.dataset.blockCall }) }); await loadPhoneDesk(); renderPhoneDesk(); toast('Number blocked'); }
    catch (err) { showPhoneError(err.message); }
    return;
  }
  if (b?.dataset.unblockNumber) {
    try { await api(`api/phone-admin/blocked/${encodeURIComponent(b.dataset.unblockNumber)}`, { method: 'DELETE' }); await loadPhoneDesk(); renderPhoneDesk(); toast('Number unblocked'); }
    catch (err) { showPhoneError(err.message); }
    return;
  }
  if (b?.dataset.capPlus) { // raise the daily spending cap by £10
    const cur = state.phone?.phone_cap_spend_pence || 0;
    if (await patchSettings({ phone_cap_spend_pence: cur + Number(b.dataset.capPlus) })) { toast(`Spend cap is now £${((cur + Number(b.dataset.capPlus)) / 100).toFixed(2)}`); await loadPhoneDesk(); renderPhoneDesk(); }
    return;
  }
  if (b?.dataset.endCall) { // staff hang up a live call
    if (!armOrGo(b, `end:${b.dataset.endCall}`, 'Tap again to end')) return;
    showPhoneError(''); b.disabled = true; b.textContent = 'Ending…';
    try { await api(`api/phone-admin/calls/${encodeURIComponent(b.dataset.endCall)}/end`, { method: 'POST' }); b.textContent = '✓ Call ended'; }
    catch (err) { b.disabled = false; b.textContent = '✕ End call'; showPhoneError(err.message); }
    return;
  }
  if (b?.dataset.sendStaff) { // staff take over a live call: the AI puts it straight through to the Scran phone
    if (!armOrGo(b, `send:${b.dataset.sendStaff}`, 'Tap again to put through')) return;
    showPhoneError(''); b.disabled = true; b.textContent = 'Putting through…';
    try { await api(`api/phone-admin/calls/${encodeURIComponent(b.dataset.sendStaff)}/send-to-staff`, { method: 'POST' }); b.textContent = '✓ Ringing the Scran phone'; }
    catch (err) { b.disabled = false; b.textContent = '📞 Send to Scran phone'; showPhoneError(err.message); }
    return;
  }
  if (!b || !(b.dataset.cbDone || b.dataset.fbDone || b.dataset.bk || b.dataset.bday || b.dataset.unblock || b.dataset.closeday)) return; // e.g. a form's submit button
  showPhoneError('');
  try {
    if (b.dataset.cbDone) { await api(`api/phone-admin/callbacks/${b.dataset.cbDone}/done`, { method: 'POST', body: JSON.stringify({ done_by: state.takenBy || null }) }); await loadPhoneDesk(); }
    if (b.dataset.fbDone) { await api(`api/phone-admin/feedback/${b.dataset.fbDone}/done`, { method: 'POST', body: '{}' }); await loadPhoneDesk(); }
    if (b.dataset.bk) { await api(`api/phone-admin/bookings/${b.dataset.bk}`, { method: 'PATCH', body: JSON.stringify({ status: b.dataset.st }) }); await Promise.all([loadBookings(), loadPhoneDesk()]); }
    if (b.dataset.unblock) { await api(`api/phone-admin/blocks/${b.dataset.unblock}`, { method: 'DELETE' }); await loadBookings(); }
    if (b.dataset.closeday) {
      const reason = b.closest('form')?.querySelector('[name=reason]')?.value || '';
      const r = await api('api/phone-admin/blocks', { method: 'POST', body: JSON.stringify({ date: phoneDesk.bookingsDate, reason, created_by: state.takenBy || null }) });
      await loadBookings(); toast(r.bookings_in_place ? `Closed. ${r.bookings_in_place} booking${r.bookings_in_place > 1 ? 's are' : ' is'} still in place: ring them.` : 'Closed for bookings');
    }
    if (b.dataset.bday) {
      const d = new Date(`${phoneDesk.bookingsDate}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + Number(b.dataset.bday));
      phoneDesk.bookingsDate = d.toISOString().slice(0, 10); await loadBookings();
    }
    renderPhoneDesk();
  } catch (err) { showPhoneError(err.message); }
});
$('#phoneBody').addEventListener('submit', async (e) => {
  e.preventDefault(); showPhoneError('');
  const f = new FormData(e.target);
  try {
    if (e.target.id === 'bkForm') {
      await api('api/phone-admin/bookings', { method: 'POST', body: JSON.stringify({ date: phoneDesk.bookingsDate, time: f.get('time'), party_size: Number(f.get('party_size')),
        customer_name: f.get('customer_name'), customer_phone: f.get('customer_phone'), requirements: f.get('requirements') }) });
      await loadBookings(); renderPhoneDesk(); toast('Booked');
    }
    if (e.target.id === 'blockForm') {
      if (!f.get('from_time') || !f.get('to_time')) throw new Error('Pick a from and a to time, or close the whole day');
      const r = await api('api/phone-admin/blocks', { method: 'POST', body: JSON.stringify({ date: phoneDesk.bookingsDate, from_time: f.get('from_time'), to_time: f.get('to_time'), reason: f.get('reason'), created_by: state.takenBy || null }) });
      await loadBookings(); renderPhoneDesk(); toast(r.bookings_in_place ? `Blocked. ${r.bookings_in_place} booking${r.bookings_in_place > 1 ? 's are' : ' is'} still in place: ring them.` : 'Blocked');
    }
    if (e.target.id === 'phoneSetForm') {
      const special = {};
      for (const line of String(f.get('special_hours') || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
        const [dte, h = ''] = line.split(/\s+/); special[dte] = /^closed$/i.test(h) ? '' : h;
      }
      const nums = ['booking_tables', 'booking_table_seats', 'booking_max_party', 'booking_duration_minutes', 'booking_slot_minutes', 'booking_last_minutes', 'booking_days_ahead', 'phone_min_wait_minutes', 'phone_minutes_per_queued_order', 'delivery_extra_minutes',
        'phone_cap_calls_per_caller', 'phone_cap_calls_per_day', 'phone_cap_live_calls', 'phone_cap_call_minutes', 'phone_cost_per_minute_pence', 'phone_max_item_quantity'];
      const ok = await patchSettings({
        staff_phone_number: f.get('staff_phone_number'), phone_greeting: f.get('phone_greeting'), delivery_postcodes: f.get('delivery_postcodes'),
        opening_hours: Object.fromEntries(DAYS.map(([k]) => [k, String(f.get(`h_${k}`) || '').trim()])), special_hours: special,
        ...Object.fromEntries(nums.map((k) => [k, Number(f.get(k))])),
        phone_cap_spend_pence: pence(f.get('phone_cap_spend')), phone_order_check_pence: pence(f.get('phone_order_check')),
        delivery_charge_pence: pence(f.get('delivery_charge')), delivery_min_spend_pence: pence(f.get('delivery_min')),
        phone_cap_exempt_numbers: String(f.get('phone_cap_exempt_numbers') || ''),
        phone_words_use: String(f.get('phone_words_use') || ''), phone_words_avoid: String(f.get('phone_words_avoid') || ''),
      });
      if (ok) toast('Phone settings saved');
    }
    if (e.target.id === 'answersForm') {
      const pick = (g) => Object.fromEntries([...e.target.querySelectorAll(`[data-${g}]`)].map((t) => [t.dataset[g], t.value]));
      if (await patchSettings({ cafe_info: pick('cafe'), slam_info: pick('slam') })) toast('Answers saved');
    }
    if (e.target.id === 'promptsForm') {
      if (await patchSettings({ phone_voice_prompt: f.get('phone_voice_prompt'), phone_backend_prompt: f.get('phone_backend_prompt') })) toast('Prompts saved');
    }
  } catch (err) { showPhoneError(err.message); }
});
$('#delayBtn').onclick = () => {
  const next = DELAY_STEPS.find((m) => m > state.kitchenDelay) ?? 0;
  patchSettings({ kitchen_delay_minutes: next });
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
  const old = modCtx.editKey && state.basket.find((l) => l.key === modCtx.editKey);
  if (old) {
    // Edit in place so an amended order keeps its original line
    Object.assign(old, { mods, qty: modCtx.qty, notes, unit: old.item.price_pence + mods.reduce((s, m) => s + m.price_pence, 0),
      sig: `${old.item.id ?? 'c:' + old.item.name + ':' + old.item.price_pence}|${mods.map((m) => m.id).sort().join(',')}|${notes}` });
    renderBasket();
  } else addToBasket(modCtx.item, mods, modCtx.qty, notes);
  $('#modDialog').close();
});

// ---------- Edit an item's choices (manager passcode) ----------
// From the options pop-up: add a question such as "Chocolate powder?" (Yes / No), rename questions and choices,
// change prices and what's ticked to start with, or take a question off this item. A question shared by several
// items (like the sauce question on the hot sandwiches) changes on all of them.
const edit = { item: null, groups: [], back: null };
const RULES = { one: [1, 1], opt: [0, 1], any: [0, null] };
const ruleOf = (g) => (g.min_select === 1 && g.max_select === 1 ? 'one' : g.min_select === 0 && g.max_select === 1 ? 'opt' : g.min_select === 0 ? 'any' : 'keep');
const usedBy = (gid) => state.menu.categories.flatMap((c) => c.items).filter((i) => i.modifier_groups.some((g) => g.id === gid));
// The manager passcode, asked once and remembered on this till for 10 minutes. then() runs once it's unlocked.
const manager = { code: null, then: null, cancel: null };
function withPasscode(then, cancel = () => {}) {
  if (manager.code) return then();
  Object.assign(manager, { then, cancel });
  $('#passInput').value = ''; $('#passError').hidden = true; $('#passDialog').showModal(); $('#passInput').focus();
}
$('#passCancel').onclick = () => { $('#passDialog').close(); manager.cancel?.(); };
$('#passInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#passOk').click(); });
$('#passOk').onclick = async () => {
  const code = $('#passInput').value.trim();
  try {
    await api('api/menu/unlock', { method: 'POST', body: JSON.stringify({ passcode: code }) });
    manager.code = code; setTimeout(() => { manager.code = null; }, 10 * 60_000);
    $('#passDialog').close(); manager.then?.();
  } catch (err) { $('#passError').textContent = err.message; $('#passError').hidden = false; $('#passInput').select(); }
};
const managerApi = (path, opts = {}) => api(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Menu-Passcode': manager.code || '' } })
  .catch((e) => { if (/passcode/i.test(e.message)) manager.code = null; throw e; });

$('#modEdit').onclick = () => {
  edit.fromHold = false; edit.item = modCtx.item; edit.back = state.basket.find((l) => l.key === modCtx.editKey) || null;
  $('#modDialog').close();
  withPasscode(openChoices, reopenMods);
};
function openChoices() {
  edit.groups = edit.item.modifier_groups.map((g) => ({ id: g.id, name: g.name, rule: ruleOf(g), min_select: g.min_select, max_select: g.max_select,
    options: g.modifiers.map((m) => ({ id: m.id, name: m.name, price: m.price_pence ? (m.price_pence / 100).toFixed(2) : '', is_default: m.is_default })) }));
  $('#choiceTitle').textContent = `Edit choices · ${edit.item.name}`;
  $('#choiceError').hidden = true;
  renderChoices(); $('#choiceDialog').showModal();
}
function renderChoices() {
  $('#choiceGroups').innerHTML = edit.groups.length ? edit.groups.map((g, gi) => {
    const others = g.id ? usedBy(g.id).filter((i) => i.id !== edit.item.id) : [];
    return `<section class="choice-group" data-g="${gi}">
      <div class="cg-head">
        <input data-f="name" value="${esc(g.name)}" placeholder="Question, e.g. Chocolate powder?" maxlength="80">
        <select data-f="rule">
          <option value="one" ${g.rule === 'one' ? 'selected' : ''}>Pick one (must answer)</option>
          <option value="opt" ${g.rule === 'opt' ? 'selected' : ''}>Pick one (optional)</option>
          <option value="any" ${g.rule === 'any' ? 'selected' : ''}>Pick any</option>
          ${g.rule === 'keep' ? `<option value="keep" selected>Pick ${g.min_select}–${g.max_select}</option>` : ''}
        </select>
        <button type="button" class="ghost small" data-act="up" ${gi === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
        <button type="button" class="ghost small danger-text" data-act="drop">Remove</button>
      </div>
      ${others.length ? `<p class="muted cg-shared">Also on ${others.length === 1 ? esc(others[0].name) : `${others.length} other items`}: changes here change it there too. Remove only takes it off ${esc(edit.item.name)}.</p>` : ''}
      <div class="cg-opts">${g.options.map((o, oi) => `<div class="cg-opt" data-o="${oi}">
        <input data-f="oname" value="${esc(o.name)}" placeholder="Choice" maxlength="60">
        <label class="cg-price">+£ <input data-f="price" value="${esc(o.price)}" inputmode="decimal" placeholder="0.00" size="5"></label>
        <label class="cg-def"><input type="checkbox" data-f="def" ${o.is_default ? 'checked' : ''}> ticked</label>
        <button type="button" class="link" data-act="odrop" aria-label="Remove choice">✕</button></div>`).join('')}</div>
      <button type="button" class="link" data-act="oadd">+ Add a choice</button>
    </section>`;
  }).join('') : '<p class="muted">No questions yet. Add one below.</p>';
}
$('#choiceGroups').addEventListener('input', (e) => {
  const sec = e.target.closest('[data-g]'); if (!sec) return;
  const g = edit.groups[Number(sec.dataset.g)], row = e.target.closest('[data-o]'), o = row && g.options[Number(row.dataset.o)];
  const f = e.target.dataset.f;
  if (f === 'name') g.name = e.target.value;
  else if (f === 'rule') g.rule = e.target.value;
  else if (f === 'oname') o.name = e.target.value;
  else if (f === 'price') o.price = e.target.value;
  else if (f === 'def') {
    o.is_default = e.target.checked;
    if (o.is_default && g.rule !== 'any') { g.options.forEach((x) => { if (x !== o) x.is_default = false; }); renderChoices(); } // pick-one: only one ticked
  }
});
$('#choiceGroups').addEventListener('change', (e) => { if (e.target.dataset.f === 'rule' || e.target.dataset.f === 'def') e.target.dispatchEvent(new Event('input', { bubbles: true })); });
$('#choiceGroups').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
  const gi = Number(e.target.closest('[data-g]').dataset.g), g = edit.groups[gi];
  if (act === 'drop') edit.groups.splice(gi, 1);
  if (act === 'up') edit.groups.splice(gi - 1, 0, ...edit.groups.splice(gi, 1));
  if (act === 'oadd') g.options.push({ id: null, name: '', price: '', is_default: false });
  if (act === 'odrop') g.options.splice(Number(e.target.closest('[data-o]').dataset.o), 1);
  renderChoices();
  if (act === 'oadd') $(`[data-g="${gi}"] [data-o="${g.options.length - 1}"] input`).focus();
});
// "Original / Ultra White / Mango Loco": staff must pick one, like Fruit Shoot's flavour
$('#choiceAddVariants').onclick = () => {
  edit.groups.push({ id: null, name: 'Which one?', rule: 'one', options: [{ id: null, name: '', price: '', is_default: false }, { id: null, name: '', price: '', is_default: false }] });
  renderChoices(); $(`[data-g="${edit.groups.length - 1}"] [data-o="0"] input`).focus();
};
$('#choiceAddYesNo').onclick = () => {
  edit.groups.push({ id: null, name: '', rule: 'one', options: [{ id: null, name: 'Yes', price: '', is_default: false }, { id: null, name: 'No', price: '', is_default: false }] });
  renderChoices(); $(`[data-g="${edit.groups.length - 1}"] [data-f="name"]`).focus();
};
$('#choiceAddGroup').onclick = () => {
  edit.groups.push({ id: null, name: '', rule: 'one', options: [{ id: null, name: '', price: '', is_default: false }, { id: null, name: '', price: '', is_default: false }] });
  renderChoices(); $(`[data-g="${edit.groups.length - 1}"] [data-f="name"]`).focus();
};
$('#choiceCancel').onclick = () => { $('#choiceDialog').close(); if (!edit.fromHold) reopenMods(); };
$('#choiceSave').onclick = async () => {
  const err = (m) => { $('#choiceError').textContent = m; $('#choiceError').hidden = false; };
  const groups = [];
  for (const g of edit.groups) {
    const options = g.options.filter((o) => o.name.trim() || o.id).map((o) => {
      const p = o.price.trim() === '' ? 0 : parsePounds(o.price);
      return { id: o.id, name: o.name, price_pence: p == null ? -1 : p, is_default: o.is_default };
    });
    const [min, max] = g.rule === 'keep' ? [g.min_select, g.max_select] : RULES[g.rule];
    groups.push({ id: g.id, name: g.name, min_select: min, max_select: max ?? Math.max(1, options.length), options });
  }
  $('#choiceSave').disabled = true;
  try {
    state.menu = await managerApi(`api/items/${edit.item.id}/choices`, { method: 'PUT', body: JSON.stringify({ groups }) });
    renderCats(); renderItems();
    $('#choiceDialog').close();
    if (!edit.fromHold) reopenMods();
  } catch (e) {
    err(e.message);
  } finally { $('#choiceSave').disabled = false; }
};
// Back to the options pop-up for the same item, with the latest choices
function reopenMods() {
  const fresh = state.menu.categories.flatMap((c) => c.items).find((i) => i.id === edit.item?.id);
  if (!fresh) return;
  if (edit.back && state.basket.includes(edit.back)) {
    const ids = new Set(fresh.modifier_groups.flatMap((g) => g.modifiers.map((m) => m.id)));
    edit.back.item = fresh; edit.back.mods = edit.back.mods.filter((m) => ids.has(m.id)); // choices that no longer exist drop off
    openMods(fresh, edit.back);
  } else openMods(fresh);
}

// ---------- Press and hold a menu item: edit, choices, sold out, delete, or add a new one ----------
// Everything except sold out needs the manager passcode.
// Hold a tile to pick it up. Let go without moving: the item menu. Drag it: move it, like the categories on the left.
let itemHold = null, suppressItemClick = false;
const canReorderItems = () => /^\d+$/.test(String(state.catId)) && !state.soldOutMode;
$('#items').addEventListener('pointerdown', (e) => {
  suppressItemClick = false;
  const b = e.target.closest('[data-item]'); if (!b || state.soldOutMode || e.button > 0) return;
  itemHold = { id: Number(b.dataset.item), btn: b, x: e.clientX, y: e.clientY, active: false, moved: false, pointerId: e.pointerId, timer: setTimeout(() => {
    if (!itemHold) return;
    itemHold.active = true; suppressItemClick = true; navigator.vibrate?.(15);
    b.classList.add('dragging'); $('#items').classList.add('reordering');
    try { b.setPointerCapture(itemHold.pointerId); } catch { /* already released */ }
  }, 500) };
});
window.addEventListener('pointermove', (e) => {
  if (!itemHold) return;
  if (!itemHold.active) { if (Math.hypot(e.clientX - itemHold.x, e.clientY - itemHold.y) > 10) { clearTimeout(itemHold.timer); itemHold = null; } return; } // a scroll
  if (!canReorderItems()) return;
  if (!itemHold.moved && Math.hypot(e.clientX - itemHold.x, e.clientY - itemHold.y) < 12) return; // a wobbly finger isn't a drag
  e.preventDefault();
  const grid = $('#items'), me = itemHold.btn;
  // Drop on a tile to go next to it (joining its subcategory, or the loose items), or on a heading to go into that subcategory
  const hit = (t) => { const r = t.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; };
  const over = [...grid.querySelectorAll('[data-item], [data-custom], .sub-head')].find((t) => t !== me && hit(t));
  grid.querySelectorAll('.sub-head.drop').forEach((h) => h.classList.remove('drop'));
  if (over?.classList.contains('sub-head')) {
    over.classList.add('drop');
    if (over.nextElementSibling !== me) { grid.insertBefore(me, over.nextElementSibling); itemHold.moved = true; }
    me.dataset.sub = over.dataset.group;
  } else if (over?.dataset.custom !== undefined) {
    if (me.nextElementSibling !== over) { grid.insertBefore(me, over); itemHold.moved = true; }
    me.dataset.sub = '';
  } else if (over) {
    const r = over.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
    const ref = after ? over.nextElementSibling : over;
    if (ref !== me && me.nextElementSibling !== ref) { grid.insertBefore(me, ref); itemHold.moved = true; }
    if (me.dataset.sub !== over.dataset.sub) { me.dataset.sub = over.dataset.sub; itemHold.moved = true; }
  }
  const r = grid.getBoundingClientRect();
  if (e.clientY < r.top + 40) grid.scrollTop -= 12; else if (e.clientY > r.bottom - 40) grid.scrollTop += 12;
});
window.addEventListener('touchmove', (e) => { if (itemHold?.active) e.preventDefault(); }, { passive: false });
async function endItemHold() {
  if (!itemHold) return;
  clearTimeout(itemHold.timer);
  const { active, moved, btn, id } = itemHold; itemHold = null;
  if (!active) return;
  btn.classList.remove('dragging'); $('#items').classList.remove('reordering');
  $('#items').querySelectorAll('.sub-head.drop').forEach((h) => h.classList.remove('drop'));
  if (!moved) { renderItems(); return openItemMenu(id); }
  const catId = Number(state.catId);
  // The dragged item takes its place among its (maybe new) group's items on screen; everything else keeps its place
  const sub = btn.dataset.sub || '';
  const cat = state.menu.categories.find((c) => c.id === catId); const byId = new Map(cat.items.map((i) => [i.id, i]));
  const was = byId.get(id), changedSub = (was.subgroup || '') !== sub;
  const peers = [...$('#items').querySelectorAll('[data-item]')].filter((b) => (b.dataset.sub || '') === sub).map((b) => Number(b.dataset.item));
  const at = peers.indexOf(id), before = peers[at - 1], after = peers[at + 1];
  const ids = cat.items.map((i) => i.id).filter((i) => i !== id);
  const pos = before != null && ids.includes(before) ? ids.indexOf(before) + 1 : after != null && ids.includes(after) ? ids.indexOf(after) : ids.length;
  ids.splice(pos, 0, id);
  if (changedSub) { byId.set(id, { ...was, subgroup: sub || null }); if (sub) openSubs.add(`${catId}:${sub}`); }
  cat.items = ids.map((i) => byId.get(i)).filter(Boolean);
  try { state.menu = await api(`api/categories/${catId}/items/order`, { method: 'PUT', body: JSON.stringify({ ids, ...(changedSub ? { subgroups: { [id]: sub || null } } : {}) }) }); }
  catch (err) { console.error(err); state.menu = await api('api/menu').catch(() => state.menu); }
  renderItems();
}
window.addEventListener('pointerup', endItemHold);
window.addEventListener('pointercancel', endItemHold);
// No browser long-press / right-click menu (Back, Reload...) anywhere on the till, except in text boxes so paste still works.
// Watched on the whole page: a long press can end over the pop-up that just opened, not the tile.
document.addEventListener('contextmenu', (e) => { if (!e.target.closest('input, textarea, [contenteditable]')) e.preventDefault(); }, true);
$('#items').addEventListener('click', (e) => { if (suppressItemClick) { e.stopImmediatePropagation(); suppressItemClick = false; } }, true);

const menuItem = (id) => state.menu.categories.flatMap((c) => c.items.map((i) => ({ ...i, category_id: c.id }))).find((i) => i.id === id);
let held = null; // { item } or { newIn: categoryId }
function openItemMenu(id) {
  const it = menuItem(id); if (!it) return;
  held = { item: it };
  $('#itemMenuTitle').textContent = it.name;
  $('#itemMenuSold').textContent = `Stock: ${it.sold_out ? 'out of stock' : it.stock_count != null ? `${it.stock_count} left` : 'in stock'}`;
  $('#itemMenuChoices').textContent = it.modifier_groups.length ? `Edit choices (${it.modifier_groups.length} questions)` : 'Add choices';
  $('#itemMenuError').hidden = true;
  $('#itemMenu').showModal();
}
// One type per line; "Mango Loco +0.20" costs 20p more. A bad price comes back as price_pence null.
function parseVariants(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/^(.*?)\s*\+\s*£?\s*([\d.]+)\s*$/);
    return m ? { name: m[1].trim(), price_pence: parsePounds(m[2]) } : { name: l, price_pence: 0 };
  }).map((v) => ({ ...v, name: v.name.slice(0, 60) }));
}
// The subcategories already in the chosen category, offered as suggestions
function fillSubs() {
  const cat = state.menu.categories.find((c) => c.id === Number($('#itemFormCat').value));
  $('#itemFormSubs').innerHTML = [...new Set((cat?.items || []).map((i) => i.subgroup).filter(Boolean))].map((g) => `<option value="${esc(g)}">`).join('');
}
$('#itemFormCat').addEventListener('change', fillSubs);
function openItemForm(title) {
  const it = held.item;
  $('#itemFormTitle').textContent = title;
  $('#itemFormName').value = it ? it.name : '';
  $('#itemFormPrice').value = it ? (it.price_pence / 100).toFixed(2) : '';
  $('#itemFormCat').innerHTML = state.menu.categories.map((c) => `<option value="${c.id}" ${(it ? it.category_id : held.newIn) === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  $('#itemFormError').hidden = true;
  $('#itemFormSub').value = it ? it.subgroup || '' : held.newSub || ''; fillSubs();
  $('#itemFormVariants').value = ''; $('#itemFormVarWrap').hidden = !!it; $('#itemFormVarHint').hidden = !it;
  $('#itemFormSave').textContent = it ? 'Save' : 'Add to menu';
  $('#itemForm').showModal(); $('#itemFormName').focus();
}
$('#itemMenuClose').onclick = () => $('#itemMenu').close();
// Stock: in stock, out of stock, or a count (e.g. 9 cheesecakes) that goes down as they sell. No passcode, like sold out.
$('#itemMenuSold').onclick = () => {
  const it = held.item; $('#itemMenu').close();
  $('#stockTitle').textContent = it.name;
  $('#stockCount').value = it.stock_count ?? '';
  $('#stockNow').textContent = it.sold_out ? 'Out of stock now.' : it.stock_count != null ? `${it.stock_count} left now.` : 'In stock now (not counted).';
  $('#stockError').hidden = true;
  $('#stockDialog').showModal();
};
async function saveStock(stock) {
  try {
    state.menu = await api(`api/items/${held.item.id}`, { method: 'PATCH', body: JSON.stringify({ stock }) });
    renderItems(); $('#stockDialog').close();
  } catch (err) { $('#stockError').textContent = err.message; $('#stockError').hidden = false; }
}
$('#stockIn').onclick = () => saveStock({ mode: 'in' });
$('#stockOut').onclick = () => saveStock({ mode: 'out' });
$('#stockSet').onclick = () => {
  const v = $('#stockCount').value.trim();
  if (!/^\d{1,4}$/.test(v)) { $('#stockError').textContent = 'Enter how many there are, e.g. 9'; $('#stockError').hidden = false; return; }
  saveStock({ mode: 'count', count: Number(v) });
};
$('#stockCount').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#stockSet').click(); });
document.querySelectorAll('[data-stock-step]').forEach((b) => { b.onclick = () => { const n = Math.max(0, (Number($('#stockCount').value) || 0) + Number(b.dataset.stockStep)); $('#stockCount').value = n; }; });
$('#stockCancel').onclick = () => $('#stockDialog').close();
$('#itemMenuEdit').onclick = () => { $('#itemMenu').close(); withPasscode(() => openItemForm(`Edit ${held.item.name}`)); };
$('#itemMenuAdd').onclick = () => { const cat = held.item.category_id, sub = held.item.subgroup || ''; $('#itemMenu').close(); withPasscode(() => { held = { item: null, newIn: cat, newSub: sub }; openItemForm('New menu item'); }); };
$('#itemMenuChoices').onclick = () => {
  $('#itemMenu').close();
  withPasscode(() => { edit.fromHold = true; edit.item = held.item; edit.back = null; openChoices(); });
};
$('#itemMenuDelete').onclick = () => {
  $('#itemMenu').close();
  withPasscode(() => { $('#itemDelName').textContent = held.item.name; $('#itemDelError').hidden = true; $('#itemDel').showModal(); });
};
$('#itemDelCancel').onclick = () => $('#itemDel').close();
$('#itemDelOk').onclick = async () => {
  try { state.menu = await managerApi(`api/items/${held.item.id}`, { method: 'DELETE' }); renderItems(); $('#itemDel').close(); }
  catch (err) { $('#itemDelError').textContent = err.message; $('#itemDelError').hidden = false; }
};
$('#itemFormCancel').onclick = () => $('#itemForm').close();
$('#itemFormSave').onclick = async () => {
  const name = $('#itemFormName').value.trim(), price = parsePounds($('#itemFormPrice').value), category_id = Number($('#itemFormCat').value);
  const subgroup = $('#itemFormSub').value.trim().replace(/\s+/g, ' ');
  const err = (m) => { $('#itemFormError').textContent = m; $('#itemFormError').hidden = false; };
  if (!name) return err('Give the item a name');
  if (price == null || price < 0) return err('Enter a price, e.g. 2.50');
  const variants = held.item ? [] : parseVariants($('#itemFormVariants').value);
  const bad = variants.find((v) => v.price_pence == null); if (bad) return err(`Check the price after "${bad.name}", e.g. +0.20`);
  if (variants.length === 1) return err('Add at least two types, or leave the box empty');
  if (new Set(variants.map((v) => v.name.toLowerCase())).size < variants.length) return err('Two of the types have the same name');
  try {
    if (held.item) state.menu = await managerApi(`api/items/${held.item.id}`, { method: 'PUT', body: JSON.stringify({ name, price_pence: price, category_id, subgroup }) });
    else {
      const { item, menu } = await api('api/items', { method: 'POST', body: JSON.stringify({ name, price_pence: price, category_id, subgroup }) });
      state.menu = menu;
      if (variants.length) state.menu = await managerApi(`api/items/${item.id}/choices`, { method: 'PUT', body: JSON.stringify({ groups: [
        { name: 'Which one?', min_select: 1, max_select: 1, options: variants.map((v) => ({ name: v.name, price_pence: v.price_pence, is_default: false })) }] }) });
    }
    if (subgroup) openSubs.add(`${category_id}:${subgroup}`); // show where it went
    renderCats(); renderItems(); $('#itemForm').close();
  } catch (e) { err(e.message); }
};

// ---------- Basket ----------
let lineSeq = 0;
function addToBasket(item, mods, qty, notes) {
  if (item.id != null && item.stock_count != null) {
    const inBasket = state.basket.filter((l) => l.item.id === item.id).reduce((n, l) => n + l.qty, 0);
    if (inBasket + qty > item.stock_count) { toast(`Only ${item.stock_count} ${item.name} left`); return; }
  }
  const sig = `${item.id ?? 'c:' + item.name + ':' + item.price_pence}|${mods.map((m) => m.id).sort().join(',')}|${notes}`;
  const same = state.basket.find((l) => l.sig === sig);
  if (same) same.qty = Math.min(99, same.qty + qty);
  else state.basket.push({ key: String(++lineSeq), sig, item, mods, qty, notes, unit: item.price_pence + mods.reduce((s, m) => s + m.price_pence, 0) });
  renderBasket();
}
// A short message at the bottom of the screen, e.g. "Only 2 Cheesecake left"
let toastTimer;
function toast(msg, ms = 2500) {
  let el = $('#toast'); if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.append(el); }
  el.textContent = msg; el.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('on'), ms);
}
const liveLines = (o) => o.lines.filter((l) => !l.removed_at); // removed by an amendment
const basketSubtotal = () => state.basket.reduce((s, l) => s + l.unit * l.qty, 0);
// Same maths as the server (priceDiscount in server/db.js)
function discountOf(sub, d = state.discount) {
  if (!d) return 0;
  return d.kind === 'percent' ? Math.round((sub * d.value) / 100) : Math.min(d.value, sub);
}
const basketTotal = () => basketSubtotal() - discountOf(basketSubtotal());
// What the customer pays: basket total less the loyalty reward if they're using it
const rewardOf = () => (state.member && state.useReward && payMethod !== 'comp' ? Math.min(state.loyalty.reward_pence, basketTotal()) : 0);
const payTotal = () => basketTotal() - rewardOf();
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
  document.body.classList.toggle('amend-mode', !!state.amend);
  $('#amendBar').hidden = !state.amend;
  if (state.amend) $('#amendText').textContent = `Amending order #${state.amend.order.number}${state.amend.order.customer_name ? ' · ' + state.amend.order.customer_name : ''}. Tap an item to change it or add a note.`;
  $('#discRow').hidden = !state.discount || !state.basket.length;
  if (state.discount) { $('#discLabel').textContent = `Discount · ${state.discount.label} · ${state.discount.reason}`; $('#discAmt').textContent = '−' + gbp(discountOf(basketSubtotal())); }
  $('#discBtn').disabled = !state.basket.length;
  $('#payBtn').disabled = state.basket.length === 0;
  $('#payBtn').textContent = state.amend ? 'Save changes' : 'Take payment';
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
  displayBasket();
}
$('#lines').addEventListener('click', (e) => {
  const li = e.target.closest('.line'); if (!li) return;
  const line = state.basket.find((l) => l.key === li.dataset.key);
  const d = e.target.closest('[data-d]');
  if (d) {
    line.qty += Number(d.dataset.d);
    if (line.qty <= 0) state.basket = state.basket.filter((l) => l !== line);
    renderBasket();
  } else if (e.target.closest('[data-edit]')) {
    openMods(line.item, line); // any item, so a note like "no tomatoes" can be added after it's in the basket
  }
});
document.querySelector('.order-type').addEventListener('click', (e) => {
  const b = e.target.closest('[data-type]'); if (!b) return;
  state.orderType = b.dataset.type; renderBasket();
});
$('#clearBtn').onclick = () => { if (state.basket.length && confirmClear()) { state.basket = []; state.discount = null; renderBasket(); } };
let clearArmed = 0;
function confirmClear() { // tap twice within 2s to clear, avoids a blocking browser dialog
  const now = Date.now();
  if (now - clearArmed < 2000) { clearArmed = 0; $('#clearBtn').textContent = 'Clear'; return true; }
  clearArmed = now; $('#clearBtn').textContent = 'Tap again';
  setTimeout(() => { $('#clearBtn').textContent = 'Clear'; }, 2000);
  return false;
}

// ---------- Scheduled orders ----------
// Tap "Schedule for later" when taking payment and pick the customer's time. The order shows in Orders straight away
// and goes to the kitchen and front-of-house screens 30 minutes before it's due (setting scheduled_lead_minutes).
const leadMins = () => state.phone?.scheduled_lead_minutes ?? 30;
const daysAhead = () => state.phone?.scheduled_days_ahead ?? 7;
const londonDayOf = (d) => d.toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const londonClock = (d) => d.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
// The moment it's HH:MM on a date in the UK, whatever time zone this till's browser is set to
function londonIso(date, hhmm) {
  const guess = Date.parse(`${date}T${hhmm}:00Z`);
  for (const off of [0, 60]) { const d = new Date(guess - off * 60000); if (londonDayOf(d) === date && londonClock(d) === hhmm) return d.toISOString(); }
  return new Date(guess - 3600000).toISOString();
}
const addDay = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
function dayLabel(date) {
  const today = londonDayOf(new Date());
  if (date === today) return 'Today';
  if (date === addDay(today, 1)) return 'Tomorrow';
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
// "13:00", "tomorrow 09:30" or "Fri 11 Dec 12:00"
function dueText(iso) {
  const d = new Date(iso), day = londonDayOf(d);
  return day === londonDayOf(new Date()) ? londonClock(d) : `${dayLabel(day).replace('Tomorrow', 'tomorrow')} ${londonClock(d)}`;
}
function fillWhen(daySel, timeInp, iso) {
  const today = londonDayOf(new Date());
  const d = new Date(iso);
  daySel.innerHTML = Array.from({ length: daysAhead() + 1 }, (_, i) => addDay(today, i))
    .map((v) => `<option value="${v}" ${v === londonDayOf(d) ? 'selected' : ''}>${dayLabel(v)}</option>`).join('');
  timeInp.value = londonClock(d);
}
const pickedIso = (daySel, timeInp) => (daySel.value && /^\d{2}:\d{2}$/.test(timeInp.value) ? londonIso(daySel.value, timeInp.value) : null);
function whenNote(iso) {
  if (!iso) return 'Pick a time';
  if (Date.parse(iso) < Date.now() - 60000) return 'That time has gone';
  const kitchen = new Date(Date.parse(iso) - leadMins() * 60000);
  return kitchen <= new Date() ? 'Goes to the kitchen straight away' : `Goes to the kitchen ${dueText(kitchen.toISOString())}`;
}
const when = { later: false };
function resetWhen() {
  when.later = false;
  // Start an hour from now, on the quarter hour
  const t = new Date(Math.ceil((Date.now() + 3600000) / 900000) * 900000);
  fillWhen($('#whenDay'), $('#whenTime'), t.toISOString());
}
const whenIso = () => pickedIso($('#whenDay'), $('#whenTime'));
const whenNeedsTime = () => when.later && (!whenIso() || Date.parse(whenIso()) < Date.now() - 60000);
function renderWhen() {
  document.querySelectorAll('#whenSeg [data-when]').forEach((b) => b.classList.toggle('on', (b.dataset.when === 'later') === when.later));
  $('#whenPick').hidden = !when.later;
  $('#whenNote').textContent = when.later ? whenNote(whenIso()) : '';
  // Paying when they collect is only offered for orders booked for later
  $('#payLater').hidden = !when.later;
  if (!when.later && payMethod === 'unpaid') payMethod = null;
}
$('#whenSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-when]'); if (!b) return;
  when.later = b.dataset.when === 'later'; renderPay();
});
['#whenDay', '#whenTime'].forEach((id) => { $(id).addEventListener('change', renderPay); $(id).addEventListener('input', renderPay); });

// Change when a scheduled order is wanted
let reschedOrder = null;
function openResched(o) {
  if (!o) return;
  reschedOrder = o;
  $('#schedTitle').textContent = `Change time · #${o.number}${o.customer_name ? ' ' + o.customer_name : ''}`;
  fillWhen($('#schedDay'), $('#schedTime'), o.scheduled_for);
  $('#schedError').hidden = true; renderResched();
  $('#schedDialog').showModal();
}
function renderResched() {
  const iso = pickedIso($('#schedDay'), $('#schedTime'));
  $('#schedNote').textContent = whenNote(iso);
  $('#schedSave').disabled = !iso || Date.parse(iso) < Date.now() - 60000;
}
['#schedDay', '#schedTime'].forEach((id) => { $(id).addEventListener('change', renderResched); $(id).addEventListener('input', renderResched); });
$('#schedCancel').onclick = () => $('#schedDialog').close();
$('#schedSave').onclick = async () => {
  $('#schedSave').disabled = true;
  try {
    await api(`api/orders/${reschedOrder.id}/schedule`, { method: 'PUT', body: JSON.stringify({ scheduled_for: pickedIso($('#schedDay'), $('#schedTime')) }) });
    $('#schedDialog').close();
  } catch (err) { $('#schedError').textContent = err.message; $('#schedError').hidden = false; $('#schedSave').disabled = false; }
};

// ---------- Payment ----------
let payMethod = null;
let compReason = null;
function renderChips(sel, list, current) {
  $(sel).innerHTML = list.map((r) => `<button type="button" data-reason="${esc(r)}" class="${r === current ? 'on' : ''}">${esc(r)}</button>`).join('');
}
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
  if (state.amend) { saveAmend(); return; }
  // Every order records who took it: ask first if nobody is set on this till
  if (state.staff.length && !staffById(state.takenBy)) { whoThenPay = true; renderWho(); $('#whoDialog').showModal(); return; }
  payMethod = null;
  resetWhen();
  $('#custName').value = '';
  $('#custPhone').value = ''; $('#custAddress').value = '';
  $('#deliveryFields').hidden = state.orderType !== 'delivery';
  const onTable = state.orderType === 'eat_in' && state.tableRef ? busyOn(state.tableRef) : [];
  $('#linkRow').hidden = !onTable.length;
  $('#linkCheck').checked = true;
  if (onTable.length) $('#linkText').textContent = `Link with Table ${state.tableRef}'s order${onTable.length > 1 ? 's' : ''} ${onTable.map((o) => '#' + o.number + (o.customer_name ? ` (${o.customer_name})` : '')).join(', ')}`;
  $('#cashGiven').value = '';
  $('#payError').hidden = true;
  $('#compOther').value = ''; compReason = null; renderChips('#compReasons', REASONS.comp, null);
  state.member = null; state.useReward = false; renderMember();
  $('#cardHint').textContent = { terminal: 'sent to the card reader', sumup: 'sent to the SumUp reader', simulate: 'test reader', manual: 'on the card machine', square_app: 'in the Square app' }[state.cardMode];
  renderPay();
  $('#payDialog').showModal();
};
function cashGivenPence() {
  const v = parseFloat($('#cashGiven').value);
  return Number.isFinite(v) ? Math.round(v * 100) : null;
}
function renderPay() {
  if (state.member) renderMember();
  renderWhen();
  displayBasket();
  document.querySelectorAll('[data-pay]').forEach((b) => b.classList.toggle('on', b.dataset.pay === payMethod));
  $('#cashPanel').hidden = payMethod !== 'cash';
  $('#compPanel').hidden = payMethod !== 'comp';
  const compWhy = $('#compOther').value.trim() || compReason;
  const total = payTotal();
  const given = cashGivenPence();
  if ($('#quickCash').dataset.total !== String(total)) {
    const notes = [500, 1000, 2000, 5000].filter((n) => n >= total).slice(0, 3);
    $('#quickCash').innerHTML = [`<button type="button" data-cash="${total}">Exact</button>`, ...notes.map((n) => `<button type="button" data-cash="${n}">${gbp(n)}</button>`)].join('');
    $('#quickCash').dataset.total = String(total);
  }
  $('#rewardWrap').hidden = !(state.member?.reward_ready) || payMethod === 'comp';
  $('#changeDue').textContent = gbp(given != null && given >= total ? given - total : 0);
  // Every order needs a name: it's the last thing asked before confirming
  const needsName = !$('#custName').value.trim();
  const needsAddress = state.orderType === 'delivery' && (!$('#custPhone').value.trim() || !$('#custAddress').value.trim());
  const needsTime = whenNeedsTime();
  $('#payConfirm').disabled = !payMethod || needsName || needsAddress || needsTime || (payMethod === 'cash' && (given == null || given < total)) || (payMethod === 'comp' && !compWhy);
  const cashShort = payMethod === 'cash' && (given == null || given < total);
  $('#payConfirm').textContent = !payMethod ? 'Choose how they pay' : needsTime ? 'Pick a time that hasn’t gone' : needsAddress ? 'Phone and address needed'
    : payMethod === 'comp' && !compWhy ? 'Reason needed' : cashShort ? 'Enter cash given' : needsName ? 'Customer name needed'
    : payMethod === 'comp' ? 'Comp order'
    : payMethod === 'split' ? 'Start split bill'
    : (payMethod === 'card' && state.cardMode !== 'manual' ? (['terminal', 'sumup'].includes(state.cardMode) ? 'Send to card reader' : 'Take card payment') : when.later ? 'Schedule order' : 'Confirm order');
  $('#payTotal').textContent = payMethod === 'comp' ? gbp(0) : gbp(total);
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
$('#compReasons').addEventListener('click', (e) => { const b = e.target.closest('[data-reason]'); if (!b) return; compReason = b.dataset.reason; $('#compOther').value = ''; renderChips('#compReasons', REASONS.comp, compReason); renderPay(); });
$('#compOther').addEventListener('input', () => { compReason = null; renderChips('#compReasons', REASONS.comp, null); renderPay(); });
$('#payCancel').onclick = () => $('#payDialog').close();
$('#payDialog').addEventListener('close', () => displayBasket());
$('#payConfirm').onclick = async () => {
  $('#payConfirm').disabled = true;
  try {
    const order = await api('api/orders', {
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
        scheduled_for: when.later ? whenIso() : undefined,
        cash_tendered_pence: payMethod === 'cash' ? cashGivenPence() : undefined,
        discount: payMethod !== 'comp' && state.discount ? { kind: state.discount.kind, value: state.discount.value, reason: state.discount.reason } : undefined,
        comp_reason: payMethod === 'comp' ? ($('#compOther').value.trim() || compReason) : undefined,
        customer_id: state.member?.id,
        use_loyalty_reward: rewardOf() > 0 || undefined,
        lines: state.basket.map((l) => l.item.custom
          ? { custom_name: l.item.name, custom_price_pence: l.item.price_pence, quantity: l.qty, notes: l.notes }
          : { item_id: l.item.id, quantity: l.qty, modifier_ids: l.mods.map((m) => m.id), notes: l.notes }),
      }),
    });
    $('#payDialog').close();
    state.basket = []; state.tableRef = null; state.discount = null; renderBasket();
    if (order.status === 'pending_payment' && order.payment_method === 'split') openSplit(order);
    else if (order.status === 'pending_payment') startCard(order);
    else showDone(order);
  } catch (err) {
    $('#payError').textContent = err.message; $('#payError').hidden = false; $('#payConfirm').disabled = false;
  }
};
// The printable VAT receipt opens in its own window, with a Print button
const openReceipt = (id) => window.open(`api/orders/${id}/receipt`, '_blank');
function showDone(order) {
  if (!state.basket.length) displayOrder('paid', order, { message: order.status === 'pending_payment' ? '' : 'Thank you!' });
  $('#doneReceipt').onclick = () => openReceipt(order.id);
  $('#donePrint').onclick = () => printReceipt(order.id);
  $('#doneNumber').textContent = order.number;
  const lastCash = [...(order.payments || [])].reverse().find((p) => p.method === 'cash' && p.cash_tendered_pence != null);
  const change = lastCash ? ` · Change ${gbp(lastCash.cash_tendered_pence - lastCash.amount_pence)}`
    : order.cash_tendered_pence != null ? ` · Change ${gbp(order.cash_tendered_pence - order.total_pence)}` : '';
  const by = staffById(order.taken_by);
  const l = order.loyalty;
  const loyal = !l ? '' : ` · ${order.loyalty_reward_pence ? `${gbp(order.loyalty_reward_pence)} loyalty reward used · ` : ''}${l.earned ? `+${l.earned} sausage${l.earned > 1 ? 's' : ''}, ` : ''}${l.name.split(' ')[0]} has ${l.sausages} of ${state.loyalty.sausages_for_reward}`;
  $('#doneDetail').textContent = `${by ? 'Taken by ' + by.name + ' · ' : ''}${order.customer_name ? order.customer_name + ' · ' : ''}${TYPE_LABEL[order.order_type]}${order.table_ref ? ' · Table ' + order.table_ref : ''}${order.scheduled_for ? ' · for ' + dueText(order.scheduled_for) : ''} · ${gbp(order.total_pence)} ${order.payment_method === 'unpaid' ? 'pay later' : order.payment_method}${change}${loyal}`;
  $('#doneCustomer').hidden = true;
  $('#doneDialog').showModal();
  showCustomer(order).catch(() => {});
}
// Who is this? First visit or returning, from their loyalty membership and/or the card they paid with
const BRAND = { VISA: 'Visa', MASTERCARD: 'Mastercard', AMERICAN_EXPRESS: 'Amex', MAESTRO: 'Maestro', DISCOVER: 'Discover', JCB: 'JCB' };
function daysAgo(iso) {
  const day = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const n = Math.round((new Date(day(new Date())) - new Date(day(iso))) / 86400000);
  return n <= 0 ? 'earlier today' : n === 1 ? 'yesterday' : `${n} days ago`;
}
const ordinal = (n) => { const sfx = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]); };
async function showCustomer(order) {
  const i = await api(`api/orders/${order.id}/customer`);
  if ($('#doneNumber').textContent !== String(order.number)) return; // moved on already
  const el = $('#doneCustomer');
  if (!i.known) {
    if (!['cash', 'card'].includes(i.paid_by)) return;
    el.className = 'cust-card unknown';
    el.innerHTML = i.paid_by === 'cash' ? 'Paid cash, so we can’t tell if they’ve been before. Use Loyalty search to start their history.'
      : state.cardMode === 'manual' || state.cardMode === 'square_app' ? 'Card taken on a standalone machine, so we can’t recognise the card.'
      : 'Paid by card. Add them to Loyalty (search by name or phone) so the till knows them next time.';
    el.hidden = false; return;
  }
  const card = i.card ? `${BRAND[i.card.brand] || esc(i.card.brand || 'Card')} •••• ${esc(i.card.last4 || '')}` : '';
  const tillVisits = i.visits > 1; // been before since the new till started
  const sq = i.square;
  const facts = i.first_visit ? [] : [
    sq?.since ? `member since ${new Date(sq.since).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'Europe/London' })}` : null,
    sq?.visits ? `${sq.visits} visits on the old till` : null,
    tillVisits ? `${ordinal(i.visits)} visit${sq ? ' on this till' : ''}` : null,
    i.last_visit_at ? `last here ${new Date(i.last_visit_at).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' })} (${daysAgo(i.last_visit_at)})` : null,
    i.visits_last_30_days > 1 ? `${i.visits_last_30_days} visits in the last 30 days` : null,
    tillVisits && i.usual ? `usually has ${esc(i.usual)}` : null,
    tillVisits ? `${gbp(i.spent_pence)} spent${sq ? ' on this till' : ' in total'}` : null,
  ].filter(Boolean);
  el.className = `cust-card ${i.first_visit ? 'first' : 'back'}`;
  el.innerHTML = `<div class="cust-head"><span class="badge">${i.first_visit ? 'First visit' : 'Welcome back'}</span>`
    + `${i.member ? `<b>${esc(i.member.name)}</b> <span class="sausages">${sausages(i.member.sausages)}</span>` : ''}<span class="card-id">${card}</span></div>`
    + (facts.length ? `<p>${facts.join(' · ')}</p>` : '')
    + (!i.member ? '<p class="hint">Not on loyalty yet. Ask if they’d like to join next time.</p>' : '');
  el.hidden = false;
}
$('#doneBtn').onclick = () => $('#doneDialog').close();
// The customer display keeps the order number and QR code up after Next order, until the next order is rung up
$('#doneDialog').addEventListener('close', () => displayBasket());

// ---------- Card reader ----------
// The order is saved as pending_payment, the total is sent to the card reader (SumUp Solo or Square Terminal), and we poll
// until the customer has paid. Only then does the order go to the kitchen.
const card = { order: null, amount: 0 }; // amount = this payment (a split bill pays in parts)
// After a part payment: back to the split screen, or done when nothing is left
function afterPayment(order) {
  if (order.status === 'pending_payment') openSplit(order); else showDone(order);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cardView(status, { spinning = true, bad = false, actions = [] } = {}) {
  $('#cardStatus').textContent = status;
  $('#cardStatus').classList.toggle('bad', bad);
  $('#cardSpinner').hidden = !spinning;
  $('#cardActions').innerHTML = actions.map(([id, label, cls]) => `<button type="button" class="${cls || 'ghost'}" data-card="${id}">${label}</button>`).join('');
}
// Square Point of Sale app on the same iPad/iPhone takes the card, then returns to /square-callback.html
function handOffToSquare(order, amount) {
  sessionStorage.setItem('scran.pendingOrder', `${order.id}:${amount}`);
  const data = {
    amount_money: { amount: String(amount), currency_code: 'GBP' },
    callback_url: new URL("square-callback.html", location.href).href,
    client_id: state.squareAppId,
    version: '1.3',
    notes: `Scran order ${order.number}`,
    state: `${order.id}:${amount}`,
    options: { supported_tender_types: ['CARD_FROM_READER', 'KEYED_IN_CARD'] },
  };
  location.href = 'square-commerce-v1://payment/create?data=' + encodeURIComponent(JSON.stringify(data));
}
async function startCard(order, amount = order.remaining_pence ?? order.total_pence) {
  card.order = order; card.amount = amount;
  displayOrder('pay', order, { amount_pence: amount, message: state.cardMode === 'manual' ? 'Please pay on the card machine' : 'Please tap, insert or swipe your card on the reader' });
  if (state.cardMode === 'square_app') {
    $('#cardAmount').textContent = gbp(amount);
    $('#cardCash').hidden = true;
    cardView('Opening Square…');
    if (!$('#cardDialog').open) $('#cardDialog').showModal();
    handOffToSquare(order, amount);
    return;
  }
  $('#cardAmount').textContent = gbp(amount);
  $('#cardCash').hidden = true;
  cardView('Sending to the card reader…');
  if (!$('#cardDialog').open) $('#cardDialog').showModal();
  try {
    await api(`api/orders/${order.id}/card`, { method: 'POST', body: JSON.stringify({ amount_pence: amount }) });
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
    try { r = await api(`api/orders/${card.order.id}/card`); }
    catch (err) { cardFailed(err.message); return; }
    if (r.checkout.status === 'completed') { $('#cardDialog').close(); card.order = null; afterPayment(r.order); return; }
    if (r.checkout.status === 'cancelled') {
      const why = { BUYER_CANCELED: 'Customer cancelled on the reader', SELLER_CANCELED: 'Card payment cancelled', TIMED_OUT: 'Reader timed out', DECLINED: 'Card declined or not taken' }[r.checkout.reason] || 'Card was not taken';
      cardFailed(why); return;
    }
  }
}
function cardFailed(message) {
  if (card.order) displayOrder('failed', card.order, { amount_pence: card.amount, message: 'Card not taken. Our team will help you.' });
  const partPaid = card.order && (card.order.paid_pence > 0 || card.order.payment_method === 'split');
  cardView(message, { spinning: false, bad: true, actions: [['retry', 'Try card again', 'primary'], ['manual', 'Use the card machine'], ['cash', 'Take cash instead'], partPaid ? ['back', 'Back to the bill'] : ['void', 'Cancel order']] });
}
$('#cardActions').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-card]'); if (!b || !card.order) return;
  const o = card.order;
  b.disabled = true;
  try {
    if (b.dataset.card === 'cancel') {
      await api(`api/orders/${o.id}/card/cancel`, { method: 'POST' }); // the poll loop reports the outcome
    } else if (b.dataset.card === 'retry') {
      startCard(o, card.amount);
    } else if (b.dataset.card === 'cash') {
      const notes = [500, 1000, 2000, 5000].filter((n) => n >= card.amount).slice(0, 3);
      $('#cardQuickCash').innerHTML = [`<button type="button" data-cash="${card.amount}">Exact</button>`, ...notes.map((n) => `<button type="button" data-cash="${n}">${gbp(n)}</button>`)].join('');
      $('#cardCashGiven').value = '';
      $('#cardCash').hidden = false;
      cardView('Take cash', { spinning: false, actions: [['void', 'Cancel order'], ['cashdone', 'Confirm cash', 'primary']] });
      renderCardCash();
    } else if (b.dataset.card === 'manual') {
      // Fallback: staff key the amount into a separate card machine, then confirm here
      displayOrder('pay', o, { amount_pence: card.amount, message: 'Please pay on the card machine' });
      cardView(`Key ${gbp(card.amount)} into the card machine. When it says approved, press Paid on card machine.`, { spinning: false,
        actions: [['retry', 'Try the reader again'], ['manualdone', 'Paid on card machine', 'primary']] });
    } else if (b.dataset.card === 'manualdone') {
      const order = await api(`api/orders/${o.id}/payments`, { method: 'POST', body: JSON.stringify({ method: 'card', amount_pence: card.amount, taken_by: state.takenBy || undefined }) });
      card.order = null; $('#cardDialog').close(); afterPayment(order);
    } else if (b.dataset.card === 'cashdone') {
      const given = cardCashPence();
      const order = await api(`api/orders/${o.id}/payments`, { method: 'POST', body: JSON.stringify({ method: 'cash', amount_pence: card.amount, cash_tendered_pence: given, taken_by: state.takenBy || undefined }) });
      card.order = null; $('#cardDialog').close(); afterPayment(order);
    } else if (b.dataset.card === 'back') {
      const order = await api(`api/orders/${o.id}`);
      card.order = null; $('#cardDialog').close(); openSplit(order);
    } else if (b.dataset.card === 'void') {
      await api(`api/orders/${o.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) });
      card.order = null; $('#cardDialog').close();
      disp.sticky = false; displayBasket();
    }
  } catch (err) {
    cardFailed(err.message);
  }
});
function cardCashPence() { const v = parseFloat($('#cardCashGiven').value); return Number.isFinite(v) ? Math.round(v * 100) : null; }
function renderCardCash() {
  const given = cardCashPence(); const total = card.amount;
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
// unpaid split bills stay on the list until paid; scheduled orders show from the moment they're taken
const SHOWN_OPEN = ['pending_payment', 'scheduled', ...OPEN];
// The kitchen screen moves orders through preparing and ready; the till only hands them over
const NEXT = { ready: 'collected' };
const NEXT_LABEL = { ready: 'Handed over' };
const STATUS_LABEL = { pending_payment: 'To pay', scheduled: 'Scheduled', new: 'In kitchen', preparing: 'Being made', ready: 'Ready', collected: 'Collected', cancelled: 'Voided' };
const todayLondon = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const FILTERS = { open: SHOWN_OPEN, scheduled: ['scheduled'], done: ['collected'], void: ['cancelled'] };
const cardName = (brand, last4) => `${BRAND[brand] || (brand ? esc(brand) : 'Card')}${last4 ? ' •••• ' + esc(last4) : ''}`;
const hhmm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
// Today comes live over the websocket; other days are fetched when picked
const isToday = () => !state.ordersDay || state.ordersDay === todayLondon();
const dayOrders = () => (isToday() ? state.orders : state.pastOrders || []);
function matches(o, q) {
  if (!q) return true;
  q = q.toLowerCase().replace(/^#/, '');
  return String(o.number) === q || (o.customer_name || '').toLowerCase().includes(q) || o.payments?.some((p) => p.card_last4 === q);
}
async function loadOrdersView() {
  if (state.orderFilter === 'tx') {
    state.tx = await api(`api/transactions?day=${state.ordersDay || todayLondon()}`).catch(() => []);
  } else if (!isToday()) {
    state.pastOrders = await api(`api/orders?day=${state.ordersDay}`).catch(() => []);
  }
  renderOrders();
}
function renderTransactions() {
  const q = $('#ordersQ').value.trim().toLowerCase().replace(/^#/, '');
  const list = (state.tx || []).filter((t) => !q || String(t.order_number) === q || (t.customer_name || '').toLowerCase().includes(q) || t.card_last4 === q);
  const total = list.reduce((s, t) => s + t.amount_pence, 0);
  $('#ordersNote').hidden = false;
  $('#ordersNote').textContent = `${list.length} transactions · ${gbp(total)} net (payments less refunds)`;
  $('#orderList').innerHTML = list.length ? list.map((t) => `
    <li class="tx-row ${t.type}">
      <span class="tx-time">${hhmm(t.at)}</span>
      <span class="tx-what"><b>${t.type === 'refund' ? 'Refund' : 'Payment'}</b> · #${t.order_number}${t.order_day !== (state.ordersDay || todayLondon()) ? ` <small>(${esc(t.order_day)})</small>` : ''}${t.customer_name ? ' · ' + esc(t.customer_name) : ''}
        <small>${t.method === 'card' ? cardName(t.card_brand, t.card_last4) : 'Cash'}${staffById(t.by) ? ' · ' + esc(staffById(t.by).name) : ''}${t.reason ? ' · ' + esc(t.reason) : ''}${t.how === 'card_machine' ? ' · done on card machine' : t.how === 'square' ? ' · back to card via Square' : t.how === 'sumup' ? ' · back to card via SumUp' : ''}</small></span>
      <span class="tx-amt">${t.amount_pence < 0 ? '−' + gbp(-t.amount_pence) : gbp(t.amount_pence)}</span>
      ${t.type === 'payment' ? `<button data-refund-order="${t.order_id}">Refund</button>` : '<span></span>'}
    </li>`).join('') : '<li class="meta">No payments or refunds on this day.</li>';
}
function renderOrders() {
  $('#openCount').textContent = state.orders.filter((o) => OPEN.includes(o.status)).length;
  $('#liveCount').textContent = isToday() ? `(${state.orders.filter((o) => SHOWN_OPEN.includes(o.status)).length})` : '';
  const sched = state.orders.filter((o) => o.status === 'scheduled').length;
  $('#schedCount').textContent = isToday() && sched ? `(${sched})` : '';
  if (state.orderFilter === 'tx') return renderTransactions();
  $('#ordersNote').hidden = isToday();
  $('#ordersNote').textContent = isToday() ? '' : `Showing ${new Date(state.ordersDay + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}`;
  const q = $('#ordersQ').value.trim();
  const list = dayOrders().filter((o) => (FILTERS[state.orderFilter] || null) === null || FILTERS[state.orderFilter].includes(o.status)).filter((o) => matches(o, q));
  if (state.orderFilter === 'scheduled') list.sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for)); // soonest first
  const from = state.orders.find((o) => o.id === state.linkFrom);
  const banner = from ? `<li class="link-banner"><span>Tap "Link here" on the order to join #${from.number} with</span><button data-linkcancel>Cancel</button></li>` : '';
  $('#orderList').innerHTML = banner + (list.length ? list.map((o) => `
    <li class="order-card ${state.linkFrom && state.linkFrom !== o.id ? 'link-target' : ''}">
      <div class="num">${o.number}</div>
      <div>
        <span class="status ${o.status}">${STATUS_LABEL[o.status] || o.status}</span>
        ${o.scheduled_for ? `<span class="due">For ${esc(dueText(o.scheduled_for))}</span>` : ''}
        ${staffById(o.taken_by) ? `<span class="staff-chip" style="--c:${esc(staffById(o.taken_by).colour || '')}">${esc(staffById(o.taken_by).name)}</span>` : ''}
        ${o.table_ref ? `<span class="grp">Table ${esc(o.table_ref)}</span>` : ''}
        ${o.group_id != null ? `<span class="grp">Linked: ${state.orders.filter((x) => x.group_id === o.group_id && x.id !== o.id).map((x) => '#' + x.number).join(' ')}</span>` : ''}
        <span class="meta">${new Date(o.created_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })} · ${TYPE_LABEL[o.order_type]}${o.customer_name ? ' · ' + esc(o.customer_name) : ''} · ${gbp(o.total_pence)} ${o.payment_method}</span>
        ${o.status === 'scheduled' ? `<div class="meta sched-note">Goes to the kitchen ${esc(dueText(new Date(Date.parse(o.scheduled_for) - leadMins() * 60000).toISOString()))}</div>` : ''}
        ${o.order_type === 'delivery' ? `<div class="addr">${esc(o.delivery_address)} · ${esc(ukPhone(o.customer_phone))}</div>` : ''}
        ${o.discount_pence ? `<div class="meta">${o.discount_kind === 'comp' ? 'Comped' : 'Discount −' + gbp(o.discount_pence)} · ${esc(o.discount_reason || '')}</div>` : ''}
        ${o.loyalty_reward_pence ? `<div class="meta">Loyalty reward −${gbp(o.loyalty_reward_pence)}</div>` : ''}
        ${o.payments && o.payments.length > 1 ? `<div class="meta">Paid ${o.payments.map((p) => gbp(p.amount_pence) + ' ' + p.method).join(', ')}</div>` : ''}
        ${o.remaining_pence > 0 && o.status !== 'cancelled' ? `<div class="meta refund-due">Still to pay ${gbp(o.remaining_pence)}</div>` : ''}
        ${o.amendments?.length ? `<div class="meta amended">Amended ${o.amendments.map((a) => hhmm(a.at)).join(', ')}</div>` : ''}
        ${o.status === 'cancelled' && o.void_reason ? `<div class="meta">Void · ${esc(o.void_reason)}</div>` : ''}
        ${o.refunded_pence ? `<div class="meta refunded">Refunded ${gbp(o.refunded_pence)} · ${o.refunds.map((r) => esc(r.reason)).filter((v, i, a) => a.indexOf(v) === i).join(', ')}</div>` : ''}
        ${o.status === 'cancelled' && o.refundable_pence > 0 ? `<div class="meta refund-due">Refund due ${gbp(o.refundable_pence)}</div>` : ''}
        <div class="items-line">${liveLines(o).map((l) => `${l.quantity}× ${esc(l.name)}${l.modifiers.length ? ` <span class="meta">(${l.modifiers.map((m) => esc(m.name)).join(', ')})</span>` : ''}${l.notes ? ` <span class="meta">“${esc(l.notes)}”</span>` : ''}`).join(' · ')}</div>
      </div>
      <div class="acts">
        ${NEXT[o.status] ? `<button data-o="${o.id}" data-s="${NEXT[o.status]}">${NEXT_LABEL[o.status]}</button>` : ''}
        ${o.status === 'scheduled' ? `<button data-release="${o.id}">Send to kitchen now</button>` : ''}
        ${o.scheduled_for && ['scheduled', 'pending_payment', 'new'].includes(o.status) ? `<button data-resched="${o.id}">Change time</button>` : ''}
        ${o.remaining_pence > 0 && o.status !== 'cancelled' ? `<button data-pay-order="${o.id}">Take ${o.status === 'pending_payment' ? 'payment' : gbp(o.remaining_pence)}</button>` : ''}
        ${AMENDABLE.includes(o.status) && isToday() ? `<button data-amend-order="${o.id}">Amend</button>` : ''}
        ${o.status === 'pending_payment' && !o.paid_pence ? `<button data-comp-order="${o.id}">Comp</button>` : ''}
        ${o.refundable_pence > 0 ? `<button data-refund-order="${o.id}">Refund</button>` : ''}
        ${o.status !== 'pending_payment' ? `<button data-print="${o.id}">Print</button><button data-receipt="${o.id}">Receipt</button>` : ''}
        ${o.status !== 'cancelled' && isToday() ? `<button data-void-order="${o.id}">Void</button>` : ''}
        ${state.linkFrom && state.linkFrom !== o.id && OPEN.includes(o.status) ? `<button data-linkto="${o.id}">Link here</button>` : ''}
        ${!state.linkFrom && OPEN.includes(o.status) && isToday() ? `<button data-linkfrom="${o.id}">Link…</button>` : ''}
        ${!state.linkFrom && o.group_id != null ? `<button data-unlink="${o.id}">Unlink</button>` : ''}
      </div>
    </li>`).join('') : `<li class="meta">${q ? 'No orders match.' : 'No orders here.'}</li>`);
}
$('#ordersBtn').onclick = () => {
  $('#ordersDay').value = state.ordersDay || todayLondon(); $('#ordersDay').max = todayLondon();
  loadOrdersView(); $('#ordersDialog').showModal();
};
$('#ordersDay').addEventListener('change', () => { state.ordersDay = $('#ordersDay').value || null; state.linkFrom = null; loadOrdersView(); });
$('#ordersQ').addEventListener('input', renderOrders);
$('#ordersClose').onclick = () => { state.linkFrom = null; $('#ordersDialog').close(); };
$('#orderFilter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-f]'); if (!b) return;
  state.orderFilter = b.dataset.f;
  document.querySelectorAll('#orderFilter button').forEach((x) => x.classList.toggle('on', x === b));
  loadOrdersView();
});
$('#orderList').addEventListener('click', async (e) => {
  const rl = e.target.closest('[data-release]');
  if (rl) {
    rl.disabled = true;
    try { await api(`api/orders/${rl.dataset.release}/release`, { method: 'POST' }); } catch (err) { toast(err.message); rl.disabled = false; }
    return;
  }
  const rs = e.target.closest('[data-resched]');
  if (rs) { openResched(dayOrders().find((x) => x.id === Number(rs.dataset.resched))); return; }
  const rc = e.target.closest('[data-receipt]');
  if (rc) { openReceipt(rc.dataset.receipt); return; }
  const pr = e.target.closest('[data-print]');
  if (pr) { printReceipt(pr.dataset.print); return; }
  const am = e.target.closest('[data-amend-order]');
  if (am) { startAmend(await api(`api/orders/${am.dataset.amendOrder}`), am); return; }
  const rf = e.target.closest('[data-refund-order]');
  if (rf) { openRefund(await api(`api/orders/${rf.dataset.refundOrder}`)); return; }
  const act = e.target.closest('[data-pay-order],[data-comp-order],[data-void-order]');
  if (act) {
    const o = dayOrders().find((x) => x.id === Number(act.dataset.payOrder || act.dataset.compOrder || act.dataset.voidOrder));
    if (!o) return;
    if (act.dataset.payOrder) { $('#ordersDialog').close(); openSplit(await api(`api/orders/${o.id}`)); }
    else openReason(act.dataset.compOrder ? 'comp' : 'void', await api(`api/orders/${o.id}`));
    return;
  }
  const l = e.target.closest('[data-linkfrom],[data-linkto],[data-unlink],[data-linkcancel]');
  if (l) {
    try {
      if (l.dataset.linkfrom) state.linkFrom = Number(l.dataset.linkfrom);
      else if (l.dataset.linkcancel != null) state.linkFrom = null;
      else if (l.dataset.linkto) {
        await api(`api/orders/${state.linkFrom}/link`, { method: 'POST', body: JSON.stringify({ to_order_id: Number(l.dataset.linkto) }) });
        state.linkFrom = null;
      } else if (l.dataset.unlink) await api(`api/orders/${l.dataset.unlink}/link`, { method: 'DELETE' });
    } catch (err) { l.textContent = err.message; }
    renderOrders();
    return;
  }
  const b = e.target.closest('[data-o]'); if (!b) return;
  b.disabled = true;
  try { await api(`api/orders/${b.dataset.o}`, { method: 'PATCH', body: JSON.stringify({ status: b.dataset.s }) }); }
  catch (err) { b.disabled = false; b.textContent = err.message; }
});

// ---------- Discount ----------
const disc = { kind: null, value: null, label: null, reason: null };
const PRESETS = [['10%', 'percent', 10], ['20%', 'percent', 20], ['50%', 'percent', 50], ['£1 off', 'amount', 100], ['£2 off', 'amount', 200]];
function parsePounds(v) { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n * 100) : null; }
function renderDisc() {
  $('#discPresets').innerHTML = PRESETS.map(([label, kind, value]) => `<button type="button" data-preset="${label}" class="${disc.label === label ? 'on' : ''}">${label}</button>`).join('');
  renderChips('#discReasons', REASONS.discount, disc.reason);
  const sub = basketSubtotal();
  const ok = disc.kind && disc.value > 0 && (disc.kind === 'percent' ? disc.value <= 100 : disc.value <= sub);
  const reason = $('#discOther').value.trim() || disc.reason;
  $('#discPreview').textContent = ok ? `−${gbp(discountOf(sub, disc))} → ${gbp(sub - discountOf(sub, disc))}` : '';
  $('#discApply').disabled = !ok || !reason;
  $('#discApply').textContent = !ok ? 'Choose a discount' : !reason ? 'Reason needed' : 'Apply discount';
  $('#discError').hidden = true;
}
$('#discBtn').onclick = () => {
  Object.assign(disc, state.discount || { kind: null, value: null, label: null, reason: null });
  $('#discPct').value = ''; $('#discAmtIn').value = ''; $('#discOther').value = state.discount && !REASONS.discount.includes(state.discount.reason) ? state.discount.reason : '';
  renderDisc(); $('#discDialog').showModal();
};
$('#discPresets').addEventListener('click', (e) => {
  const b = e.target.closest('[data-preset]'); if (!b) return;
  const [label, kind, value] = PRESETS.find((p) => p[0] === b.dataset.preset);
  Object.assign(disc, { label, kind, value }); $('#discPct').value = ''; $('#discAmtIn').value = ''; renderDisc();
});
$('#discPct').addEventListener('input', () => { const v = parseInt($('#discPct').value, 10); $('#discAmtIn').value = ''; Object.assign(disc, { kind: 'percent', value: v || null, label: v ? `${v}%` : null }); renderDisc(); });
$('#discAmtIn').addEventListener('input', () => { const v = parsePounds($('#discAmtIn').value); $('#discPct').value = ''; Object.assign(disc, { kind: 'amount', value: v || null, label: v ? `${gbp(v)} off` : null }); renderDisc(); });
$('#discReasons').addEventListener('click', (e) => { const b = e.target.closest('[data-reason]'); if (!b) return; disc.reason = b.dataset.reason; $('#discOther').value = ''; renderDisc(); });
$('#discOther').addEventListener('input', () => { disc.reason = null; renderDisc(); });
$('#discCancel').onclick = () => $('#discDialog').close();
$('#discApply').onclick = () => {
  state.discount = { kind: disc.kind, value: disc.value, label: disc.label, reason: $('#discOther').value.trim() || disc.reason };
  $('#discDialog').close(); renderBasket();
};
$('#discRemove').onclick = () => { state.discount = null; renderBasket(); };

// ---------- Custom item ----------
// Something not on the menu. It's added to the order and, unless unticked, saved to the menu in the category it was
// made in (or another one picked here), so next time it's a normal button.
function openCustom() {
  $('#customName').value = ''; $('#customPrice').value = ''; $('#customError').hidden = true; $('#customSave').checked = true;
  $('#customCat').innerHTML = state.menu.categories.map((c) => `<option value="${c.id}" ${c.id === state.catId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  renderCustom(); $('#customDialog').showModal();
}
function renderCustom() {
  $('#customAdd').disabled = !$('#customName').value.trim() || parsePounds($('#customPrice').value) == null || parsePounds($('#customPrice').value) < 0;
  $('#customCat').disabled = !$('#customSave').checked;
  $('#customAdd').textContent = $('#customSave').checked ? 'Add and save' : 'Add';
}
['#customName', '#customPrice'].forEach((id) => $(id).addEventListener('input', renderCustom));
$('#customSave').addEventListener('change', renderCustom);
$('#customCancel').onclick = () => $('#customDialog').close();
$('#customAdd').onclick = async () => {
  const name = $('#customName').value.trim(), price = parsePounds($('#customPrice').value);
  if (!$('#customSave').checked) {
    addToBasket({ id: null, custom: true, name, price_pence: price, modifier_groups: [] }, [], 1, ''); $('#customDialog').close(); return;
  }
  $('#customAdd').disabled = true;
  try {
    const { item, menu } = await api('api/items', { method: 'POST', body: JSON.stringify({ category_id: Number($('#customCat').value), name, price_pence: price }) });
    state.menu = menu; renderCats(); renderItems();
    addToBasket(item, [], 1, ''); $('#customDialog').close();
  } catch (err) {
    $('#customError').textContent = err.message; $('#customError').hidden = false; $('#customAdd').disabled = false;
  }
};

// ---------- Amend an order in the kitchen ----------
// Loads the order into the basket; staff change it with the normal menu and basket, then Save changes.
// The kitchen screen shows what changed. If the bill goes up we take the extra; if down, offer a refund.
const AMENDABLE = ['scheduled', 'new', 'preparing', 'ready'];
const lineSig = (modIds, qty, notes) => `${[...modIds].sort((a, b) => a - b).join(',')}|${qty}|${notes || ''}`;
function startAmend(order, btn) {
  if (state.basket.length && !state.amend) { if (btn) btn.textContent = 'Clear the basket first'; return; }
  const items = new Map(state.menu.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
  state.basket = liveLines(order).map((l) => {
    const menuItem = l.item_id != null ? items.get(l.item_id) : null;
    const modsTotal = l.modifiers.reduce((t, m) => t + m.price_pence, 0);
    const item = menuItem || { id: l.item_id, custom: l.item_id == null, name: l.name, price_pence: l.unit_price_pence - modsTotal, modifier_groups: [] };
    const allMods = new Map((menuItem?.modifier_groups || []).flatMap((g) => g.modifiers).map((m) => [m.id, m]));
    const mods = l.modifiers.map((m) => allMods.get(m.modifier_id) || { id: m.modifier_id, name: m.name, price_pence: m.price_pence });
    return { key: String(++lineSeq), sig: `orig:${l.id}`, item, mods, qty: l.quantity, notes: l.notes || '', unit: l.unit_price_pence, origin: l.id,
      was: lineSig(mods.map((m) => m.id), l.quantity, l.notes) };
  });
  state.amend = { order };
  state.discount = null;
  $('#ordersDialog').close();
  renderBasket();
}
function cancelAmend() { state.amend = null; state.basket = []; renderBasket(); }
async function saveAmend() {
  const o = state.amend.order;
  const kept = new Set(state.basket.filter((l) => l.origin).map((l) => l.origin));
  const body = {
    remove: liveLines(o).filter((l) => !kept.has(l.id)).map((l) => l.id),
    change: state.basket.filter((l) => l.origin && lineSig(l.mods.map((m) => m.id), l.qty, l.notes) !== l.was)
      .map((l) => ({ line_id: l.origin, quantity: l.qty, modifier_ids: l.mods.map((m) => m.id), notes: l.notes || null })),
    add: state.basket.filter((l) => !l.origin).map((l) => (l.item.custom
      ? { custom_name: l.item.name, custom_price_pence: l.item.price_pence, quantity: l.qty, notes: l.notes }
      : { item_id: l.item.id, quantity: l.qty, modifier_ids: l.mods.map((m) => m.id), notes: l.notes })),
    by: staffById(state.takenBy) ? state.takenBy : undefined,
  };
  if (!body.remove.length && !body.change.length && !body.add.length) { cancelAmend(); return; }
  $('#payBtn').disabled = true;
  try {
    const saved = await api(`api/orders/${o.id}/amend`, { method: 'POST', body: JSON.stringify(body) });
    cancelAmend();
    if (saved.remaining_pence > 0) openSplit(saved);
    else if (saved.refund_due_pence > 0) openRefund(saved, 'Order amended', saved.refund_due_pence);
    else {
      $('#doneNumber').textContent = saved.number; $('#doneCustomer').hidden = true;
      $('#doneDetail').textContent = `Changes sent to the kitchen · total ${gbp(saved.total_pence)}, nothing to pay or refund`;
      $('#doneDialog').showModal();
    }
  } catch (err) {
    $('#payBtn').disabled = false; $('#amendText').textContent = err.message;
  }
}
$('#amendCancel').onclick = cancelAmend;

// ---------- Split bill ----------
// The order is saved first (pending_payment), then paid in parts: equally, by item, or any amount.
const split = { order: null, mode: null, ways: null, items: new Set(), paidLines: {} };
function openSplit(order) {
  split.order = order; split.mode = null; split.ways = null; split.items = new Set();
  split.paidLines[order.id] ??= new Set();
  $('#splitAmount').value = ''; $('#splitGiven').value = ''; $('#splitCash').hidden = true; $('#splitError').hidden = true;
  // Already in the kitchen (an amendment added items): just take what's owed
  const topUp = order.status !== 'pending_payment';
  $('#splitDialog').querySelector('h2').firstChild.textContent = topUp ? 'Take payment ' : 'Split bill ';
  if (topUp) { split.mode = 'amount'; $('#splitAmount').value = (order.remaining_pence / 100).toFixed(2); }
  renderSplit();
  if (!$('#splitDialog').open) $('#splitDialog').showModal();
}
function splitPart() {
  const o = split.order; const left = o.remaining_pence;
  if (split.mode === 'equal') return Math.min(left, Math.ceil(o.total_pence / split.ways));
  if (split.mode === 'items') {
    const ratio = o.subtotal_pence ? o.total_pence / o.subtotal_pence : 1; // share any discount fairly
    const sum = o.lines.filter((l) => split.items.has(l.id)).reduce((t, l) => t + l.line_total_pence, 0);
    return Math.min(left, Math.round(sum * ratio));
  }
  if (split.mode === 'amount') return Math.min(left, parsePounds($('#splitAmount').value) || 0);
  return 0;
}
function renderSplit() {
  const o = split.order; const part = splitPart();
  $('#splitNum').textContent = `#${o.number}`;
  $('#splitLeft').textContent = `${gbp(o.remaining_pence)} left`;
  $('#splitSummary').textContent = `Bill ${gbp(o.total_pence)}` + (o.payments.length ? ` · paid so far ${o.payments.map((p) => gbp(p.amount_pence) + ' ' + p.method).join(', ')}` : '');
  $('#splitEqual').innerHTML = [2, 3, 4, 5, 6].map((n) => `<button type="button" data-ways="${n}" class="${split.mode === 'equal' && split.ways === n ? 'on' : ''}">${n} ways · ${gbp(Math.ceil(o.total_pence / n))}</button>`).join('');
  const paid = split.paidLines[o.id];
  $('#splitItems').innerHTML = liveLines(o).map((l) => `<li><button type="button" data-line="${l.id}" class="${split.items.has(l.id) ? 'on' : ''}" ${paid.has(l.id) ? 'disabled' : ''}>
    <span>${l.quantity}× ${esc(l.name)}${paid.has(l.id) ? ' · paid' : ''}</span><span>${gbp(l.line_total_pence)}</span></button></li>`).join('');
  $('#splitPart').textContent = gbp(part);
  const given = parsePounds($('#splitGiven').value);
  $('#splitChange').textContent = gbp(given != null && given >= part ? given - part : 0);
  const cashOpen = !$('#splitCash').hidden;
  $('#splitCashBtn').disabled = part <= 0 || (cashOpen && (given == null || given < part));
  $('#splitCashBtn').textContent = cashOpen ? `Confirm cash ${gbp(part)}` : 'Pay part by cash';
  $('#splitCashBtn').className = cashOpen ? 'primary' : 'ghost';
  $('#splitCardBtn').disabled = part <= 0;
  $('#splitCardBtn').textContent = `Pay ${gbp(part)} by card`;
}
$('#splitEqual').addEventListener('click', (e) => { const b = e.target.closest('[data-ways]'); if (!b) return; split.mode = 'equal'; split.ways = Number(b.dataset.ways); split.items.clear(); $('#splitAmount').value = ''; renderSplit(); });
$('#splitItems').addEventListener('click', (e) => {
  const b = e.target.closest('[data-line]'); if (!b) return;
  const id = Number(b.dataset.line); split.items.has(id) ? split.items.delete(id) : split.items.add(id);
  split.mode = split.items.size ? 'items' : null; $('#splitAmount').value = ''; renderSplit();
});
$('#splitAmount').addEventListener('input', () => { split.mode = 'amount'; split.items.clear(); renderSplit(); });
$('#splitGiven').addEventListener('input', renderSplit);
$('#splitQuick').addEventListener('click', (e) => { const b = e.target.closest('[data-cash]'); if (!b) return; $('#splitGiven').value = (Number(b.dataset.cash) / 100).toFixed(2); renderSplit(); });
$('#splitClose').onclick = () => $('#splitDialog').close(); // the order stays "to pay" in Today's orders
async function splitPaid(order) {
  if (split.mode === 'items') split.items.forEach((id) => split.paidLines[order.id].add(id));
  $('#splitDialog').close();
  afterPayment(order);
}
$('#splitCashBtn').onclick = async () => {
  const part = splitPart();
  if ($('#splitCash').hidden) {
    const notes = [500, 1000, 2000, 5000].filter((n) => n >= part).slice(0, 3);
    $('#splitQuick').innerHTML = [`<button type="button" data-cash="${part}">Exact</button>`, ...notes.map((n) => `<button type="button" data-cash="${n}">${gbp(n)}</button>`)].join('');
    $('#splitCash').hidden = false; renderSplit(); return;
  }
  try {
    const order = await api(`api/orders/${split.order.id}/payments`, { method: 'POST', body: JSON.stringify({ method: 'cash', amount_pence: part, cash_tendered_pence: parsePounds($('#splitGiven').value), taken_by: state.takenBy || undefined }) });
    splitPaid(order);
  } catch (err) { $('#splitError').textContent = err.message; $('#splitError').hidden = false; }
};
$('#splitCardBtn').onclick = async () => {
  const part = splitPart();
  try {
    if (state.cardMode === 'manual') {
      const order = await api(`api/orders/${split.order.id}/payments`, { method: 'POST', body: JSON.stringify({ method: 'card', amount_pence: part, taken_by: state.takenBy || undefined }) });
      splitPaid(order);
    } else {
      if (split.mode === 'items') split.items.forEach((id) => split.paidLines[split.order.id].add(id));
      $('#splitDialog').close(); startCard(split.order, part);
    }
  } catch (err) { $('#splitError').textContent = err.message; $('#splitError').hidden = false; }
};

// ---------- Void / comp an existing order ----------
const reasonCtx = { mode: null, order: null, reason: null };
function openReason(mode, order) {
  Object.assign(reasonCtx, { mode, order, reason: null });
  $('#voidOther').value = ''; $('#voidError').hidden = true; $('#voidRefund').hidden = true;
  $('#voidNum').textContent = `#${order.number}`;
  $('#voidTotal').textContent = gbp(order.total_pence);
  $('#voidDialog').querySelector('h2').firstChild.textContent = mode === 'comp' ? 'Comp order ' : 'Void order ';
  $('#voidDialog').querySelector('.notes').textContent = mode === 'comp' ? 'Why is it comped?' : 'Why is it voided?';
  if (mode === 'void' && order.paid_pence) {
    $('#voidRefund').textContent = `Refund ${gbp(order.paid_pence)} to the customer: ${order.payments.map((p) => gbp(p.amount_pence) + ' ' + p.method).join(', ')}. Card money goes back from the refund screen that opens next.`;
    $('#voidRefund').hidden = false;
  }
  renderReason(); $('#voidDialog').showModal();
}
function renderReason() {
  renderChips('#voidReasons', REASONS[reasonCtx.mode], reasonCtx.reason);
  const why = $('#voidOther').value.trim() || reasonCtx.reason;
  $('#voidConfirm').disabled = !why;
  $('#voidConfirm').textContent = !why ? 'Reason needed' : reasonCtx.mode === 'comp' ? 'Comp order' : 'Void order';
}
$('#voidReasons').addEventListener('click', (e) => { const b = e.target.closest('[data-reason]'); if (!b) return; reasonCtx.reason = b.dataset.reason; $('#voidOther').value = ''; renderReason(); });
$('#voidOther').addEventListener('input', () => { reasonCtx.reason = null; renderReason(); });
$('#voidCancel').onclick = () => $('#voidDialog').close();
$('#voidConfirm').onclick = async () => {
  const reason = $('#voidOther').value.trim() || reasonCtx.reason;
  try {
    const o = await api(`api/orders/${reasonCtx.order.id}/${reasonCtx.mode}`, { method: 'POST', body: JSON.stringify({ reason, by: state.takenBy || undefined }) });
    $('#voidDialog').close();
    if (reasonCtx.mode === 'comp') showDone(o);
    // Voided a paid order: go straight to giving the money back
    else if (o.refund_due_pence > 0) openRefund(await api(`api/orders/${o.id}`), reason);
  } catch (err) { $('#voidError').textContent = err.message; $('#voidError').hidden = false; }
};

// ---------- Refunds ----------
// Full, part or by item. Card money goes back to the card through Square when the till took it;
// otherwise staff refund on the card machine. Cash comes out of the till.
const rf = { order: null, mode: 'all', items: new Set(), from: null, reason: null, busy: false };
function openRefund(order, reason = null, amount = null) {
  Object.assign(rf, { order, mode: amount ? 'amount' : 'all', items: new Set(), from: null, reason: REASONS.refund.includes(reason) ? reason : null, busy: false });
  $('#refundOther').value = reason && !REASONS.refund.includes(reason) ? reason : '';
  $('#refundAmount').value = amount ? (amount / 100).toFixed(2) : ''; $('#refundError').hidden = true; $('#refundDone').hidden = true;
  $('#refundConfirm').hidden = false; $('#refundCancel').textContent = 'Back';
  renderRefund(); $('#refundDialog').showModal();
}
function refundPart() {
  const o = rf.order;
  const pool = rf.from ? o.payments.filter((p) => p.id === rf.from) : o.payments;
  const max = pool.reduce((t, p) => t + p.refundable_pence, 0);
  let want = 0;
  if (rf.mode === 'all') want = max;
  if (rf.mode === 'amount') want = parsePounds($('#refundAmount').value) || 0;
  if (rf.mode === 'items') {
    const ratio = o.subtotal_pence ? o.total_pence / o.subtotal_pence : 1; // share any discount fairly
    want = Math.round(o.lines.filter((l) => rf.items.has(l.id)).reduce((t, l) => t + l.line_total_pence, 0) * ratio);
  }
  return { want, amount: Math.min(want, max), max };
}
// Same order as the server: most recent payment first, unless one is picked
function refundPlan(amount) {
  const pool = rf.from ? rf.order.payments.filter((p) => p.id === rf.from) : [...rf.order.payments].reverse();
  let left = amount; const plan = [];
  for (const p of pool) { const take = Math.min(left, p.refundable_pence); if (take > 0) { plan.push([p, take]); left -= take; } }
  return plan;
}
const viaProvider = () => ['terminal', 'sumup', 'simulate', 'square_app'].includes(state.cardMode);
const providerName = () => state.cardProvider || 'Square';
function renderRefund() {
  const o = rf.order; const { want, amount, max } = refundPart();
  $('#refundNum').textContent = `#${o.number}`;
  $('#refundAmt').textContent = gbp(amount);
  $('#refundSummary').textContent = `Paid ${gbp(o.paid_pence)}${o.refunded_pence ? ` · already refunded ${gbp(o.refunded_pence)}` : ''} · ${gbp(o.refundable_pence)} can be refunded`;
  $('#refundAll').innerHTML = `<button type="button" data-rmode="all" class="${rf.mode === 'all' ? 'on' : ''}">Everything · ${gbp(max)}</button>`;
  const lineRefunded = new Set(o.refunds.flatMap((r) => r.line_ids || []));
  $('#refundItems').innerHTML = liveLines(o).map((l) => `<li><button type="button" data-rline="${l.id}" class="${rf.items.has(l.id) ? 'on' : ''}" ${lineRefunded.has(l.id) ? 'disabled' : ''}>
    <span>${l.quantity}× ${esc(l.name)}${lineRefunded.has(l.id) ? ' · refunded' : ''}</span><span>${gbp(l.line_total_pence)}</span></button></li>`).join('');
  const payable = o.payments.filter((p) => p.refundable_pence > 0);
  $('#refundFrom').innerHTML = (payable.length > 1 ? [`<button type="button" data-rfrom="" class="${rf.from == null ? 'on' : ''}">Most recent first</button>`] : [])
    .concat(payable.map((p) => `<button type="button" data-rfrom="${p.id}" class="${rf.from === p.id || payable.length === 1 ? 'on' : ''}">${p.method === 'card' ? cardName(p.card_brand, p.card_last4) : 'Cash'} · ${gbp(p.refundable_pence)}</button>`)).join('');
  renderChips('#refundReasons', REASONS.refund, rf.reason);
  const why = $('#refundOther').value.trim() || rf.reason;
  const plan = refundPlan(amount);
  $('#refundPlan').innerHTML = !amount ? '' : 'Goes back: ' + plan.map(([p, a]) => p.method === 'cash'
    ? `<b>${gbp(a)} cash</b> from the till`
    : `<b>${gbp(a)}</b> to ${cardName(p.card_brand, p.card_last4)} ${viaProvider() && !/^card-/.test(p.card_payment_id || '') ? 'through ' + providerName() : 'on the card machine (do it there too)'}`).join(' and ')
    + (want > max ? ` <span class="error">· only ${gbp(max)} can come from there</span>` : '');
  $('#refundConfirm').disabled = rf.busy || !amount || !why;
  $('#refundConfirm').textContent = rf.busy ? 'Refunding…' : !amount ? 'Choose what to refund' : !why ? 'Reason needed' : `Refund ${gbp(amount)}`;
}
$('#refundAll').addEventListener('click', (e) => { if (!e.target.closest('[data-rmode]')) return; rf.mode = 'all'; rf.items.clear(); $('#refundAmount').value = ''; renderRefund(); });
$('#refundItems').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rline]'); if (!b) return;
  const id = Number(b.dataset.rline); rf.items.has(id) ? rf.items.delete(id) : rf.items.add(id);
  rf.mode = rf.items.size ? 'items' : 'all'; $('#refundAmount').value = ''; renderRefund();
});
$('#refundAmount').addEventListener('input', () => { rf.mode = $('#refundAmount').value ? 'amount' : 'all'; rf.items.clear(); renderRefund(); });
$('#refundFrom').addEventListener('click', (e) => { const b = e.target.closest('[data-rfrom]'); if (!b) return; rf.from = b.dataset.rfrom ? Number(b.dataset.rfrom) : null; renderRefund(); });
$('#refundReasons').addEventListener('click', (e) => { const b = e.target.closest('[data-reason]'); if (!b) return; rf.reason = b.dataset.reason; $('#refundOther').value = ''; renderRefund(); });
$('#refundOther').addEventListener('input', () => { rf.reason = null; renderRefund(); });
$('#refundCancel').onclick = () => { $('#refundDialog').close(); if ($('#ordersDialog').open) loadOrdersView(); };
$('#refundConfirm').onclick = async () => {
  const { amount } = refundPart();
  rf.busy = true; renderRefund();
  try {
    const before = new Set(rf.order.refunds.map((r) => r.id));
    const o = await api(`api/orders/${rf.order.id}/refunds`, { method: 'POST', body: JSON.stringify({
      amount_pence: amount, payment_id: rf.from ?? undefined, reason: $('#refundOther').value.trim() || rf.reason,
      by: staffById(state.takenBy) ? state.takenBy : undefined, line_ids: rf.mode === 'items' ? [...rf.items] : undefined }) });
    const fresh = o.refunds.filter((r) => !before.has(r.id));
    const pay = (r) => o.payments.find((p) => p.id === r.payment_id);
    $('#refundDone').innerHTML = '<b>Refund recorded.</b><ul>' + fresh.map((r) => `<li>${r.how === 'cash' ? `Give <b>${gbp(r.amount_pence)} cash</b> back from the till.`
      : ['square', 'sumup'].includes(r.how) ? `<b>${gbp(r.amount_pence)}</b> sent back to ${cardName(pay(r)?.card_brand, pay(r)?.card_last4)} by ${r.how === 'sumup' ? 'SumUp' : 'Square'}${r.square_status === 'pending' ? ' (shows on their statement in a few days)' : ''}.`
      : `Now refund <b>${gbp(r.amount_pence)}</b> on the card machine${state.cardMode === 'square_app' ? ' or in the Square app' : ''}.`}</li>`).join('') + '</ul>';
    $('#refundDone').hidden = false; $('#refundConfirm').hidden = true; $('#refundCancel').textContent = 'Done';
    rf.order = o; rf.busy = false;
    if (!isToday() && state.pastOrders) state.pastOrders = state.pastOrders.map((x) => (x.id === o.id ? o : x));
  } catch (err) {
    rf.busy = false; $('#refundError').textContent = err.message; $('#refundError').hidden = false; renderRefund();
  }
};

// ---------- End of day ----------
$('#reportBtn').onclick = async () => {
  try {
    const r = await api(`api/reports/day?day=${state.ordersDay || todayLondon()}`);
    $('#reportDay').textContent = new Date(r.day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
    const t = r.takings_pence;
    const tile = (label, value, sub = '') => `<div><small>${label}</small><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
    $('#reportBody').innerHTML = `<div class="report-grid">
      ${tile('Net sales', gbp(r.net_pence), `${r.orders} orders · avg ${gbp(r.average_pence)}`)}
      ${tile('Cash taken', gbp(t.cash || 0), r.voids.refunded_pence.cash ? `refund due ${gbp(r.voids.refunded_pence.cash)}` : '')}
      ${tile('Card taken', gbp(t.card || 0), r.voids.refunded_pence.card ? `refund due ${gbp(r.voids.refunded_pence.card)}` : '')}
      ${tile('Discounts', gbp(r.discounts.pence), `${r.discounts.count} orders`)}
      ${tile('Comps', gbp(r.comps.pence), `${r.comps.count} orders`)}
      ${r.refunds ? tile('Refunds', gbp(r.refunds.pence), `${r.refunds.count} · cash ${gbp(r.refunds.by_method.cash || 0)} · card ${gbp(r.refunds.by_method.card || 0)}`) : ''}
      ${r.loyalty_rewards ? tile('Loyalty rewards', gbp(r.loyalty_rewards.pence), `${r.loyalty_rewards.count} orders`) : ''}
      ${tile('Voids', gbp(r.voids.pence), `${r.voids.count} orders`)}
    </div>
    <table class="report-table"><tbody>
      <tr><td>Gross (before discounts)</td><td>${gbp(r.gross_pence)}</td></tr>
      ${Object.entries(r.by_type).map(([k, v]) => `<tr><td>${TYPE_LABEL[k] || esc(k)} · ${v.orders} orders</td><td>${gbp(v.total_pence)}</td></tr>`).join('')}
      ${r.unpaid_pence ? `<tr><td>Unpaid (pay later)</td><td>${gbp(r.unpaid_pence)}</td></tr>` : ''}
      ${r.vat ? r.vat.rates.map((v) => `<tr><td>VAT at ${v.rate_bp / 100}% on ${gbp(v.sales_pence)} sales</td><td>${gbp(v.sales_vat_pence)}</td></tr>`).join('') : ''}
      ${r.vat?.refunds_vat_pence ? `<tr><td>VAT on refunds</td><td>−${gbp(r.vat.refunds_vat_pence)}</td></tr>` : ''}
      ${r.vat ? `<tr><td><b>VAT due</b></td><td><b>${gbp(r.vat.vat_pence)}</b></td></tr>` : ''}
    </tbody></table>`;
    $('#reportDialog').showModal();
  } catch (err) { console.error(err); }
};
$('#reportClose').onclick = () => $('#reportDialog').close();

// ---------- Cash up ----------
// Float in the morning, paid in / out during the day, count the drawer at close, leave tomorrow's float coin by coin.
const cash = { status: null, counts: {}, leave: null, floatCounts: null, cardMachine: '', notes: '', countingFloat: false };
const coin = (p) => (p >= 100 ? '£' + p / 100 : p + 'p');
const who = (id) => (id ? esc(staffById(id)?.name || id) : '');
const totalOf = (c) => Object.entries(c || {}).reduce((t, [v, n]) => t + Number(v) * (Number(n) || 0), 0);
function cashErr(msg) { $('#cashError').textContent = msg || ''; $('#cashError').hidden = !msg; }

async function loadCash() {
  cash.status = await api('api/cash');
  if (!cash.leave) cash.leave = { ...cash.status.float_makeup };
  renderCash();
}

// A grid of notes and coins: one number box each, with the value underneath
function denomGrid(key, counts, note = () => '') {
  return `<div class="denoms" data-grid="${key}">${cash.status.denominations.map((d) => `<label><span>${coin(d)}</span><input inputmode="numeric" data-denom="${d}" value="${counts[d] || ''}" placeholder="0"><small>${note(d) || (counts[d] ? gbp(d * counts[d]) : '')}</small></label>`).join('')}</div>`;
}

function renderCash() {
  const st = cash.status, s = st.open;
  const counted = totalOf(cash.counts);
  const anyCount = Object.values(cash.counts).some((n) => Number(n) > 0);
  const expected = s ? s.expected_cash_pence : st.carried_float_pence;
  const variance = counted - expected;
  const floatPence = s ? s.float_pence : st.carried_float_pence;
  const leaveTotal = totalOf(cash.leave);
  const short = st.denominations.filter((d) => anyCount && (cash.leave[d] || 0) > (Number(cash.counts[d]) || 0));
  const bank = anyCount ? st.denominations.map((d) => [d, (Number(cash.counts[d]) || 0) - (cash.leave[d] || 0)]).filter(([, n]) => n > 0) : [];
  const usual = JSON.stringify(Object.entries(cash.leave).filter(([, n]) => n)) === JSON.stringify(Object.entries(st.float_makeup).filter(([, n]) => n));
  const row = (label, value, cls = '') => `<tr class="${cls}"><td>${label}</td><td>${value}</td></tr>`;
  const floatLine = s && s.float_confirmed
    ? `Started with <b>${gbp(s.float_pence)}</b>${s.opened_by ? ` · counted by ${who(s.opened_by)}` : ''} at ${hhmm(s.opened_at)}${s.float_pence !== s.float_carried_pence ? ` <span class="warn">(last cash up left ${gbp(s.float_carried_pence)})</span>` : ''}`
    : `<b>${gbp(floatPence)}</b> left in the drawer at the last cash up. <span class="muted">Not counted yet today.</span>`;
  const machine = cash.cardMachine === '' ? null : parsePounds(cash.cardMachine);
  const cardNet = s ? s.card_net_pence : 0;
  $('#cashBody').innerHTML = `
    <section class="cash-sec">
      <h3>1. Float</h3>
      <p>${floatLine}</p>
      ${cash.countingFloat ? `${denomGrid('float', cash.floatCounts, (d) => (st.carried_float_counts?.[d] ? `left ${st.carried_float_counts[d]}` : ''))}
        <div class="cash-inline"><b>Float counted: ${gbp(totalOf(cash.floatCounts))}</b>
        <button type="button" class="primary" id="cashFloatOk">Confirm float</button><button type="button" class="ghost" id="cashFloatCancel">Cancel</button></div>`
        : (!s || !s.float_confirmed ? `<button type="button" class="ghost" id="cashFloatCount">Count the float</button>` : '')}
    </section>
    <section class="cash-sec">
      <h3>2. Paid in and out of the drawer</h3>
      ${s && s.movements.length ? `<table class="report-table cash-moves"><tbody>${s.movements.map((m) => `<tr><td>${hhmm(m.at)} · ${m.kind === 'paid_out' ? 'Paid out' : 'Paid in'} · ${esc(m.reason)}${m.by ? ' · ' + who(m.by) : ''}</td>
        <td>${m.kind === 'paid_out' ? '−' : '+'}${gbp(m.amount_pence)} <button type="button" class="link" data-unmove="${m.id}" aria-label="Remove">✕</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">Nothing yet. Use this for cash taken out to buy things like milk, or change put in.</p>'}
      <div class="cash-inline">
        <select id="cashMoveKind"><option value="paid_out">Paid out</option><option value="paid_in">Paid in</option></select>
        <label>£ <input id="cashMoveAmt" inputmode="decimal" placeholder="0.00" size="6"></label>
        <input id="cashMoveWhy" placeholder="What for, e.g. milk" maxlength="80">
        <button type="button" class="ghost" id="cashMoveAdd">Add</button>
      </div>
    </section>
    <section class="cash-sec">
      <h3>3. What should be in the drawer</h3>
      <table class="report-table"><tbody>
        ${row('Float', gbp(floatPence))}
        ${row(`Cash sales${s ? ` · ${s.cash_sales.count}` : ''}`, '+' + gbp(s ? s.cash_sales.pence : 0))}
        ${row('Cash refunds', '−' + gbp(s ? s.cash_refunds.pence : 0))}
        ${row('Paid in', '+' + gbp(s ? s.paid_in_pence : 0))}
        ${row('Paid out', '−' + gbp(s ? s.paid_out_pence : 0))}
        ${row('<b>Expected</b>', `<b id="cashExpected">${gbp(expected)}</b>`, 'total')}
      </tbody></table>
    </section>
    <section class="cash-sec">
      <h3>4. Count the drawer</h3>
      ${denomGrid('count', cash.counts)}
      <div class="cash-result">
        <div><small>Counted</small><b>${gbp(counted)}</b></div>
        <div><small>Expected</small><b>${gbp(expected)}</b></div>
        <div class="${!anyCount ? '' : variance === 0 ? 'ok' : variance > 0 ? 'over' : 'short'}"><small>${!anyCount ? 'Over / short' : variance === 0 ? 'Spot on' : variance > 0 ? 'Over' : 'Short'}</small><b>${anyCount ? gbp(Math.abs(variance)) : '–'}</b></div>
      </div>
    </section>
    <section class="cash-sec">
      <h3>5. Cards</h3>
      <table class="report-table"><tbody>
        ${row(`Card sales${s ? ` · ${s.card_sales.count}` : ''}`, gbp(s ? s.card_sales.pence : 0))}
        ${row('Card refunds', '−' + gbp(s ? s.card_refunds.pence : 0))}
        ${row('<b>Card total</b>', `<b>${gbp(cardNet)}</b>`, 'total')}
      </tbody></table>
      <div class="cash-inline"><label>Card machine's end-of-day total (optional) £ <input id="cashMachine" inputmode="decimal" value="${esc(cash.cardMachine)}" size="8"></label>
        ${machine != null ? `<span class="${machine === cardNet ? 'ok' : 'short'}">${machine === cardNet ? 'Matches' : `Out by ${gbp(Math.abs(machine - cardNet))}`}</span>` : ''}</div>
    </section>
    <section class="cash-sec">
      <h3>6. Leave in the drawer for tomorrow</h3>
      <p class="muted">How many of each to leave. Change the numbers if you keep ending up with too many of one coin.</p>
      ${denomGrid('leave', cash.leave, (d) => (cash.leave[d] && short.includes(d) ? `<span class="short">only ${Number(cash.counts[d]) || 0} counted</span>` : ''))}
      <table class="report-table"><tbody>
        ${row('<b>Opening float for tomorrow</b>', `<b id="cashLeaveTotal">${gbp(leaveTotal)}</b>`, 'total')}
        ${anyCount ? row('Take out to bank', `<b>${gbp(Math.max(0, counted - leaveTotal))}</b>`) : ''}
      </tbody></table>
      ${bank.length ? `<p class="muted z-counts">To bank: ${bank.map(([d, n]) => `${n} × ${coin(d)}`).join(' · ')}</p>` : ''}
      <div class="cash-inline">
        <button type="button" class="ghost" id="cashLeaveSave" ${usual ? 'disabled' : ''}>${usual ? 'This is the usual float' : 'Save as the usual float'}</button>
        ${usual ? '' : '<button type="button" class="ghost" id="cashLeaveReset">Back to the usual float</button>'}
      </div>
      <input id="cashNotes" class="cash-notes" placeholder="Notes (optional), e.g. why it's short" maxlength="200" value="${esc(cash.notes)}">
    </section>
    <footer><span class="muted">${st.last_cashup ? `Last cash up: ${new Date(st.last_cashup.closed_at).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}` : ''}</span>
      <button type="button" class="primary" id="cashCloseTill" ${anyCount && !short.length && leaveTotal <= counted ? '' : 'disabled'}>Cash up and close the till</button></footer>`;
}

$('#cashBtn').onclick = async () => {
  Object.assign(cash, { counts: {}, leave: null, floatCounts: null, cardMachine: '', notes: '', countingFloat: false });
  cashErr();
  try { await loadCash(); $('#cashDialog').showModal(); } catch (err) { console.error(err); }
};
$('#cashClose').onclick = () => $('#cashDialog').close();

// Typing in a box re-renders the totals, then puts the cursor back where it was
$('#cashBody').addEventListener('input', (e) => {
  const d = e.target.dataset.denom, grid = e.target.closest('[data-grid]')?.dataset.grid;
  if (d) {
    const target = grid === 'leave' ? cash.leave : grid === 'float' ? cash.floatCounts : cash.counts;
    const n = e.target.value.replace(/\D/g, '');
    if (n) target[d] = Number(n); else delete target[d];
  } else if (e.target.id === 'cashMachine') cash.cardMachine = e.target.value;
  else if (e.target.id === 'cashNotes') { cash.notes = e.target.value; return; }
  else return;
  const id = e.target.id, pos = e.target.selectionStart;
  renderCash();
  const again = d ? $(`[data-grid="${grid}"] [data-denom="${d}"]`) : $('#' + id);
  if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { /* not a text box */ } }
});

$('#cashBody').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.id === 'cashBack') return renderCash();
  const tr = t.closest('[data-z]');
  if (tr) { try { showZ(await api(`api/cashups/${tr.dataset.z}`)); } catch (err) { cashErr(err.message); } return; }
  cashErr();
  try {
    if (t.id === 'cashFloatCount') { cash.countingFloat = true; cash.floatCounts = { ...(cash.status.carried_float_counts || {}) }; renderCash(); return; }
    if (t.id === 'cashFloatCancel') { cash.countingFloat = false; renderCash(); return; }
    if (t.id === 'cashFloatOk') {
      cash.status = await api('api/cash/open', { method: 'POST', body: JSON.stringify({ counts: cash.floatCounts, by: state.takenBy }) });
      cash.countingFloat = false; renderCash(); return;
    }
    if (t.id === 'cashMoveAdd') {
      const p = parsePounds($('#cashMoveAmt').value);
      if (!p || p <= 0) return cashErr('Enter an amount');
      cash.status = await api('api/cash/movements', { method: 'POST', body: JSON.stringify({ kind: $('#cashMoveKind').value, amount_pence: p, reason: $('#cashMoveWhy').value, by: state.takenBy }) });
      renderCash(); return;
    }
    if (t.dataset.unmove) { cash.status = await api(`api/cash/movements/${t.dataset.unmove}`, { method: 'DELETE' }); renderCash(); return; }
    if (t.id === 'cashLeaveSave') {
      const out = await api('api/cash/float-makeup', { method: 'PUT', body: JSON.stringify({ counts: cash.leave }) });
      cash.status.float_makeup = out.float_makeup; renderCash(); return;
    }
    if (t.id === 'cashLeaveReset') { cash.leave = { ...cash.status.float_makeup }; renderCash(); return; }
    if (t.id === 'cashCloseTill') {
      const machine = cash.cardMachine === '' ? null : parsePounds(cash.cardMachine);
      const z = await api('api/cash/close', { method: 'POST', body: JSON.stringify({ counts: cash.counts, float_counts: cash.leave, card_machine_pence: machine, notes: cash.notes, by: state.takenBy }) });
      $('#cashDialog').close();
      showZ(z);
    }
  } catch (err) { cashErr(err.message); }
});

// Admin (top bar): paid in/out, cash up, past cash ups, end of day. Picking one closes Admin and opens it.
$('#adminBtn').onclick = () => $('#adminDialog').showModal();
$('#adminClose').onclick = () => $('#adminDialog').close();
$('#adminDialog').addEventListener('click', (e) => { if (e.target.closest('.admin-opt')) $('#adminDialog').close(); }, true);
$('#adminZ').onclick = async () => { await $('#cashBtn').onclick(); $('#cashHistory').click(); };

// Reset popular items (manager passcode): Popular starts counting again from now
$('#popReset').onclick = () => withPasscode(async () => {
  try {
    await managerApi('api/popular/reset', { method: 'POST' });
    state.popular = []; await loadPopular(true); toast('Popular items reset. They fill in again as orders come in.');
  } catch (err) { toast(err.message); }
});

// ---------- Receipt printer and cash drawer (server/printer.js) ----------
// The printer (Star TSP100IV) asks scran.cafe for work every couple of seconds over CloudPRNT, so any till can
// print or pop the drawer. The drawer opens by itself for cash; Open the drawer is the No sale button.
const printerSt = { status: null };
const REASON = { cash_sale: 'Cash sale', cash_refund: 'Cash refund', paid_out: 'Paid out', paid_in: 'Paid in', no_sale: 'No sale', receipt: 'Receipt', test: 'Test print' };
const JOB_STATE = { queued: 'waiting for the printer', sent: 'sent', done: 'done', failed: 'failed', expired: 'printer didn’t answer', unconfirmed: 'sent, not confirmed' };
// After queueing: say if the printer isn't there, so nobody stands waiting for a drawer that won't open
function afterQueue(r, what) {
  if (!r.ever_seen) toast(`No receipt printer is set up yet. See Admin → Receipt printer.`, 5000);
  else if (!r.online) toast(`${what}, but the printer hasn’t been in touch. Is it on and plugged into the router?`, 6000);
  else toast(`${what}…`);
}
// ----- The printed receipt, drawn here as a picture -----
// Plain text on the printer is one small font with no £ sign, so the till draws the receipt on a canvas the width
// of the paper (576 dots = 72 mm at 203 dpi), turns it pure black and white, and sends that PNG to print.
const RC = { W: 576, PAD: 16 };
let receiptLogo = null;
function loadReceiptLogo() {
  if (receiptLogo) return receiptLogo;
  receiptLogo = new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img); img.onerror = () => resolve(null);
    img.src = document.querySelector('.brand img.word')?.src || 'brand/scran-wordmark.png';
  });
  return receiptLogo;
}
const pounds = (p) => `${p < 0 ? '−' : ''}£${(Math.abs(p) / 100).toFixed(2)}`;
async function drawReceipt(o, settings, { test = false } = {}) {
  const logo = await loadReceiptLogo();
  const W = RC.W, X0 = RC.PAD, X1 = W - RC.PAD;
  const c = document.createElement('canvas'); c.width = W; c.height = 4000;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, c.height); g.fillStyle = '#000'; g.strokeStyle = '#000'; g.textBaseline = 'alphabetic';
  const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  let y = 0;
  const font = (px, w = 600) => { g.font = `${w} ${px}px ${FONT}`; };
  const centre = (t, px, w = 600, gap = 8) => { font(px, w); g.textAlign = 'center'; y += px; g.fillText(t, W / 2, y); y += gap; };
  // Wraps text to a width; returns the lines
  const wrapText = (t, max) => {
    const out = []; let line = '';
    for (const word of String(t).split(/\s+/).filter(Boolean)) {
      const tryLine = line ? line + ' ' + word : word;
      if (g.measureText(tryLine).width <= max || !line) line = tryLine; else { out.push(line); line = word; }
    }
    if (line) out.push(line);
    return out;
  };
  // Left text that wraps, amount on the right of the first line
  const row = (left, right, px = 26, w = 600, indent = 0, gap = 6) => {
    font(px, w);
    const rw = right ? g.measureText(right).width + 16 : 0;
    const lines = wrapText(left, X1 - X0 - indent - rw);
    lines.forEach((l, i) => {
      y += px + (i ? 4 : 0);
      g.textAlign = 'left'; g.fillText(l, X0 + indent, y);
      if (i === 0 && right) { g.textAlign = 'right'; g.fillText(right, X1, y); }
    });
    y += gap;
  };
  const rule = (thick = 3, gap = 14) => { y += gap; g.fillRect(X0, y, X1 - X0, thick); y += thick + gap; };
  const dashed = (gap = 12) => { y += gap; for (let x = X0; x < X1; x += 14) g.fillRect(x, y, 8, 2); y += 2 + gap; };

  // Logo (white on clear in the brand file: draw it black)
  y += 10;
  if (logo) {
    const w = 300, h = Math.round(logo.naturalHeight * (w / logo.naturalWidth));
    const t = document.createElement('canvas'); t.width = w; t.height = h;
    const tg = t.getContext('2d'); tg.drawImage(logo, 0, 0, w, h);
    tg.globalCompositeOperation = 'source-in'; tg.fillStyle = '#000'; tg.fillRect(0, 0, w, h);
    g.drawImage(t, (W - w) / 2, y); y += h + 12;
  } else centre(settings.business_name || 'Scran', 56, 800);
  for (const a of String(settings.business_address || '').split('\n')) if (a.trim()) centre(a.trim(), 22, 500, 4);
  if (settings.vat_number) centre(`VAT reg. no. ${settings.vat_number}`, 22, 500, 4);

  if (test) {
    rule();
    centre('Test print', 40, 800);
    centre(new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }), 24, 500);
    rule();
    row('Bacon Sandwich', pounds(395), 28, 700); row('Regular breadcake, no butter', '', 22, 500, 28);
    rule(); row('TOTAL', pounds(395), 40, 800);
    dashed(); centre('If the edges and the £ sign look right, it works.', 22, 500);
  } else {
    const when = new Date(o.paid_at || o.created_at).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' });
    rule();
    centre(settings.vat_number ? 'VAT RECEIPT' : 'RECEIPT', 22, 700, 2);
    centre(`Order ${o.number}`, 64, 800, 6);
    const kind = { eat_in: 'Eat in', takeaway: 'Takeaway', collection: 'Collection', delivery: 'Delivery' }[o.order_type] || o.order_type;
    centre([kind, o.table_ref ? `Table ${o.table_ref}` : '', o.customer_name || ''].filter(Boolean).join(' · '), 28, 700, 6);
    centre(when, 22, 500, 0);
    if (o.status === 'cancelled') { y += 12; centre('*** VOID ***', 40, 800); }
    rule();
    const multiRate = (o.vat?.rates?.length || 0) > 1;
    for (const l of o.lines.filter((x) => !x.removed_at)) {
      row(`${l.quantity} × ${l.name}${multiRate ? ` (${l.vat_rate_bp / 100}%)` : ''}`, pounds(l.line_total_pence), 28, 700, 0, 2);
      const mods = (l.modifiers || []).map((m) => m.name).join(', ');
      if (mods) row(mods, '', 22, 500, 40, 2);
      if (l.notes) row(`“${l.notes}”`, '', 22, 500, 40, 2);
      y += 8;
    }
    rule(3, 10);
    if (o.discount_pence || o.loyalty_reward_pence) row('Subtotal', pounds(o.subtotal_pence), 24, 600);
    if (o.discount_pence) row(o.discount_kind === 'comp' ? 'Complimentary' : 'Discount', pounds(-o.discount_pence), 24, 600);
    if (o.loyalty_reward_pence) row('Loyalty reward', pounds(-o.loyalty_reward_pence), 24, 600);
    row('TOTAL', pounds(o.total_pence), 44, 800, 0, 10);
    dashed(6);
    for (const p of o.payments || []) {
      const name = p.method === 'card' ? `Card${p.card_brand ? ` ${p.card_brand[0] + p.card_brand.slice(1).toLowerCase()}` : ''}${p.card_last4 ? ` ···· ${p.card_last4}` : ''}` : 'Cash';
      row(name, pounds(p.amount_pence), 26, 700, 0, 2);
      if (p.method === 'cash' && p.cash_tendered_pence != null && p.cash_tendered_pence > p.amount_pence) {
        row('Cash given', pounds(p.cash_tendered_pence), 24, 500, 20, 2);
        row('Change', pounds(p.cash_tendered_pence - p.amount_pence), 24, 500, 20, 2);
      }
    }
    if (!(o.payments || []).length) row(o.payment_method === 'comp' ? 'Complimentary' : o.payment_method === 'unpaid' ? 'To pay' : o.payment_method, pounds(o.total_pence), 26, 700);
    for (const r of o.refunds || []) row(`Refund (${r.method})`, pounds(-r.amount_pence), 26, 700);
    // VAT: a small table on a VAT receipt, one line otherwise
    if (o.vat?.rates?.length) {
      dashed(6);
      if (settings.vat_number) {
        font(20, 600);
        const cols = [X0, X0 + 230, X0 + 390, X1];
        const vrow = (a, b, cc, d, w = 500) => { font(20, w); y += 22; g.textAlign = 'left'; g.fillText(a, cols[0], y); g.textAlign = 'right'; g.fillText(b, cols[1], y); g.fillText(cc, cols[2], y); g.fillText(d, cols[3], y); y += 4; };
        vrow('VAT rate', 'Net', 'VAT', 'Total', 700);
        for (const r of o.vat.rates) vrow(`${r.rate_bp / 100}%`, pounds(r.net_pence), pounds(r.vat_pence), pounds(r.gross_pence));
      } else {
        row('Includes VAT', pounds(o.vat.vat_pence), 20, 500);
      }
    }
    const staff = staffById(o.taken_by);
    if (staff) { y += 6; centre(`Served by ${staff.name}`, 22, 500, 0); }
  }
  const footer = String(settings.receipt_footer || '').trim();
  if (footer) { y += 14; for (const l of footer.split('\n')) if (l.trim()) { font(26, 700); g.textAlign = 'center'; for (const w of wrapText(l.trim(), X1 - X0)) { y += 26; g.fillText(w, W / 2, y); y += 6; } } }
  y += 20;
  // Crop to height and make it pure black and white: crisp, dark text on a thermal printer
  const out = document.createElement('canvas'); out.width = W; out.height = Math.ceil(y);
  const og = out.getContext('2d'); og.drawImage(c, 0, 0);
  const img = og.getImageData(0, 0, W, out.height), d = img.data;
  for (let i = 0; i < d.length; i += 4) { const v = (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11) < 170 ? 0 : 255; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
  og.putImageData(img, 0, 0);
  return out;
}
const canvasPng = (c) => c.toDataURL('image/png').split(',')[1];
async function printReceipt(id) {
  try {
    const [o, settings] = await Promise.all([api(`api/orders/${id}`), api('api/settings')]);
    const png = canvasPng(await drawReceipt(o, settings));
    afterQueue(await api(`api/orders/${id}/print`, { method: 'POST', body: JSON.stringify({ by: state.takenBy || undefined, png }) }), 'Printing the receipt');
  } catch (err) { toast(err.message); }
}
$('#noSaleBtn').onclick = async () => {
  try { afterQueue(await api('api/printer/drawer', { method: 'POST', body: JSON.stringify({ reason: 'no_sale', by: state.takenBy || undefined }) }), 'Opening the drawer'); }
  catch (err) { toast(err.message); }
};
async function loadPrinter() { printerSt.status = await api('api/printer'); renderPrinter(); }
function renderPrinter() {
  const p = printerSt.status; if (!p) return;
  const ago = (iso) => { const s = Math.round((Date.now() - Date.parse(iso)) / 1000); return s < 90 ? `${s} seconds ago` : s < 5400 ? `${Math.round(s / 60)} minutes ago` : new Date(iso).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'short', timeStyle: 'short' }); };
  const cls = p.online && !p.problem ? 'ok' : p.ever_seen ? 'bad' : '';
  const line = p.online ? (p.problem ? `Connected, but: <b>${esc(p.problem)}</b>` : 'Connected and ready')
    : p.ever_seen ? `Not connected. Last heard from ${ago(p.last_seen)}.` : 'Not set up yet';
  const url = `${location.origin}${location.pathname.replace(/[^/]*$/, '')}api/cloudprnt`;
  const log = p.recent.filter((j) => j.kind === 'drawer' || j.drawer).slice(0, 15);
  const prints = p.recent.filter((j) => j.kind !== 'drawer').slice(0, 5);
  const row = (j) => `<tr><td>${hhmm(j.created_at)}</td><td>${REASON[j.reason] || esc(j.reason || j.kind)}${j.order_id ? ` · order ${esc(state.orders.find((o) => o.id === j.order_id)?.number ?? '')}` : ''}</td><td>${j.by ? esc(staffById(j.by)?.name || j.by) : ''}</td><td class="${j.status}">${JOB_STATE[j.status] || j.status}</td></tr>`;
  $('#printerBody').innerHTML = `
    <section class="cash-sec">
      <div class="printer-state ${cls}"><span class="dot"></span><span>${line}</span></div>
      <div class="printer-actions">
        <button type="button" class="primary" id="prDrawer">Open the drawer</button>
        <button type="button" class="ghost" id="prTest">Test print</button>
      </div>
      <label class="check"><input type="checkbox" id="prAuto" ${p.drawer_on_cash ? 'checked' : ''}> Open the drawer by itself for cash sales, cash refunds and paid in / out</label>
      <div class="cash-inline"><label>Bottom of the receipt <input id="prFooter" maxlength="200" size="34" value="${esc(p.receipt_footer || '')}"></label><button type="button" class="ghost" id="prFooterSave">Save</button></div>
    </section>
    <section class="cash-sec">
      <h3>Drawer opened</h3>
      ${log.length ? `<table class="report-table printer-log"><tbody>${log.map(row).join('')}</tbody></table>` : '<p class="muted">Nothing yet.</p>'}
      ${prints.length ? `<h3>Printed</h3><table class="report-table printer-log"><tbody>${prints.map(row).join('')}</tbody></table>` : ''}
    </section>
    <section class="cash-sec printer-setup">
      <details ${p.ever_seen ? '' : 'open'}><summary><b>Setting up the printer</b></summary>
      <ol>
        <li>Plug the printer into the router with a network cable, and the cash drawer's cable into the printer's drawer socket.</li>
        <li>Hold the printer's FEED button while switching it on to print its settings. Note the <b>IP address</b>.</li>
        <li>On a computer or tablet on the café Wi-Fi, open <code>http://&lt;that IP address&gt;</code> and log in as <b>root</b>. The password is on the settings print (older printers use <b>public</b>). Star's <b>Quick Setup Utility</b> phone app can do the same steps.</li>
        <li>Go to <b>CloudPRNT</b>: CloudPRNT Service <b>Enable</b>, Server URL <code>${esc(url)}</code>, Polling time <b>2</b> seconds, and the same user name and password you use to open the till. Submit.</li>
        <li>Go to <b>Save</b> → Save / Restart device → Execute. After a minute this screen should say Connected. Then tap Test print.</li>
      </ol></details>
    </section>`;
}
$('#printerBtn').onclick = async () => { $('#printerBody').innerHTML = '<p class="muted">Checking…</p>'; $('#printerDialog').showModal(); try { await loadPrinter(); } catch (err) { $('#printerBody').innerHTML = `<p class="error">${esc(err.message)}</p>`; } };
$('#printerClose').onclick = () => $('#printerDialog').close();
$('#printerBody').addEventListener('click', async (e) => {
  try {
    if (e.target.id === 'prDrawer') { afterQueue(await api('api/printer/drawer', { method: 'POST', body: JSON.stringify({ reason: 'no_sale', by: state.takenBy || undefined }) }), 'Opening the drawer'); await loadPrinter(); }
    if (e.target.id === 'prTest') {
      const png = canvasPng(await drawReceipt(null, await api('api/settings'), { test: true }));
      afterQueue(await api('api/printer/test', { method: 'POST', body: JSON.stringify({ by: state.takenBy || undefined, png }) }), 'Printing a test page'); await loadPrinter();
    }
    if (e.target.id === 'prFooterSave') { await api('api/settings', { method: 'PATCH', body: JSON.stringify({ receipt_footer: $('#prFooter').value }) }); toast('Saved'); }
  } catch (err) { toast(err.message); }
});
$('#printerBody').addEventListener('change', async (e) => {
  if (e.target.id !== 'prAuto') return;
  try { await api('api/settings', { method: 'PATCH', body: JSON.stringify({ drawer_on_cash: e.target.checked }) }); await loadPrinter(); }
  catch (err) { toast(err.message); }
});

// Quick paid in / out from Admin, e.g. £3 out for milk, without opening the cash up
$('#moveBtn').onclick = () => {
  $('#moveAmt').value = ''; $('#moveWhy').value = ''; $('#moveError').hidden = true;
  $('#moveDialog').showModal(); $('#moveAmt').focus();
};
$('#moveCancel').onclick = () => $('#moveDialog').close();
$('#moveDialog').addEventListener('click', (e) => { const b = e.target.closest('[data-why]'); if (b) $('#moveWhy').value = b.dataset.why; });
$('#moveSave').onclick = async () => {
  const err = (m) => { $('#moveError').textContent = m; $('#moveError').hidden = false; };
  const p = parsePounds($('#moveAmt').value);
  if (!p || p <= 0) return err('Enter an amount');
  const kind = $('#moveDialog').querySelector('input[name="moveKind"]:checked').value;
  try {
    await api('api/cash/movements', { method: 'POST', body: JSON.stringify({ kind, amount_pence: p, reason: $('#moveWhy').value, by: state.takenBy }) });
    $('#moveDialog').close();
  } catch (e) { err(e.message); }
};

const coinList = (c) => Object.entries(c).filter(([, n]) => n).sort((a, b) => b[0] - a[0]).map(([d, n]) => `${n} × ${coin(Number(d))}`).join(' · ');
function zHtml(z) {
  const s = z.summary || {};
  const r = (label, value, cls = '') => `<tr class="${cls}"><td>${label}</td><td>${value}</td></tr>`;
  const sales = s.sales;
  const vat = sales && sales.vat;
  const vatRows = !vat ? '' : (Array.isArray(vat) ? vat : vat.rates || vat.by_rate || []).map((v) => r(`VAT ${v.rate_bp != null ? v.rate_bp / 100 : v.rate}% on ${gbp(v.gross_pence ?? v.sales_pence ?? 0)}`, gbp(v.vat_pence ?? 0))).join('')
    + (vat.vat_pence != null ? r('<b>Total VAT</b>', `<b>${gbp(vat.vat_pence)}</b>`, 'total') : '');
  return `
    <p class="muted">${new Date(z.closed_at).toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}${z.closed_by ? ' · ' + who(z.closed_by) : ''}</p>
    <div class="cash-result">
      <div><small>Counted</small><b>${gbp(z.counted_pence)}</b></div>
      <div><small>Expected</small><b>${gbp(z.expected_pence)}</b></div>
      <div class="${z.variance_pence === 0 ? 'ok' : z.variance_pence > 0 ? 'over' : 'short'}"><small>${z.variance_pence === 0 ? 'Spot on' : z.variance_pence > 0 ? 'Over' : 'Short'}</small><b>${gbp(Math.abs(z.variance_pence))}</b></div>
    </div>
    <h3>Cash</h3>
    <table class="report-table"><tbody>
      ${r('Float', gbp(s.float_pence ?? 0))}
      ${r(`Cash sales · ${s.cash_sales?.count ?? 0}`, '+' + gbp(s.cash_sales?.pence ?? 0))}
      ${r('Cash refunds', '−' + gbp(s.cash_refunds?.pence ?? 0))}
      ${r('Paid in', '+' + gbp(s.paid_in_pence ?? 0))}
      ${r('Paid out', '−' + gbp(s.paid_out_pence ?? 0))}
      ${(s.movements || []).map((m) => r(`<span class="muted">· ${esc(m.reason)}</span>`, `<span class="muted">${m.kind === 'paid_out' ? '−' : '+'}${gbp(m.amount_pence)}</span>`)).join('')}
      ${r('Expected', gbp(z.expected_pence), 'total')}
      ${r('Counted', gbp(z.counted_pence))}
      ${r('Float left for tomorrow', gbp(z.next_float_pence))}
      ${r('<b>To bank</b>', `<b>${gbp(z.banked_pence)}</b>`, 'total')}
    </tbody></table>
    ${z.counts ? `<p class="muted z-counts">Counted: ${coinList(z.counts)}</p>` : ''}
    ${z.next_float_counts ? `<p class="muted z-counts">Left for tomorrow: ${coinList(z.next_float_counts)}</p>` : ''}
    ${s.bank_counts && Object.keys(s.bank_counts).length ? `<p class="muted z-counts">To bank: ${coinList(s.bank_counts)}</p>` : ''}
    <h3>Cards</h3>
    <table class="report-table"><tbody>
      ${r(`Card sales · ${s.card_sales?.count ?? 0}`, gbp(s.card_sales?.pence ?? 0))}
      ${r('Card refunds', '−' + gbp(s.card_refunds?.pence ?? 0))}
      ${r('Card total', gbp(s.card_net_pence ?? 0), 'total')}
      ${z.card_machine_pence != null ? r('Card machine said', gbp(z.card_machine_pence) + (s.card_variance_pence ? ` <span class="short">(out by ${gbp(Math.abs(s.card_variance_pence))})</span>` : ' <span class="ok">(matches)</span>')) : ''}
    </tbody></table>
    ${sales ? `<h3>Sales today</h3>
    <table class="report-table"><tbody>
      ${r(`Net sales · ${sales.orders} orders`, gbp(sales.net_pence))}
      ${r('Gross (before discounts)', gbp(sales.gross_pence))}
      ${r(`Discounts · ${sales.discounts.count}`, gbp(sales.discounts.pence))}
      ${r(`Comps · ${sales.comps.count}`, gbp(sales.comps.pence))}
      ${sales.loyalty_rewards ? r(`Loyalty rewards · ${sales.loyalty_rewards.count}`, gbp(sales.loyalty_rewards.pence)) : ''}
      ${r(`Refunds · ${sales.refunds?.count ?? 0}`, gbp(sales.refunds?.pence ?? 0))}
      ${r(`Voids · ${sales.voids.count}`, gbp(sales.voids.pence))}
      ${vatRows}
    </tbody></table>` : ''}
    ${z.notes ? `<p>Notes: ${esc(z.notes)}</p>` : ''}`;
}
function showZ(z) {
  $('#zTitle').textContent = `Z report #${z.z_number}`;
  $('#zBody').innerHTML = zHtml(z);
  $('#zDialog').showModal();
}
$('#zClose').onclick = () => $('#zDialog').close();
$('#zPrint').onclick = () => {
  const w = window.open('', '_blank', 'width=420,height=700');
  if (!w) return;
  w.document.write(`<!doctype html><title>${esc($('#zTitle').textContent)}</title><style>body{font:14px system-ui;margin:16px}table{width:100%;border-collapse:collapse}td{padding:4px 0;border-bottom:1px solid #ddd}td:last-child{text-align:right}.cash-result{display:flex;gap:16px}.cash-result b{display:block;font-size:20px}.muted{color:#666}</style><h2>Scran · ${esc($('#zTitle').textContent)}</h2>${$('#zBody').innerHTML}`);
  w.document.close(); w.focus(); w.print();
};
$('#cashHistory').onclick = async () => {
  try {
    const list = await api('api/cashups');
    cashErr();
    $('#cashBody').innerHTML = `<section class="cash-sec"><h3>Past cash ups</h3>${list.length ? `<table class="report-table cash-history"><tbody>${list.map((z) => `<tr data-z="${z.id}"><td>#${z.z_number} · ${new Date(z.closed_at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}${z.closed_by ? ' · ' + who(z.closed_by) : ''}</td>
      <td>${gbp(z.counted_pence)} <span class="${z.variance_pence === 0 ? 'ok' : z.variance_pence > 0 ? 'over' : 'short'}">${z.variance_pence === 0 ? 'spot on' : (z.variance_pence > 0 ? '+' : '−') + gbp(Math.abs(z.variance_pence))}</span></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No cash ups yet.</p>'}
      <button type="button" class="ghost" id="cashBack">Back to cash up</button></section>`;
  } catch (err) { cashErr(err.message); }
};

// ---------- Loyalty ----------
// 1 sausage for every full £10 in one order (£30 = 3), each lasts 3 months, 5 sausages = £5 off. Members are found by phone, name or email.
// A little sausage per stamp: full colour when earned, faded when still to earn
const SAUSAGE = '<svg viewBox="0 0 40 20" aria-hidden="true"><path class="tie" d="M3 10 L0 6 M3 10 L0 14 M37 10 L40 6 M37 10 L40 14"/><rect class="body" x="3" y="3" width="34" height="14" rx="7"/><path class="shine" d="M10 7 Q20 5 30 7"/></svg>';
const sausages = (n) => Array.from({ length: state.loyalty.sausages_for_reward }, (_, i) => `<i class="sausage ${i < n ? 'got' : ''}">${SAUSAGE}</i>`).join('');
const prettyPhone = (p) => (p && p.length === 11 ? `${p.slice(0, 5)} ${p.slice(5)}` : p || '');
// What this bill earns, and how much more would earn the next sausage (nothing carries over to the next order)
function loyaltyHint() {
  const per = state.loyalty.min_spend_pence, total = payTotal(), n = Math.floor(total / per);
  const more = per - (total % per);
  return (n ? ` · <b class="ready">earns ${n} sausage${n > 1 ? 's' : ''}</b>` : '')
    + (more <= 300 || !n ? ` · ${gbp(more)} more for ${n ? 'another' : 'a'} sausage` : '');
}
function renderMember() {
  const m = state.member;
  $('#memberRow').hidden = !m;
  $('#loyaltyBtn').textContent = m ? 'Change member' : 'Loyalty search';
  if (!m) return;
  $('#memberInfo').innerHTML = `<b>${esc(m.name)}</b> · <span class="sausages" title="${m.sausages} of ${state.loyalty.sausages_for_reward} sausages">${sausages(m.sausages)}</span> ${m.sausages}/${state.loyalty.sausages_for_reward}`
    + (m.reward_ready ? ' · <b class="ready">Reward ready</b>' : '')
    + (m.next_expiry ? ` · <span class="expiry">${m.next_expiry.count} expire${m.next_expiry.count > 1 ? '' : 's'} ${new Date(m.next_expiry.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' })}</span>` : '')
    + loyaltyHint();
  $('#useReward').checked = state.useReward;
  $('#rewardText').textContent = `Use ${state.loyalty.sausages_for_reward} sausages: ${gbp(state.loyalty.reward_pence)} off`;
}
function pickMember(m) {
  state.member = m; state.useReward = !!m.reward_ready;
  $('#custName').value = m.name;
  if (state.orderType === 'delivery' && !$('#custPhone').value.trim()) $('#custPhone').value = ukPhone(m.phone);
  $('#loyaltyDialog').close(); renderMember(); renderPay();
}
$('#loyaltyBtn').onclick = () => {
  $('#loyaltyQ').value = ''; $('#loyaltyResults').innerHTML = ''; $('#loyaltyError').hidden = true;
  $('#newName').value = $('#custName').value.trim(); $('#newPhone').value = ''; $('#newEmail').value = ''; $('#newMarketing').checked = false;
  renderNewMember(); $('#loyaltyDialog').showModal(); $('#loyaltyQ').focus();
};
$('#loyaltyClose').onclick = () => $('#loyaltyDialog').close();
$('#memberRemove').onclick = () => { state.member = null; state.useReward = false; renderMember(); renderPay(); };
$('#useReward').addEventListener('change', () => { state.useReward = $('#useReward').checked; renderPay(); });
let loyaltySearch = 0;
$('#loyaltyQ').addEventListener('input', () => {
  const q = $('#loyaltyQ').value.trim(); const mine = ++loyaltySearch;
  // Typing a number fills the new member's phone; typing a name fills their name
  if (/^[\d\s+]{3,}$/.test(q)) $('#newPhone').value = q; else if (q && !$('#newName').value) $('#newName').value = q;
  renderNewMember();
  clearTimeout($('#loyaltyQ')._t);
  $('#loyaltyQ')._t = setTimeout(async () => {
    const list = q.length >= 2 ? await api(`api/customers?q=${encodeURIComponent(q)}`).catch(() => []) : [];
    if (mine !== loyaltySearch) return;
    $('#loyaltyResults').innerHTML = list.length ? list.map((c) => `<li><button type="button" data-member="${c.id}">
      <span><b>${esc(c.name)}</b><small>${esc(ukPhone(c.phone))}${c.email ? ' · ' + esc(c.email) : ''}</small></span>
      <span class="sausages">${sausages(c.sausages)}${c.reward_ready ? ' <b class="ready">Reward ready</b>' : ''}</span></button></li>`).join('')
      : q.length >= 2 ? '<li class="meta">No member found. Add them below.</li>' : '';
    $('#loyaltyResults')._list = list;
  }, 250);
});
$('#loyaltyResults').addEventListener('click', (e) => {
  const b = e.target.closest('[data-member]'); if (!b) return;
  pickMember($('#loyaltyResults')._list.find((c) => c.id === Number(b.dataset.member)));
});
function renderNewMember() {
  const ok = $('#newName').value.trim() && $('#newPhone').value.replace(/\D/g, '').length >= 10;
  $('#loyaltyCreate').disabled = !ok;
  $('#loyaltyCreate').textContent = ok ? 'Add member' : 'Name and phone needed';
}
['#newName', '#newPhone', '#newEmail'].forEach((id) => $(id).addEventListener('input', renderNewMember));
$('#loyaltyCreate').onclick = async () => {
  try {
    const c = await api('api/customers', { method: 'POST', body: JSON.stringify({
      name: $('#newName').value, phone: $('#newPhone').value, email: $('#newEmail').value, marketing_ok: $('#newMarketing').checked }) });
    pickMember(c);
  } catch (err) { $('#loyaltyError').textContent = err.message; $('#loyaltyError').hidden = false; }
};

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
    state.tables = await api('api/tables', { method: 'PUT', body: JSON.stringify(floor.edit) });
    floor.edit = null; $('#floorError').hidden = true; renderFloor();
  } catch (err) { $('#floorError').textContent = err.message; $('#floorError').hidden = false; }
};

// ---------- Clock ----------
const tick = () => { $('#clock').textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }); };
tick(); setInterval(tick, 10_000);

renderBasket();
api('api/kds/staff').then((st) => { state.staff = st; renderWho(); renderOrders(); }).catch(() => {});
api('api/tables').then((t) => { state.tables = t; }).catch(() => {});
api('api/config').then((c) => {
  if (c.loyalty) state.loyalty = c.loyalty;
  state.cardMode = c.card_mode; state.cardProvider = c.card_provider || null; state.squareAppId = c.square_application_id; state.deliveriesEnabled = c.deliveries_enabled !== false; readPhoneSettings(c); renderBasket(); loadPhoneDesk().catch(() => {});
}).catch(() => {});

// Back from the Square app: show the order number, or the retry/cash/cancel options
(async () => {
  const q = new URLSearchParams(location.search);
  const id = q.get('paid') || q.get('unpaid');
  if (!id) return;
  history.replaceState(null, '', '/');
  try {
    const order = await api(`api/orders/${encodeURIComponent(id)}`);
    if (q.get('paid')) { afterPayment(order); return; }
    if (order.status !== 'pending_payment') return;
    card.order = order; card.amount = Number(q.get('amount')) || order.remaining_pence;
    $('#cardAmount').textContent = gbp(card.amount);
    $('#cardCash').hidden = true;
    $('#cardDialog').showModal();
    const reason = q.get('reason');
    cardFailed(reason === 'payment_canceled' ? 'Card payment cancelled in Square' : `Card not taken${reason ? ` (${reason})` : ''}`);
  } catch (err) { console.error(err); }
})();
loadMenu().catch((e) => { $('#items').innerHTML = `<p class="error">Couldn't load the menu: ${esc(e.message)}</p>`; });
connect();

// ---------- Tap outside a pop-up to close it ----------
// Tapping the dimmed area round a pop-up (or pressing Esc) does the same as its Cancel / Close / Back button,
// so nothing typed in it is saved. A card payment that's in progress can't be dismissed this way.
const DISMISS = {
  modDialog: 'modCancel', payDialog: 'payCancel', whoDialog: 'whoClose', refundDialog: 'refundCancel', loyaltyDialog: 'loyaltyClose',
  discDialog: 'discCancel', customDialog: 'customCancel', splitDialog: 'splitClose', voidDialog: 'voidCancel', reportDialog: 'reportClose',
  adminDialog: 'adminClose', printerDialog: 'printerClose', cashDialog: 'cashClose', moveDialog: 'moveCancel', passDialog: 'passCancel', choiceDialog: 'choiceCancel', itemMenu: 'itemMenuClose', stockDialog: 'stockCancel', itemForm: 'itemFormCancel', itemDel: 'itemDelCancel', zDialog: 'zClose', floorDialog: 'floorClose', doneDialog: 'doneBtn', ordersDialog: 'ordersClose',
};
function dismiss(dialog) {
  const btn = document.getElementById(DISMISS[dialog.id]);
  if (btn && !btn.hidden && !btn.disabled) btn.click(); else dialog.close();
}
const outside = (dialog, e) => {
  const r = dialog.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
};
for (const dialog of document.querySelectorAll('dialog')) {
  if (!(dialog.id in DISMISS)) continue;
  let downOutside = false; // a drag that starts inside and ends outside (e.g. scrolling) doesn't count
  dialog.addEventListener('pointerdown', (e) => { downOutside = e.target === dialog && outside(dialog, e); });
  dialog.addEventListener('click', (e) => {
    if (downOutside && e.target === dialog && outside(dialog, e)) dismiss(dialog);
    downOutside = false;
  });
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); dismiss(dialog); }); // Esc
}
