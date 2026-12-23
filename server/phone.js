// Phone ordering: endpoints the AI phone agent calls as "functions" to ask the till what it may tell callers.
// The till is the source of truth: the agent never invents opening times, waits or whether deliveries are on.
// Every call needs PHONE_API_KEY, sent as "Authorization: Bearer <key>" or "X-Api-Key: <key>".
import { createHash, timingSafeEqual } from 'node:crypto';
import { getSettings, londonDay, WEEKDAYS, getMenu, priceLine, checkStock, createOrder, getOrder, OrderError } from './db.js';
import { initPhoneAgent, runPhoneFunction } from './phone-agent.js';
import { mountPhoneAdmin } from './phone-admin.js';

/** Weekday ('mon'..'sun') and time ('08:30') in Scran's time zone. */
export function londonClock(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return { day: parts.weekday.toLowerCase().slice(0, 3), time: `${parts.hour}:${parts.minute}` };
}

/** Open now? With no opening hours saved it counts as open, and says hours aren't set. */
export function openNow(hours, date = new Date()) {
  const { day, time } = londonClock(date);
  if (!hours || !WEEKDAYS.some((d) => d in hours)) return { is_open: true, hours_set: false, today: null };
  const today = hours[day] || '';
  const [from, to] = today ? today.split('-') : [];
  return { is_open: !!today && time >= from && time < to, hours_set: true, today: today || 'closed', opens_at: from || null, closes_at: to || null };
}

/** Average minutes from "new" to "ready" over today's last `n` orders the kitchen finished. */
export function recentPrepMinutes(db, day = londonDay(), n = 10) {
  const rows = db.prepare(`SELECT MIN(CASE WHEN e.status = 'new' THEN e.at END) AS started,
      MIN(CASE WHEN e.status = 'ready' THEN e.at END) AS ready
    FROM orders o JOIN order_events e ON e.order_id = o.id
    WHERE o.business_day = ? GROUP BY o.id`).all(day)
    // A ticket left on the screen for hours (forgotten, or test data) isn't a real cooking time: skip over 90 minutes
    .filter((r) => r.started && r.ready && r.ready >= r.started && Date.parse(r.ready) - Date.parse(r.started) <= 90 * 60000)
    .sort((a, b) => b.ready.localeCompare(a.ready)).slice(0, n);
  if (!rows.length) return { avg_minutes: null, sample: 0 };
  const mins = rows.map((r) => (Date.parse(r.ready) - Date.parse(r.started)) / 60000);
  return { avg_minutes: Math.round((mins.reduce((a, b) => a + b, 0) / mins.length) * 10) / 10, sample: rows.length };
}

const roundUp5 = (m) => Math.ceil(m / 5) * 5;

/**
 * Live status for the phone agent. Wait for collection =
 *   max(minimum wait, average of today's last 10 orders + each order still in the kitchen × minutes per queued order)
 *   + kitchen delay, rounded up to 5 minutes, quoted as a 5 minute range.
 * Delivery adds delivery_extra_minutes for travel.
 */
