// Online ordering: the customer's web page (public/order/) and the few calls it is allowed to make.
// Everything customer-facing lives under /order, so the proxy only has to let that one path through:
// the till's own /api/* stays behind the café password.
//
// The till stays the source of truth. The page sends ids, quantities and notes; prices, stock, opening hours and
// deliveries are checked here. An order paid online waits as pending_payment (holding its stock, hidden from the
// till and kitchen) and only goes to the kitchen once the payment provider itself says it's paid.
import { optionNames, getMenu, getSettings, createOrder, getOrder, setOrderStatus, markCardPaid, checkScheduledFor, priceLine, checkStock, popularItems,
  stockSignature, normalisePhone, createCustomer, londonDay, londonHHMM, londonTime, OrderError, LOYALTY } from './db.js';
import { checkDelivery, openNow, storeStatus } from './phone.js';
import { hoursOn } from './phone-agent.js';
import { trackToken, trackView, orderForToken } from './tracker.js';
import { onlinePaymentsFromEnv } from './online-pay.js';

// Used until the till's own opening hours are filled in: the hours shown on scran.cafe
const SITE_HOURS = '09:00-14:00';
const SLOT_STEP = 15;
const MAX_LINES = 40;
const MAX_QTY = 20;
// A hosted payment page lasts 30 minutes; after this the order is let go and its stock put back
const HOLD_MINUTES = 35;

const pounds = (p) => `£${(p / 100).toFixed(2)}`;
const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const roundUp5 = (m) => Math.ceil(m / 5) * 5;
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

export function initOnline(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS online_orders (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id),
    request_id TEXT NOT NULL UNIQUE,     -- made by the page, so a double tap or a retry never orders twice
    pay TEXT NOT NULL,                   -- online | collection
    checkout_id TEXT,                    -- the payment provider's id for the current attempt
    checkout_url TEXT,
    payment_state TEXT NOT NULL,         -- waiting | failed | paid | expired | refunded | on_collection
    loyalty INTEGER NOT NULL DEFAULT 0,  -- wants sausages for this order
    email TEXT,
    marketing_ok INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`);
}
const onlineRow = (db, id) => db.prepare('SELECT * FROM online_orders WHERE order_id = ?').get(id);
const setPayment = (db, id, state) => db.prepare('UPDATE online_orders SET payment_state = ? WHERE order_id = ?').run(state, id);

// ---------- Is the shop open, and how long is the wait? ----------

const hoursFor = (s, date) => { const h = hoursOn(s, date) ?? SITE_HOURS; return h === 'closed' ? null : h; };

/** Minutes until an order placed now is ready: the same sum the phone line quotes from the live kitchen. */
export function onlineWait(db, type, itemCount = 0, now = new Date()) {
  const s = getSettings(db);
  const st = storeStatus(db, now);
  const base = Math.max(s.phone_min_wait_minutes, (st.average_completion_minutes ?? 0) + st.outstanding_orders * s.phone_minutes_per_queued_order);
  const min = roundUp5(base + s.kitchen_delay_minutes + Math.max(0, itemCount - 4) + (type === 'delivery' ? s.delivery_extra_minutes : 0));
  return { min, max: min + (type === 'delivery' ? 10 : 5) };
}

/** Can an order go in for as soon as possible? It has to be ready before closing. */
function asapOpen(db, type, itemCount, now) {
  const s = getSettings(db);
  if (s.ignore_opening_hours) return true; // testing
  const today = londonDay(now);
  const span = hoursFor(s, today);
  if (!span || !openNow({ [weekdayOf(today)]: span }, now).is_open) return false;
  return toMin(londonHHMM(now)) + onlineWait(db, type, itemCount, now).max <= toMin(span.slice(6));
}
const weekdayOf = (date) => ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${date}T12:00:00Z`).getUTCDay()];

