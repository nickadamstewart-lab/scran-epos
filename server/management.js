// Management site (scran.cafe/management): sales reports for managers, read-only.
// Everything under /management/api needs a manager sign-in. The password is never stored:
// the server only has MANAGER_PASS_HASH (make one with `npm run manager-password`).
import { scryptSync, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import { getOrder, londonDay, vatSummary, vatByOrder } from './db.js';
import { getStaff } from './kds.js';

const COOKIE = 'scran_mgr';
const SESSION_DAYS = 30;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const LIVE = `o.status NOT IN ('cancelled', 'pending_payment')`;

// ---------- Password and sessions ----------

/** "scrypt:<salt hex>:<hash hex>". Hex and colons only, so it is safe in a .env file. */
export function hashPassword(password, salt = randomBytes(16)) {
  return `scrypt:${salt.toString('hex')}:${scryptSync(String(password), salt, 32).toString('hex')}`;
}

export function checkPassword(password, stored) {
  const [kind, saltHex, hashHex] = String(stored || '').split(':');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, 'hex');
  const got = scryptSync(String(password ?? ''), Buffer.from(saltHex, 'hex'), want.length);
  return timingSafeEqual(want, got);
}

// Sessions are signed with a key made from the password hash, so changing the password signs everyone out
const sessionKey = (stored) => createHmac('sha256', 'scran-management-session').update(stored).digest();
export function makeSession(stored, now = Date.now()) {
  const exp = String(now + SESSION_DAYS * 86400000);
  return `${exp}.${createHmac('sha256', sessionKey(stored)).update(exp).digest('hex')}`;
}
export function validSession(token, stored, now = Date.now()) {
  if (!stored || !token) return false;
  const [exp, sig] = String(token).split('.');
  if (!exp || !sig || !(Number(exp) > now)) return false;
  const want = createHmac('sha256', sessionKey(stored)).update(exp).digest('hex');
  return want.length === sig.length && timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

const readCookie = (req, name) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
};

// ---------- Reports ----------

const addDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);
// Monday of that day's week
const weekOf = (day) => addDays(day, -((new Date(day + 'T12:00:00Z').getUTCDay() + 6) % 7));
const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' });
const londonHour = (iso) => Number(hourFmt.format(new Date(iso)));

/** Checks ?from=&to= (YYYY-MM-DD, London days). Defaults to today. */
export function parseRange(q = {}, today = londonDay()) {
  const from = DAY_RE.test(q.from || '') ? q.from : today;
  const to = DAY_RE.test(q.to || '') ? q.to : from;
  if (to < from) throw Object.assign(new Error('The end date is before the start date'), { status: 400 });
  if (daysBetween(from, to) > 400) throw Object.assign(new Error('Pick a range of 400 days or less'), { status: 400 });
  return { from, to };
}

// Refunds are counted on the day they were given (London time), whatever day the order was
function refundsIn(db, from, to) {
  const lo = new Date(Date.parse(from + 'T00:00:00Z') - 86400000).toISOString();
  const hi = new Date(Date.parse(to + 'T00:00:00Z') + 2 * 86400000).toISOString();
  return db.prepare(`SELECT r.*, o.number, o.business_day, o.customer_name FROM order_refunds r JOIN orders o ON o.id = r.order_id
    WHERE r.at >= ? AND r.at <= ? ORDER BY r.at DESC`).all(lo, hi)
    .map((r) => ({ ...r, day: londonDay(new Date(r.at)) })).filter((r) => r.day >= from && r.day <= to);
}

function headline(db, from, to) {
  const o = db.prepare(`SELECT COUNT(*) AS orders, COALESCE(SUM(total_pence), 0) AS sales FROM orders o
    WHERE ${LIVE} AND o.business_day BETWEEN ? AND ?`).get(from, to);
  const refunds = refundsIn(db, from, to).reduce((t, r) => t + r.amount_pence, 0);
  return { orders: o.orders, sales_pence: o.sales, refunds_pence: refunds, net_pence: o.sales - refunds };
}