export function storeStatus(db, now = new Date()) {
  const s = getSettings(db);
  const day = londonDay(now);
  // Special hours for today (Christmas Eve, a closure) override the weekly hours
  const special = s.special_hours?.[day];
  let hours = special !== undefined ? openNow({ [londonClock(now).day]: special }, now) : openNow(s.opening_hours, now);
  if (s.ignore_opening_hours) hours = { ...hours, is_open: true };
  const prep = recentPrepMinutes(db, day);
  // Only tickets from the last 3 hours count as queued; older ones were forgotten on the screen
  const since = new Date(now.getTime() - 3 * 3600000).toISOString();
  const outstanding = db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE business_day = ? AND status IN ('new', 'preparing') AND created_at >= ?`).get(day, since).n;

  const accepting = hours.is_open && s.phone_orders_enabled;
  const base = Math.max(s.phone_min_wait_minutes, (prep.avg_minutes ?? 0) + outstanding * s.phone_minutes_per_queued_order);
  // While the phone is in Test mode, old test orders on the KDS would make the quote silly: always 10-15 minutes
  const collection = s.phone_sandbox ? 10 : roundUp5(base + s.kitchen_delay_minutes);
  const delivery = s.deliveries_enabled ? roundUp5(collection + s.delivery_extra_minutes) : null;

  const restrictions = [];
  if (!s.phone_orders_enabled) restrictions.push('Phone orders are switched off on the till: take no orders, offer to pass the caller to staff.');
  if (!hours.is_open) restrictions.push(hours.today === 'closed' ? 'Closed today.' : `Closed right now (today's hours ${hours.today}).`);
  if (!s.deliveries_enabled) restrictions.push('Deliveries are switched off: collection only.');
  if (s.kitchen_delay_minutes > 0) restrictions.push(`The kitchen has added ${s.kitchen_delay_minutes} minutes because it is busy.`);

  return {
    checked_at: now.toISOString(),
    is_open: hours.is_open,
    opening_hours_set: hours.hours_set,
    todays_hours: hours.today,
    closes_at: hours.closes_at ?? null,
    telephone_orders_enabled: accepting,
    ordering_switched_on: s.phone_orders_enabled, // on, even if closed right now: orders for a later time can still be booked
    collection_enabled: accepting,
    delivery_enabled: accepting && s.deliveries_enabled,
    average_completion_minutes: prep.avg_minutes,
    completed_orders_in_average: prep.sample,
    outstanding_orders: outstanding,
    kitchen_delay_minutes: s.kitchen_delay_minutes,
    estimated_collection_minutes: accepting ? collection : null,
    estimated_collection_range: accepting ? `${collection}-${collection + 5} minutes` : null,
    estimated_delivery_minutes: accepting && delivery != null ? delivery : null,
    estimated_delivery_range: accepting && delivery != null ? `${delivery}-${delivery + 10} minutes` : null,
    scheduled_orders_enabled: true, // the phone agent books them with get_available_time_slots
    payment_methods: ['cash', 'card'],
    payment_timing: 'Paid on collection, or to the driver on delivery.',
    temporary_restrictions: restrictions,
  };
}

export function keyMatches(given, expected) {
  const a = createHash('sha256').update(String(given)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

/** Only the phone agent, holding PHONE_API_KEY, may call /api/phone/*. No key set = phone ordering is off. */
export function requirePhoneKey(apiKey) {
  return (req, res, next) => {
    if (!apiKey) return res.status(503).json({ error: 'Phone ordering is not set up on this till (no PHONE_API_KEY)' });
    const auth = req.get('authorization') || '';
    const given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : (req.get('x-api-key') || '');
    if (!given || !keyMatches(given, apiKey)) return res.status(401).json({ error: 'Bad or missing phone API key' });
    next();
  };
}

// ---------- Menu ----------

const pounds = (p) => `£${(p / 100).toFixed(2)}`;

/** The live menu, trimmed for a voice agent. search narrows it to items whose name or category matches. */
export function phoneMenu(db, { search } = {}) {
  const q = String(search ?? '').trim().toLowerCase();
  const categories = getMenu(db).categories.map((c) => ({
    category: c.name,
    items: c.items
      .filter((i) => !q || i.name.toLowerCase().includes(q) || c.name.toLowerCase().includes(q))
      .map((i) => ({
        item_id: i.id,
        name: i.name,
        ...(i.description ? { description: i.description } : {}),
        price: pounds(i.price_pence),
        price_pence: i.price_pence,
        available: !i.sold_out,
        ...(i.stock_count != null ? { only_left: i.stock_count } : {}),
        options: i.modifier_groups.map((g) => ({
          group_id: g.id,
          question: g.name,
          required: g.min_select > 0,
          min_choices: g.min_select,
          max_choices: g.max_select,
          choices: g.modifiers.map((m) => ({ modifier_id: m.id, name: m.name, extra: m.price_pence ? `+${pounds(m.price_pence)}` : 'free', price_pence: m.price_pence })),
        })),
      })),
  })).filter((c) => c.items.length);
  return { categories, note: 'Only offer items and choices listed here. Items with available false are sold out today.' };
}

// ---------- Delivery area ----------

const POSTCODE = /^([A-Z]{1,2}\d[A-Z\d]?) ?(\d)[A-Z]{2}$/;

/** Is this postcode inside the delivery area? Area entries are outward codes (S65) or sectors (S65 3). */
export function checkDelivery(db, { postcode } = {}) {
  const s = getSettings(db);
  const pc = String(postcode ?? '').toUpperCase().replace(/\s+/g, '');
  const m = pc.replace(/^(.*)(\d[A-Z]{2})$/, '$1 $2').match(POSTCODE);
  const base = { delivery_enabled: s.deliveries_enabled, delivery_charge: pounds(s.delivery_charge_pence), delivery_charge_pence: s.delivery_charge_pence,
    minimum_spend: pounds(s.delivery_min_spend_pence), minimum_spend_pence: s.delivery_min_spend_pence };
  if (!m) return { ...base, valid_postcode: false, deliverable: false, message: 'That does not look like a UK postcode. Ask the caller to repeat it.' };
  const formatted = `${m[1]} ${m[2]}${pc.slice(-2)}`;
  const area = s.delivery_postcodes.split(',').map((a) => a.trim().toUpperCase().replace(/\s+/g, ' ')).filter(Boolean);
  if (!s.deliveries_enabled) return { ...base, postcode: formatted, valid_postcode: true, deliverable: false, message: 'Deliveries are switched off right now. Offer collection.' };
  if (!area.length) return { ...base, postcode: formatted, valid_postcode: true, deliverable: true, area_checked: false, message: 'No delivery area is set on the till, so staff will check the address.' };
  const inside = area.some((a) => a === m[1] || a === `${m[1]} ${m[2]}`);
  return { ...base, postcode: formatted, valid_postcode: true, deliverable: inside, area_checked: true,
    message: inside ? 'We deliver there.' : 'That is outside our delivery area. Offer collection.' };
}

// ---------- Pricing an order ----------

function phoneLines(items) {
  if (!Array.isArray(items) || !items.length) throw new OrderError('The order has no items');
  return items.map((it) => ({ item_id: Number(it.item_id), quantity: Number(it.quantity ?? 1), modifier_ids: (it.modifier_ids || []).map(Number), notes: it.notes ? String(it.notes).slice(0, 200) : undefined }));
}

/**
 * Prices an order without placing it and lists anything the agent still has to ask.
 * input: { order_type: 'collection' | 'delivery', items: [{ item_id, quantity, modifier_ids, notes }], postcode? }
 */
export function quoteOrder(db, input = {}) {
  const s = getSettings(db);
  const type = input.order_type === 'delivery' ? 'delivery' : 'collection';
  const lines = phoneLines(input.items);
  const menu = new Map(getMenu(db).categories.flatMap((c) => c.items).map((i) => [i.id, i]));
  const problems = [];
  const priced = [];
  lines.forEach((l, n) => {
    const item = menu.get(l.item_id);
    if (!item) { problems.push({ line: n + 1, problem: `There is no item ${l.item_id} on the menu` }); return; }
    // Missing required choices: tell the agent which question to ask and what the options are
    const missing = item.modifier_groups.filter((g) => l.modifier_ids.filter((id) => g.modifiers.some((m) => m.id === id)).length < g.min_select);
    for (const g of missing) problems.push({ line: n + 1, item: item.name, problem: `Ask: ${g.name}`, group_id: g.id, choices: g.modifiers.map((m) => ({ modifier_id: m.id, name: m.name, extra: m.price_pence ? `+${pounds(m.price_pence)}` : 'free' })) });
    if (missing.length) return;
    try {
      const p = priceLine(db, l);
      priced.push(p);
    } catch (err) {
      if (!(err instanceof OrderError)) throw err;
      problems.push({ line: n + 1, item: item.name, problem: err.message });
    }
  });
  if (!problems.length) {
    const needs = new Map();
    for (const p of priced) needs.set(p.item.id, (needs.get(p.item.id) || 0) + p.qty);
    try { checkStock(db, needs); } catch (err) { if (!(err instanceof OrderError)) throw err; problems.push({ problem: err.message }); }
  }
  const subtotal = priced.reduce((t, p) => t + p.total, 0);
  let charge = 0;
  if (type === 'delivery') {
    if (!s.deliveries_enabled) problems.push({ problem: 'Deliveries are switched off. Offer collection.' });
    if (subtotal < s.delivery_min_spend_pence) problems.push({ problem: `Delivery needs at least ${pounds(s.delivery_min_spend_pence)} of food; this order is ${pounds(subtotal)}.` });
    if (input.postcode) {
      const area = checkDelivery(db, { postcode: input.postcode });
      if (!area.deliverable) problems.push({ problem: area.message });
    }
    charge = s.delivery_charge_pence;
  }
  return {
    ready_to_place: problems.length === 0,
    order_type: type,
    lines: priced.map((p) => ({ item_id: p.item.id, name: p.item.name, quantity: p.qty, choices: p.mods.map((m) => m.name), notes: p.notes, price: pounds(p.total), price_pence: p.total })),
    item_count: priced.reduce((t, p) => t + p.qty, 0),
    subtotal: pounds(subtotal), subtotal_pence: subtotal,
    delivery_charge: type === 'delivery' ? pounds(charge) : null, delivery_charge_pence: type === 'delivery' ? charge : null,
    total: pounds(subtotal + charge), total_pence: subtotal + charge,
    problems,
  };
}

// ---------- Wait time ----------

/** Wait for this order: the store's wait plus a minute for every item over four. */
export function orderWait(db, input = {}, now = new Date()) {
  const st = storeStatus(db, now);
  const type = input.order_type === 'delivery' ? 'delivery' : 'collection';
  const items = Math.max(0, Number(input.item_count) || 0);
  const base = type === 'delivery' ? st.estimated_delivery_minutes : st.estimated_collection_minutes;
  if (base == null) return { order_type: type, available: false, message: st.temporary_restrictions.join(' ') || 'Not taking this kind of order right now.' };
  const minutes = roundUp5(base + Math.max(0, items - 4));
  const ready = new Date(now.getTime() + minutes * 60000);
  const at = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', minute: '2-digit', hour12: true }).format(ready);
  return { order_type: type, available: true, minutes, range: `${minutes}-${minutes + (type === 'delivery' ? 10 : 5)} minutes`, ready_around: at };
}

// ---------- Placing an order ----------

export function initPhone(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS phone_requests (
    request_id TEXT PRIMARY KEY, order_id INTEGER NOT NULL, created_at TEXT NOT NULL)`);
}

const digits = (p) => String(p ?? '').replace(/\D/g, '').replace(/^44/, '0');

/**
 * Places a confirmed phone order. request_id (e.g. the call id) makes it safe to retry: the same id
 * never makes a second order. Rechecks the store status, prices and stock at the moment it's placed.
 * input: { request_id, order_type, customer_name, customer_phone, delivery_address?, postcode?, items, notes? }
 */
export function placePhoneOrder(db, input = {}, now = new Date()) {
  const requestId = String(input.request_id ?? '').trim();
  if (!requestId || requestId.length > 100) throw new OrderError('request_id is needed (use the call id) so an order is never placed twice');
  const seen = db.prepare('SELECT order_id FROM phone_requests WHERE request_id = ?').get(requestId);
  if (seen) return { placed: true, duplicate: true, ...phoneOrderSummary(getOrder(db, seen.order_id), now) };

  const st = storeStatus(db, now);
  const type = input.order_type === 'delivery' ? 'delivery' : 'collection';
  if (!st.telephone_orders_enabled) throw new OrderError(`Not taking phone orders right now. ${st.temporary_restrictions.join(' ')}`.trim());
  if (type === 'delivery' && !st.delivery_enabled) throw new OrderError('Deliveries are switched off. Offer collection.');
  const name = String(input.customer_name ?? '').trim();
  if (!name) throw new OrderError('Ask for the customer\'s name for the order');
  const phone = String(input.customer_phone ?? '').trim();
  if (digits(phone).length < 10) throw new OrderError('Ask for a phone number we can call back on');

  const quote = quoteOrder(db, { order_type: type, items: input.items, postcode: input.postcode });
  if (!quote.ready_to_place) {
    const err = new OrderError(quote.problems.map((p) => p.problem).join(' ')); err.problems = quote.problems; throw err;
  }
  let address = null;
  if (type === 'delivery') {
    address = [input.delivery_address, input.postcode].map((x) => String(x ?? '').trim()).filter(Boolean).join(', ');
    if (!String(input.delivery_address ?? '').trim()) throw new OrderError('Ask for the delivery address');
  }
  const lines = phoneLines(input.items);
  // The till has no delivery charge line yet, so the charge the caller was quoted goes on the ticket for the driver
  const charge = type === 'delivery' ? quote.delivery_charge_pence : 0;
  const wait = orderWait(db, { order_type: type, item_count: quote.item_count }, now);
  const notes = [`PHONE ORDER, not paid yet${wait.available ? `, told ${wait.range}` : ''}`,
    charge ? `Plus delivery charge ${pounds(charge)}, total to take ${quote.total}` : '',
    input.notes ? String(input.notes).slice(0, 300) : ''].filter(Boolean).join('. ');

  const order = createOrder(db, { order_type: type, customer_name: name, customer_phone: phone, delivery_address: address,
    payment_method: 'unpaid', taken_by: 'phone', notes, lines }, now);
  db.prepare('INSERT INTO phone_requests (request_id, order_id, created_at) VALUES (?, ?, ?)').run(requestId, order.id, now.toISOString());
  return { placed: true, duplicate: false, ...phoneOrderSummary(order, now), wait };
}

const STATUS_WORDS = {
  pending_payment: 'waiting for payment', new: 'received, not started yet', preparing: 'being made now',
  ready: 'ready', collected: 'collected', cancelled: 'cancelled',
};

function phoneOrderSummary(o, now = new Date()) {
  return {
    order_number: o.number,
    order_type: o.order_type,
    customer_name: o.customer_name,
    status: o.status,
    status_words: STATUS_WORDS[o.status] || o.status,
    items: o.lines.filter((l) => !l.removed_at).map((l) => `${l.quantity} × ${l.name}${l.modifiers.length ? ` (${l.modifiers.map((m) => m.name).join(', ')})` : ''}`),
    total: pounds(o.total_pence), total_pence: o.total_pence,
    to_pay: pounds(o.remaining_pence ?? o.total_pence),
    placed_today: o.business_day === londonDay(now),
  };
}

/** Today's order by its number, only if the caller's phone number matches the one on the order. */
export function phoneOrderStatus(db, { order_number, customer_phone } = {}, now = new Date()) {
  const n = Number(order_number);
  if (!Number.isInteger(n) || n < 1) throw new OrderError('Ask for the order number');
  const row = db.prepare('SELECT id, customer_phone FROM orders WHERE business_day = ? AND number = ?').get(londonDay(now), n);
  const given = digits(customer_phone);
  // Same answer whether the order is missing or the number doesn't match, so callers can't fish for other people's orders
  if (!row || !row.customer_phone || given.length < 10 || digits(row.customer_phone) !== given) {
    return { found: false, message: 'No order today matches that order number and phone number. Offer to pass them to staff.' };
  }
  const o = getOrder(db, row.id);
  const s = phoneOrderSummary(o, now);
  return { found: true, ...s, ...(o.status === 'new' || o.status === 'preparing' ? { wait: orderWait(db, { order_type: o.order_type }, now) } : {}) };
}

// ---------- Things the till can't do yet ----------

export function timeSlots() {
  return { scheduled_orders_enabled: false, slots: [], message: 'We only take orders for as soon as possible right now, not for later times or other days.' };
}

export function paymentLink() {
  return { sent: false, message: 'Card payment over the phone is not set up. The customer pays when they collect, or pays the driver on delivery.' };
}

/** The phone platform does the transfer itself; the till says where to and tells staff a caller is coming through. */
export function transferToStaff(db, { reason } = {}) {
  const s = getSettings(db);
  if (!s.staff_phone_number) return { transfer_available: false, message: 'There is no staff number set on the till. Apologise and ask them to call back or pop in.' };
  return { transfer_available: true, transfer_number: s.staff_phone_number, reason: String(reason ?? '').slice(0, 200) || null };
}

// ---------- Routes ----------

export function mountPhone(app, db, { apiKey = process.env.PHONE_API_KEY, now = () => new Date(), broadcast = () => {} } = {}) {
  initPhone(db);
  initPhoneAgent(db);
  mountPhoneAdmin(app, db, { now, broadcast });
  app.use('/api/phone', requirePhoneKey(apiKey));
  // Voice platforms usually call tools with POST and a JSON body, so every function takes POST (and GET with a query).
  const args = (req) => ({ ...req.query, ...(req.body || {}) });
  const fn = (path, run) => {
    const handler = (req, res, next) => {
      try { res.json(run(args(req))); } catch (err) {
        if (err instanceof OrderError) return res.status(400).json({ error: err.message, ...(err.problems ? { problems: err.problems } : {}) });
        next(err);
      }
    };
    app.get(`/api/phone/${path}`, handler);
    app.post(`/api/phone/${path}`, handler);
  };
  // The receptionist's 20 functions in the voice agent's own shapes: POST /api/phone/fn/<name> with the
  // function arguments as the JSON body. X-Call-Id and X-Caller-Phone tie it to a call (optional).
  app.post('/api/phone/fn/:name', (req, res) => {
    res.json(runPhoneFunction(db, req.params.name, req.body || {}, {
      callId: req.get('x-call-id') || null, callerPhone: req.get('x-caller-phone') || null, now: now(), broadcast,
    }));
  });
  fn('store-status', () => storeStatus(db, now()));
  fn('menu', (a) => phoneMenu(db, a));
  fn('check-delivery-address', (a) => checkDelivery(db, a));
  fn('calculate-order', (a) => quoteOrder(db, a));
  fn('wait-time', (a) => orderWait(db, a, now()));
  fn('time-slots', () => timeSlots());
  fn('create-order', (a) => {
    const r = placePhoneOrder(db, a, now());
    if (!r.duplicate) broadcast('order.created', getOrder(db, db.prepare('SELECT order_id FROM phone_requests WHERE request_id = ?').get(String(a.request_id).trim()).order_id));
    return r;
  });
  fn('order-status', (a) => phoneOrderStatus(db, a, now()));
  fn('payment-link', () => paymentLink());
  fn('transfer-to-staff', (a) => {
    const r = transferToStaff(db, a);
    if (r.transfer_available) broadcast('phone.transfer', { reason: r.reason });
    return r;
  });
}