/** Times that can be picked for later, every 15 minutes while open: [{ date, times: ['10:00', ...] }] */
export function onlineSlots(db, type, now = new Date(), itemCount = 0) {
  const s = getSettings(db);
  const today = londonDay(now);
  const days = [];
  for (let n = 0; n <= s.scheduled_days_ahead; n++) {
    const date = addDays(today, n);
    const span = hoursFor(s, date);
    if (!span) continue;
    const [open, close] = span.split('-').map(toMin);
    // Not before the kitchen could have it ready: opening time (or now) plus the wait
    const earliest = n === 0 ? Math.max(open, toMin(londonHHMM(now))) + onlineWait(db, type, itemCount, now).max : open + 15;
    const times = [];
    for (let m = Math.ceil(earliest / SLOT_STEP) * SLOT_STEP; m <= close - SLOT_STEP; m += SLOT_STEP) times.push(toHHMM(m));
    if (times.length) days.push({ date, times });
  }
  return days;
}

/** What the page needs to know before anyone picks anything. */
export function shopStatus(db, payments, now = new Date()) {
  const s = getSettings(db);
  const canPay = !!payments || s.online_pay_on_collection;
  const on = s.online_orders_enabled && canPay;
  const span = hoursFor(s, londonDay(now));
  // No delivery area on the till means staff check each address, which can't work for an order that's already paid
  const delivers = s.deliveries_enabled && !!s.delivery_postcodes.trim();
  const type = (t, enabled) => ({ enabled: on && enabled, asap: on && enabled && asapOpen(db, t, 0, now), wait: onlineWait(db, t, 0, now) });
  return {
    taking_orders: on,
    message: on ? null : 'Online ordering is off right now. Give us a ring or pop in.',
    hours_today: span,
    collection: type('collection', true),
    delivery: { ...type('delivery', delivers), charge_pence: s.delivery_charge_pence, minimum_pence: s.delivery_min_spend_pence },
    pay_online: !!payments,
    pay_on_collection: s.online_pay_on_collection,
    pretend_payments: payments?.mode === 'simulate',
    contact_phone: s.online_contact_phone || null,
    loyalty: { per_sausage_pence: LOYALTY.min_spend_pence, sausages_for_reward: LOYALTY.sausages_for_reward, reward_pence: LOYALTY.reward_pence },
    max_quantity: MAX_QTY,
  };
}

/** Questions answered with a number: every choice is "1 something" and there's room for more than one (sugars). "None" is just nought. */
const isNone = (m) => /^none$/i.test(m.name.trim());
const isSugars = (g) => g.max_select > 1 && !g.min_select && g.modifiers.some((m) => !isNone(m)) && g.modifiers.every((m) => isNone(m) || /^1 \S/.test(m.name));
// Extras (sausage, bacon, an egg) can be had more than once too. Free ones (salt, pepper) are a plain tick.
const EXTRA_EACH = 4;
const isExtras = (g) => g.max_select > 1 && /\badd anything\b/i.test(g.name);
const EXTRA_LABELS = { '1 sausage': 'a sausage', '1 bacon': 'a rasher of bacon', '1 spam slice': 'a slice of spam', '1 black pudding': 'a slice of black pudding',
  '1 egg': 'an egg', '1 fried bread': 'a slice of fried bread', '1 slice of toast': 'a slice of toast', 'hash brown': 'a hash brown' };
// "Regular Breadcake" and "Large Breadcake (Extra meat)" are one bread in two sizes: the page shows Breadcake, then its sizes
const SIZE = /^(regular|normal|large|massive) breadcake(?: \((.+)\))?$/i;
function sizeOf(g, m) {
  const s = g.max_select === 1 && g.modifiers.filter((x) => SIZE.test(x.name.trim())).length > 1 && m.name.trim().match(SIZE);
  return s ? { of: 'Breadcake', name: /^normal$/i.test(s[1]) ? 'Regular' : s[1], note: s[2] ? s[2][0] + s[2].slice(1).toLowerCase() : null } : null;
}
/** One choice as the page shows it. label = the customer's wording; up_to = how many they can have (null = just a tick). */
function onlineOption(g, m) {
  const name = m.name.trim(), sugars = isSugars(g), extras = isExtras(g);
  const bare = name.replace(/^1 /, '');
  return { id: m.id, name: m.name, price_pence: m.price_pence, is_default: m.is_default, size: sizeOf(g, m),
    label: sugars ? bare[0].toUpperCase() + bare.slice(1) : extras ? `Add ${EXTRA_LABELS[name.toLowerCase()] || bare.toLowerCase()}` : m.name,
    up_to: sugars ? g.max_select : extras && m.price_pence ? Math.min(EXTRA_EACH, g.max_select) : null };
}