/** Everything the dashboard shows for a range of days. */
export function salesSummary(db, { from, to }, compare = null) {
  const orders = db.prepare(`SELECT * FROM orders o WHERE o.business_day BETWEEN ? AND ? ORDER BY o.id`).all(from, to);
  const live = orders.filter((o) => o.status !== 'cancelled' && o.status !== 'pending_payment');
  const voids = orders.filter((o) => o.status === 'cancelled' && o.voided_at);
  const refunds = refundsIn(db, from, to);
  const sum = (list, f) => list.reduce((t, x) => t + (f(x) || 0), 0);
  const staff = getStaff(db);
  const staffName = (id) => (id == null ? null : staff.find((p) => p.id === id)?.name || id);

  // Day by day, every day in the range (days with no sales show as zero)
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push({ day: d, orders: 0, sales_pence: 0, refunds_pence: 0 });
  const byDay = new Map(days.map((d) => [d.day, d]));
  for (const o of live) { const d = byDay.get(o.business_day); d.orders++; d.sales_pence += o.total_pence; }
  for (const r of refunds) byDay.get(r.day).refunds_pence += r.amount_pence;
  const weeks = [];
  for (const d of days) {
    const wk = weekOf(d.day);
    let w = weeks.at(-1);
    if (!w || w.week !== wk) weeks.push(w = { week: wk, orders: 0, sales_pence: 0, refunds_pence: 0 });
    w.orders += d.orders; w.sales_pence += d.sales_pence; w.refunds_pence += d.refunds_pence;
  }

  // Money taken, by how it was paid (payments on orders that weren't voided)
  const pays = db.prepare(`SELECT p.method, p.amount_pence, p.card_brand FROM order_payments p JOIN orders o ON o.id = p.order_id
    WHERE o.status != 'cancelled' AND o.business_day BETWEEN ? AND ?`).all(from, to);
  const methods = {};
  const brands = {};
  for (const p of pays) {
    methods[p.method] ??= { method: p.method, count: 0, pence: 0, refunded_pence: 0 };
    methods[p.method].count++; methods[p.method].pence += p.amount_pence;
    if (p.method === 'card') { const b = p.card_brand || 'Card'; brands[b] = (brands[b] || 0) + p.amount_pence; }
  }
  for (const r of refunds) {
    methods[r.method] ??= { method: r.method, count: 0, pence: 0, refunded_pence: 0 };
    methods[r.method].refunded_pence += r.amount_pence;
  }

  const byType = {};
  for (const o of live) {
    byType[o.order_type] ??= { type: o.order_type, orders: 0, sales_pence: 0 };
    byType[o.order_type].orders++; byType[o.order_type].sales_pence += o.total_pence;
  }

  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, sales_pence: 0 }));
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((name) => ({ name, orders: 0, sales_pence: 0, days: 0 }));
  for (const d of days) weekdays[(new Date(d.day + 'T12:00:00Z').getUTCDay() + 6) % 7].days++;
  for (const o of live) {
    const h = hours[londonHour(o.created_at)]; h.orders++; h.sales_pence += o.total_pence;
    const w = weekdays[(new Date(o.business_day + 'T12:00:00Z').getUTCDay() + 6) % 7]; w.orders++; w.sales_pence += o.total_pence;
  }

  // Items and categories. Line totals are before any bill discount.
  const lines = db.prepare(`SELECT l.item_id, l.name, l.quantity, l.line_total_pence, c.name AS category FROM order_lines l
    JOIN orders o ON o.id = l.order_id LEFT JOIN items i ON i.id = l.item_id LEFT JOIN categories c ON c.id = i.category_id
    WHERE ${LIVE} AND l.removed_at IS NULL AND o.business_day BETWEEN ? AND ?`).all(from, to);
  const items = new Map();
  const cats = new Map();
  for (const l of lines) {
    const key = l.item_id ?? `custom:${l.name}`;
    const it = items.get(key) || { name: l.name, category: l.category || 'Custom items', quantity: 0, sales_pence: 0 };
    it.quantity += l.quantity; it.sales_pence += l.line_total_pence; items.set(key, it);
    const cn = l.category || 'Custom items';
    const c = cats.get(cn) || { name: cn, quantity: 0, sales_pence: 0 };
    c.quantity += l.quantity; c.sales_pence += l.line_total_pence; cats.set(cn, c);
  }

  // Staff: who took the orders, who gave refunds, who voided bills
  const people = new Map();
  const person = (id) => {
    const k = id ?? '';
    if (!people.has(k)) people.set(k, { id: id ?? null, name: id == null ? 'Not recorded' : staffName(id), orders: 0, sales_pence: 0, refunds: 0, refunds_pence: 0, voids: 0, voids_pence: 0 });
    return people.get(k);
  };
  for (const o of live) { const p = person(o.taken_by); p.orders++; p.sales_pence += o.total_pence; }
  for (const r of refunds) { const p = person(r.refunded_by); p.refunds++; p.refunds_pence += r.amount_pence; }
  for (const o of voids) { const p = person(o.voided_by); p.voids++; p.voids_pence += o.total_pence; }

  const comps = live.filter((o) => o.discount_kind === 'comp');
  const discounted = live.filter((o) => o.discount_kind && o.discount_kind !== 'comp');
  const rewarded = live.filter((o) => o.loyalty_reward_pence > 0);
  const sales = sum(live, (o) => o.total_pence);
  const refunded = sum(refunds, (r) => r.amount_pence);
  const span = daysBetween(from, to) + 1;

  return {
    from, to, days_in_range: span,
    totals: {
      orders: live.length,
      sales_pence: sales,
      gross_pence: sum(live, (o) => o.subtotal_pence),
      refunds_pence: refunded,
      net_pence: sales - refunded,
      average_pence: live.length ? Math.round(sales / live.length) : 0,
      discounts: { count: discounted.length, pence: sum(discounted, (o) => o.discount_pence) },
      comps: { count: comps.length, pence: sum(comps, (o) => o.discount_pence) },
      loyalty_rewards: { count: rewarded.length, pence: sum(rewarded, (o) => o.loyalty_reward_pence) },
      voids: { count: voids.length, pence: sum(voids, (o) => o.total_pence) },
      unpaid_pence: sum(live.filter((o) => o.payment_method === 'unpaid'), (o) => o.total_pence),
      customers: new Set(live.filter((o) => o.customer_id != null).map((o) => o.customer_id)).size,
      vat: vatSummary(db, live, refunds),
    },
    // What to compare against: the range asked for (e.g. the same day last week), or the same number of days just before
    previous: (() => {
      const pf = compare?.from || addDays(from, -span), pt = compare?.to || addDays(from, -1);
      return { from: pf, to: pt, ...headline(db, pf, pt) };
    })(),
    days, weeks,
    payment_methods: Object.values(methods).sort((a, b) => b.pence - a.pence),
    card_brands: Object.entries(brands).map(([brand, pence]) => ({ brand, pence })).sort((a, b) => b.pence - a.pence),
    order_types: Object.values(byType).sort((a, b) => b.sales_pence - a.sales_pence),
    hours: hours.filter((h) => h.orders),
    weekdays,
    items: [...items.values()].sort((a, b) => b.sales_pence - a.sales_pence || b.quantity - a.quantity),
    categories: [...cats.values()].sort((a, b) => b.sales_pence - a.sales_pence),
    staff: [...people.values()].sort((a, b) => b.sales_pence - a.sales_pence || b.orders - a.orders),
    refunds: refunds.map((r) => ({ id: r.id, order_id: r.order_id, order_number: r.number, order_day: r.business_day, customer_name: r.customer_name,
      amount_pence: r.amount_pence, method: r.method, how: r.how, reason: r.reason, by: staffName(r.refunded_by), at: r.at })),
    voids: voids.reverse().map((o) => ({ order_id: o.id, order_number: o.number, order_day: o.business_day, customer_name: o.customer_name,
      total_pence: o.total_pence, reason: o.void_reason, by: staffName(o.voided_by), at: o.voided_at })),
  };
}

/** Orders in a range, newest first, for the Orders tab. Search by ticket number, customer name or card last 4. */
export function listRangeOrders(db, { from, to, q, limit = 300 }) {
  const staff = getStaff(db);
  const text = String(q ?? '').trim().toLowerCase().replace(/^#/, '');
  const rows = db.prepare(`SELECT o.id, o.number, o.business_day, o.created_at, o.order_type, o.customer_name, o.status, o.payment_method,
      o.total_pence, o.refunded_pence, o.discount_kind, o.taken_by,
      (SELECT GROUP_CONCAT(COALESCE(p.card_last4, ''), ',') FROM order_payments p WHERE p.order_id = o.id) AS last4s,
      (SELECT SUM(l.quantity) FROM order_lines l WHERE l.order_id = o.id AND l.removed_at IS NULL) AS items
    FROM orders o WHERE o.status != 'pending_payment'
      AND NOT (o.source IS 'online' AND o.status = 'cancelled' AND o.paid_at IS NULL AND o.voided_at IS NULL AND o.payment_method = 'card') AND o.business_day BETWEEN ? AND ? ORDER BY o.id DESC`).all(from, to);
  const hits = text ? rows.filter((o) => String(o.number) === text || (o.customer_name || '').toLowerCase().includes(text) || (o.last4s || '').split(',').includes(text)) : rows;
  return {
    total: hits.length,
    orders: hits.slice(0, limit).map(({ last4s, ...o }) => ({ ...o, taken_by_name: o.taken_by ? staff.find((p) => p.id === o.taken_by)?.name || o.taken_by : null })),
  };
}

/** One order in full, with staff names. The card fingerprint never leaves the server (getOrder drops it). */
export function orderDetail(db, id) {
  const o = getOrder(db, id);
  if (!o) return null;
  const staff = getStaff(db);
  const name = (sid) => (sid == null ? null : staff.find((p) => p.id === sid)?.name || sid);
  return {
    ...o,
    taken_by_name: name(o.taken_by), voided_by_name: name(o.voided_by),
    refunds: o.refunds.map((r) => ({ ...r, by_name: name(r.refunded_by) })),
    payments: o.payments.map((p) => ({ ...p, by_name: name(p.taken_by) })),
  };
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  // Stop spreadsheet apps treating a customer name like "=..." as a formula
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const pounds = (p) => (p / 100).toFixed(2);

/** Every order in the range as CSV, for a spreadsheet or the accountant. */
export function ordersCsv(db, range) {
  const { orders } = listRangeOrders(db, { ...range, limit: Infinity });
  const head = ['Day', 'Time', 'Ticket', 'Type', 'Customer', 'Status', 'Paid by', 'Items', 'Total', 'VAT', 'Net of VAT', 'Refunded', 'Taken by'];
  const vat = new Map([...vatByOrder(db, orders.map((o) => o.id))].map(([id, v]) => [id, v.vat_pence]));
  const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
  const rows = orders.reverse().map((o) => [o.business_day, timeFmt.format(new Date(o.created_at)), o.number, o.order_type, o.customer_name,
    o.status === 'cancelled' ? 'voided' : o.status, o.payment_method, o.items, pounds(o.total_pence), pounds(vat.get(o.id)), pounds(o.total_pence - vat.get(o.id)),
    pounds(o.refunded_pence || 0), o.taken_by_name]);
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// ---------- Routes ----------

export function mountManagement(app, db, { passHash = process.env.MANAGER_PASS_HASH, now = () => Date.now() } = {}) {
  const base = '/management/api';
  // Failed sign-ins per address: 8 tries per 15 minutes
  const fails = new Map();
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  app.use(base, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  app.get(`${base}/session`, (req, res) => res.json({
    set_up: !!passHash,
    signed_in: validSession(readCookie(req, COOKIE), passHash, now()),
    test_mode: process.env.TEST_MODE === '1',
  }));

  app.post(`${base}/login`, (req, res) => {
    if (!passHash) return res.status(503).json({ error: 'The manager password has not been set up on the server yet' });
    const ip = ipOf(req);
    const t = now();
    const f = fails.get(ip);
    if (f && t - f.since < 15 * 60000 && f.count >= 8) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes and try again.' });
    if (!checkPassword(req.body?.password, passHash)) {
      fails.set(ip, f && t - f.since < 15 * 60000 ? { since: f.since, count: f.count + 1 } : { since: t, count: 1 });
      return res.status(401).json({ error: 'Wrong password' });
    }
    fails.delete(ip);
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.set('Set-Cookie', `${COOKIE}=${makeSession(passHash, t)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
    res.json({ signed_in: true });
  });

  app.post(`${base}/logout`, (_req, res) => {
    res.set('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
    res.json({ signed_in: false });
  });

  // Everything below needs a manager sign-in
  app.use(base, (req, res, next) => {
    if (!validSession(readCookie(req, COOKIE), passHash, now())) return res.status(401).json({ error: 'Sign in again' });
    next();
  });

  app.get(`${base}/summary`, (req, res) => {
    const compare = req.query.cfrom ? parseRange({ from: req.query.cfrom, to: req.query.cto }) : null;
    res.json(salesSummary(db, parseRange(req.query), compare));
  });
  app.get(`${base}/orders`, (req, res) => res.json(listRangeOrders(db, { ...parseRange(req.query), q: req.query.q })));
  app.get(`${base}/orders/:id`, (req, res) => {
    const o = orderDetail(db, Number(req.params.id));
    if (!o) return res.status(404).json({ error: 'Not found' });
    res.json(o);
  });
  app.get(`${base}/orders.csv`, (req, res) => {
    const range = parseRange(req.query);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="scran-orders-${range.from}-to-${range.to}.csv"`);
    res.send('﻿' + ordersCsv(db, range));
  });
}