/** The live menu, with only what a customer should see. Free things (tap water) are for the counter. */
export function onlineMenu(db) {
  const categories = getMenu(db).categories.map((c) => ({
    id: c.id, name: c.name,
    items: c.items.filter((i) => i.price_pence > 0).map((i) => ({
      id: i.id, name: i.name, description: i.description || null, subgroup: i.subgroup, price_pence: i.price_pence,
      sold_out: i.sold_out || i.stock_count === 0, left: i.stock_count != null && i.stock_count <= 5 ? i.stock_count : null,
      groups: i.modifier_groups.filter((g) => g.modifiers.length).map((g) => ({ id: g.id, name: g.name, min: g.min_select, max: g.max_select,
        options: g.modifiers.filter((m) => !(isSugars(g) && isNone(m))).map((m) => onlineOption(g, m)) })),
    })),
  })).filter((c) => c.items.length);
  const shown = new Set(categories.flatMap((c) => c.items).map((i) => i.id));
  return { categories, popular: popularItems(db, { limit: 12 }).map((p) => p.item_id ?? p.id).filter((id) => shown.has(id)).slice(0, 6) };
}

// ---------- Placing an order ----------

function readLines(items) {
  if (!Array.isArray(items) || !items.length) throw new OrderError('Your basket is empty');
  if (items.length > MAX_LINES) throw new OrderError('That’s a big order. Give us a ring and we’ll sort it.');
  return items.map((i) => {
    const quantity = Number(i?.quantity ?? 1);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) throw new OrderError(`We can do up to ${MAX_QTY} of one thing online. Give us a ring for more.`);
    const ids = (Array.isArray(i?.modifier_ids) ? i.modifier_ids : []).slice(0, 100).map(Number);
    if (ids.some((id) => ids.filter((x) => x === id).length > EXTRA_EACH)) throw new OrderError(`We can do up to ${EXTRA_EACH} of each extra online. Give us a ring for more.`);
    // Only menu items: never the till's open-price custom lines
    return { item_id: Number(i?.item_id), quantity, modifier_ids: ids, notes: clip(i?.notes, 140) || undefined };
  });
}

function readTime(db, type, when, itemCount, now) {
  if (when == null || when === 'asap') {
    if (!asapOpen(db, type, itemCount, now)) throw new OrderError('We can’t do that one right away. Pick a time instead.');
    return null;
  }
  const m = /^(\d{4}-\d{2}-\d{2}) ([0-2]\d:[0-5]\d)$/.exec(String(when));
  const day = m && onlineSlots(db, type, now, itemCount).find((d) => d.date === m[1]);
  if (!day?.times.includes(m[2])) throw new OrderError('That time has gone. Pick another.');
  return checkScheduledFor(db, londonTime(m[1], m[2]).toISOString(), now);
}

/** Checks everything again and puts the order on the till. Returns { order, created }. */
export function placeOnlineOrder(db, input = {}, { payments = null, now = new Date() } = {}) {
  const requestId = String(input.request_id ?? '');
  if (!/^[\w-]{16,64}$/.test(requestId)) throw new OrderError('Something went wrong. Refresh the page and try again.');
  const seen = db.prepare('SELECT order_id FROM online_orders WHERE request_id = ?').get(requestId);
  if (seen) return { order: getOrder(db, seen.order_id), created: false };

  const s = getSettings(db);
  if (!s.online_orders_enabled) throw new OrderError('Online ordering has just been switched off. Give us a ring or pop in.');
  const type = input.order_type === 'delivery' ? 'delivery' : 'collection';
  if (type === 'delivery' && (!s.deliveries_enabled || !s.delivery_postcodes.trim())) throw new OrderError('Deliveries are off right now. You can still collect.');
  const pay = input.pay === 'collection' ? 'collection' : 'online';
  if (pay === 'collection' && (!s.online_pay_on_collection || type === 'delivery')) throw new OrderError('This order needs paying for online');
  if (pay === 'online' && !payments) throw new OrderError('Card payments are off right now. Give us a ring or pop in.');

  const name = clip(input.name, 40);
  if (!name) throw new OrderError('Tell us your name so we can shout it');
  const phone = normalisePhone(input.phone);
  if (!/^0\d{9,10}$/.test(phone)) throw new OrderError('Enter a UK phone number, e.g. 07700 900123');
  const email = clip(input.email, 120).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new OrderError('That email address does not look right');

  const lines = readLines(input.items);
  const priced = lines.map((l) => priceLine(db, l));
  const needs = new Map(); for (const p of priced) needs.set(p.item.id, (needs.get(p.item.id) || 0) + p.qty);
  checkStock(db, needs);
  const food = priced.reduce((t, p) => t + p.total, 0);
  const itemCount = priced.reduce((t, p) => t + p.qty, 0);
  let address = null; let charge = 0;
  if (type === 'delivery') {
    const street = clip(input.address, 160);
    if (!street) throw new OrderError('Where are we bringing it? Add your address.');
    const area = checkDelivery(db, { postcode: input.postcode });
    if (!area.valid_postcode) throw new OrderError('That postcode doesn’t look right');
    if (!area.deliverable) throw new OrderError('Sorry, that’s outside our delivery area. You can still collect.');
    if (food < s.delivery_min_spend_pence) throw new OrderError(`Delivery starts at ${pounds(s.delivery_min_spend_pence)} of food`);
    address = `${street}, ${area.postcode}`;
    charge = s.delivery_charge_pence;
  }
  const total = food + charge;
  if (total <= 0) throw new OrderError('Your basket is empty');
  // Never charge a price the customer didn't see
  if (Number(input.expected_total_pence) !== total) throw new OrderError(`Our prices have just changed: this now comes to ${pounds(total)}. Check your basket and try again.`);
  const scheduledFor = readTime(db, type, input.when, itemCount, now);

  const order = createOrder(db, {
    order_type: type, customer_name: name, customer_phone: phone, delivery_address: address, notes: clip(input.notes, 300) || null,
    payment_method: pay === 'online' ? 'card' : 'unpaid', scheduled_for: scheduledFor,
    // station 'none': on the bill, but nothing for the kitchen to make or tick
    lines: charge ? [...lines, { custom_name: 'Delivery', custom_price_pence: charge, station: 'none' }] : lines,
  }, now, { awaitCard: pay === 'online' });
  db.prepare("UPDATE orders SET source = 'online' WHERE id = ?").run(order.id);
  db.prepare('INSERT INTO online_orders (order_id, request_id, pay, payment_state, loyalty, email, marketing_ok, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(order.id, requestId, pay, pay === 'online' ? 'waiting' : 'on_collection', input.loyalty ? 1 : 0, email || null, input.marketing_ok ? 1 : 0, now.toISOString());
  if (pay === 'collection') addLoyalty(db, order.id, now);
  return { order: getOrder(db, order.id), created: true };
}

/** Put a placed order on their loyalty (joining them if they're new). Never stops the order. */
function addLoyalty(db, id, now) {
  const row = onlineRow(db, id);
  const o = getOrder(db, id);
  if (!row?.loyalty || o.customer_id != null) return;
  try {
    const member = db.prepare('SELECT id FROM customers WHERE phone = ?').get(normalisePhone(o.customer_phone))
      ?? createCustomer(db, { name: o.customer_name, phone: o.customer_phone, email: row.email, marketing_ok: !!row.marketing_ok }, now);
    db.prepare('UPDATE orders SET customer_id = ? WHERE id = ?').run(member.id, id);
  } catch (err) { console.error('Online order loyalty:', err.message); }
}

/** What the customer's page shows about their own order. */
function orderView(db, order) {
  const row = onlineRow(db, order.id);
  const v = trackView(db, order);
  // Whoever typed a phone number in only learns what this order earns, not that member's balance
  const { member, ...rest } = v;
  return {
    ...rest,
    // No order number until it's really an order
    number: order.status === 'pending_payment' || row?.payment_state === 'expired' ? null : v.number,
    payment: row?.payment_state ?? null,
    total_pence: order.total_pence, to_pay_pence: order.remaining_pence,
    delivery_address: order.delivery_address, notes: order.notes,
    earns: member ? member.earned : 0,
    bill: order.lines.filter((l) => !l.removed_at).map((l) => ({ qty: l.quantity, name: l.name, options: optionNames(l.modifiers), notes: l.notes, total_pence: l.line_total_pence })),
  };
}

// ---------- Routes ----------

/** At most `max` goes per visitor in `ms`. Caddy puts the visitor's address last in X-Forwarded-For. */
function limiter(max, ms) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = String(req.get('x-forwarded-for') || '').split(',').at(-1).trim() || req.socket.remoteAddress || '?';
    const t = Date.now();
    const recent = (hits.get(ip) || []).filter((x) => t - x < ms);
    if (recent.length >= max) return res.status(429).json({ error: 'Slow down a bit. Try again in a few minutes, or give us a ring.' });
    recent.push(t); hits.set(ip, recent);
    if (hits.size > 5000) for (const [k, v] of hits) if (t - v.at(-1) > ms) hits.delete(k);
    next();
  };
}

export function mountOnline(app, db, { broadcast = () => {}, payments = onlinePaymentsFromEnv(), now = () => new Date(), sweepMs = 15000,
  ordersPerTenMinutes = 12 } = {}) {
  initOnline(db);
  const api = '/order/api';
  app.use(api, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const withStock = (fn) => { const before = stockSignature(db); const out = fn(); if (stockSignature(db) !== before) broadcast('menu.updated', getMenu(db)); return out; };
  const find = (req) => {
    const order = orderForToken(db, req.params.token);
    if (!order || order.source !== 'online') throw Object.assign(new Error('We can’t find that order'), { status: 404 });
    return order;
  };

  // Two taps at once share one payment page, so nobody can pay on a page we've lost track of
  const starting = new Map();
  function startPayment(order) {
    if (!starting.has(order.id)) starting.set(order.id, openPayment(order).finally(() => starting.delete(order.id)));
    return starting.get(order.id);
  }
  async function openPayment(order) {
    const checkout = await payments.start(order, trackToken(db, order.id));
    db.prepare("UPDATE online_orders SET checkout_id = ?, checkout_url = ?, payment_state = 'waiting' WHERE order_id = ?").run(checkout.id, checkout.url, order.id);
    return checkout.url;
  }

  /** Ask the provider how this payment is going, and act on it. Safe to call as often as you like. */
  async function settle(id) {
    const row = onlineRow(db, id);
    if (!payments || row?.pay !== 'online' || !row.checkout_id || !['waiting', 'failed'].includes(row.payment_state)) return getOrder(db, id);
    const c = await payments.get(row.checkout_id);
    const order = getOrder(db, id);
    const state = onlineRow(db, id).payment_state; // may have moved on while we were asking
    if (!['waiting', 'failed'].includes(state)) return order;
    if (c.status === 'failed') { setPayment(db, id, 'failed'); return order; }
    if (c.status !== 'paid') return order;
    if (c.amount_pence !== order.total_pence) { console.error(`Online order ${id}: paid ${c.amount_pence}p but the bill is ${order.total_pence}p. Not released.`); return order; }
    if (order.status === 'cancelled') {
      // Cancelled by staff while they were paying: give the money straight back
      setPayment(db, id, 'refunded');
      try { await payments.refund(c.payment_id, c.amount_pence); } catch (err) { setPayment(db, id, 'waiting'); throw err; }
      return order;
    }
    const r = markCardPaid(db, id, c.payment_id, now(), c.amount_pence);
    setPayment(db, id, 'paid');
    addLoyalty(db, id, now());
    const saved = getOrder(db, id);
    if (r.changed) broadcast('order.created', saved);
    return saved;
  }

  /** Nobody paid in time (or they backed out): close the payment first, then let the order and its stock go. */
  async function letGo(id) {
    const row = onlineRow(db, id);
    if (row.checkout_id) await payments.cancel(row.checkout_id);
    const order = await settle(id);
    if (order.status !== 'pending_payment') return order;
    setPayment(db, id, 'expired');
    return withStock(() => setOrderStatus(db, id, 'cancelled', now()));
  }

  // Customers often close the payment page without coming back, so the till checks for itself
  let sweeping = false;
  async function sweep() {
    if (sweeping || !payments) return;
    sweeping = true;
    try {
      const rows = db.prepare(`SELECT p.order_id, p.created_at, o.status FROM online_orders p JOIN orders o ON o.id = p.order_id
        WHERE p.pay = 'online' AND p.payment_state IN ('waiting', 'failed')`).all();
      for (const r of rows) {
        const old = now() - Date.parse(r.created_at) > HOLD_MINUTES * 60000;
        try {
          if (old && r.status === 'pending_payment') await letGo(r.order_id);
          else if ((await settle(r.order_id)).status === 'cancelled' && old) setPaymentIfOpen(r.order_id);
        } catch (err) { console.error(`Online order ${r.order_id}:`, err.message); }
      }
    } finally { sweeping = false; }
  }
  const setPaymentIfOpen = (id) => { if (['waiting', 'failed'].includes(onlineRow(db, id).payment_state)) setPayment(db, id, 'expired'); };
  if (sweepMs) setInterval(sweep, sweepMs).unref?.();

  app.get(`${api}/shop`, (_req, res) => res.json(shopStatus(db, payments, now())));
  app.get(`${api}/menu`, (_req, res) => res.json(onlineMenu(db)));
  app.get(`${api}/times`, (req, res) => {
    const type = req.query.type === 'delivery' ? 'delivery' : 'collection';
    const items = Math.min(500, Math.max(0, Number(req.query.items) || 0));
    res.json({ asap: asapOpen(db, type, items, now()), wait: onlineWait(db, type, items, now()), days: onlineSlots(db, type, now(), items) });
  });
  app.get(`${api}/postcode/:postcode`, limiter(60, 600000), (req, res) => {
    const a = checkDelivery(db, { postcode: req.params.postcode });
    res.json({ valid: a.valid_postcode, delivers: a.deliverable, postcode: a.postcode ?? null });
  });

  app.post(`${api}/orders`, limiter(ordersPerTenMinutes, 600000), async (req, res) => {
    const { order, created } = withStock(() => placeOnlineOrder(db, req.body || {}, { payments, now: now() }));
    const token = trackToken(db, order.id);
    if (order.status !== 'pending_payment') {
      if (created) broadcast('order.created', order);
      return res.status(created ? 201 : 200).json({ token, pay_url: null });
    }
    try {
      res.status(created ? 201 : 200).json({ token, pay_url: onlineRow(db, order.id).checkout_url || await startPayment(order) });
    } catch (err) {
      console.error('Starting an online payment:', err.message);
      // The order is kept, so trying again picks up the same one
      res.status(502).json({ error: 'We couldn’t start the card payment. Try again in a minute, or give us a ring.' });
    }
  });

  app.get(`${api}/orders/:token`, async (req, res) => {
    let order = find(req);
    try { order = await settle(order.id); } catch (err) { console.error(`Online order ${order.id}:`, err.message); }
    res.json(orderView(db, order));
  });
  // Card declined, or they closed the payment page: another go at the same order
  app.post(`${api}/orders/:token/pay`, limiter(20, 600000), async (req, res) => {
    let order = await settle(find(req).id);
    if (order.status !== 'pending_payment') return res.json({ pay_url: null });
    const row = onlineRow(db, order.id);
    if (row.payment_state === 'waiting' && row.checkout_url) return res.json({ pay_url: row.checkout_url });
    if (row.checkout_id) {
      // Close the old attempt first so they can't pay twice, then make sure it hadn't just gone through
      await payments.cancel(row.checkout_id);
      order = await settle(order.id);
      if (order.status !== 'pending_payment') return res.json({ pay_url: null });
    }
    res.json({ pay_url: await startPayment(order) });
  });
  app.post(`${api}/orders/:token/cancel`, async (req, res) => {
    const order = find(req);
    if (order.status !== 'pending_payment') throw new OrderError('That order has already gone through. Give us a ring to change it.');
    res.json(orderView(db, await letGo(order.id)));
  });

  // SumUp says a payment changed. The message itself isn't trusted: we ask SumUp.
  app.post(`${api}/payment-update`, async (req, res) => {
    res.json({ ok: true });
    const row = db.prepare('SELECT order_id FROM online_orders WHERE checkout_id = ?').get(String(req.body?.id ?? ''));
    if (row) try { await settle(row.order_id); } catch (err) { console.error('Payment update:', err.message); }
  });

  // Demos only: the pretend payment page's buttons
  if (payments?.mode === 'simulate') {
    app.post(`${api}/orders/:token/pretend`, async (req, res) => {
      const order = find(req);
      payments.finish(onlineRow(db, order.id).checkout_id, req.body?.ok !== false);
      res.json(orderView(db, await settle(order.id)));
    });
  }
  return { sweep, settle };
}
