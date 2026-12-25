// Order tracker: after paying, the customer display shows a QR code. It opens track.html on the customer's
// phone, which offers loyalty first, then shows the order going through the kitchen live (from the KDS).
// The link carries a token made from the order id and a secret kept in the database, so order ids can't be guessed.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';
import { getOrder, getSettings, createCustomer, getCustomer, normalisePhone, londonDay, OrderError, LOYALTY } from './db.js';
import { withDone, getStaff, getScreens } from './kds.js';
import { createSms, readyText } from './sms.js';

export function initTracker(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS tracker_prefs (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id),
    no_text INTEGER NOT NULL DEFAULT 0
  );
  -- Every order-ready text, sent or not, at most one per order
  CREATE TABLE IF NOT EXISTS sms_log (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id),
    customer_id INTEGER,
    phone TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_id TEXT,
    error TEXT,
    at TEXT NOT NULL
  )`);
}

function secret(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'track_secret'").get();
  if (row) return JSON.parse(row.value);
  const s = randomBytes(32).toString('hex');
  db.prepare("INSERT INTO settings (key, value) VALUES ('track_secret', ?) ON CONFLICT(key) DO NOTHING").run(JSON.stringify(s));
  return JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'track_secret'").get().value);
}
const sign = (db, id) => createHmac('sha256', secret(db)).update(`track:${id}`).digest('base64url').slice(0, 12);
export const trackToken = (db, id) => `${id}-${sign(db, id)}`;

/** The order a token belongs to, or null. */
export function orderForToken(db, token) {
  const m = /^(\d{1,9})-([A-Za-z0-9_-]{12})$/.exec(String(token || ''));
  if (!m) return null;
  const want = Buffer.from(sign(db, Number(m[1]))); const got = Buffer.from(m[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return getOrder(db, Number(m[1]));
}

const firstName = (name) => (String(name || '').trim().split(/\s+/)[0] || '').slice(0, 16) || null;

/** Who has the ticket, kitchen screen first: ['Brendan', 'Casey'] */
export function chefNames(db, order) {
  const staff = new Map(getStaff(db).map((p) => [p.id, p.name]));
  const order_ = getScreens(db).screens.map((s) => s.id);
  return Object.entries(order.claims || {})
    .sort((a, b) => order_.indexOf(a[0]) - order_.indexOf(b[0]))
    .map(([, id]) => firstName(staff.get(id))).filter((n, i, all) => n && all.indexOf(n) === i);
}

/**
 * Where the order is: paying | scheduled (booked for later) | placed (in the kitchen, not started) | started (someone's picked it up)
 * | cooking (items being ticked off) | ready | collected | cancelled
 */
export function trackStage(order) {
  if (order.status === 'pending_payment') return 'paying';
  if (order.status === 'scheduled') return 'scheduled'; // booked for later, not in the kitchen yet
  if (['ready', 'collected', 'cancelled'].includes(order.status)) return order.status;
  const live = (order.lines || []).filter((l) => !l.removed_at && l.station !== 'none');
  if (live.some((l) => l.done)) return 'cooking';
  if (order.status === 'preparing' || Object.keys(order.claims || {}).length) return 'started';
  return 'placed';
}

/** What the customer's phone sees: their own order, nothing about anyone else. */
export function trackView(db, raw) {
  const order = withDone(db, raw);
  const settings = getSettings(db);
  const live = order.lines.filter((l) => !l.removed_at && l.station !== 'none');
  const member = order.customer_id != null ? getCustomer(db, order.customer_id) : null;
  const pref = db.prepare('SELECT no_text FROM tracker_prefs WHERE order_id = ?').get(order.id);
  const text = db.prepare('SELECT status, at FROM sms_log WHERE order_id = ?').get(order.id);
  const textable = !!member && ['takeaway', 'collection'].includes(order.order_type);
  const readyAt = db.prepare("SELECT MAX(at) AS at FROM order_events WHERE order_id = ? AND status = 'ready'").get(order.id)?.at || null;
  return {
    number: order.number,
    name: firstName(order.customer_name),
    order_type: order.order_type,
    table: order.table_ref || null,
    stage: trackStage(order),
    chefs: settings.chef_names_on_tracker ? chefNames(db, order) : [],
    items_done: live.filter((l) => l.done).length,
    items_total: live.length,
    lines: live.map((l) => ({ qty: l.quantity, name: l.name, done: l.done })),
    placed_at: order.paid_at || order.created_at,
    scheduled_for: order.scheduled_for || null,
    ready_at: readyAt,
    today: order.business_day === londonDay(),
    // The name on this order, not the member's: a phone number typed in here mustn't reveal whose it is
    member: member ? { first_name: firstName(order.customer_name), sausages: member.sausages, earned: order.loyalty?.earned ?? 0,
      reward_ready: member.reward_ready } : null,
    would_earn: Math.max(0, Math.floor((order.total_pence - (order.refunded_pence || 0)) / LOYALTY.min_spend_pence)),
    loyalty: { per_sausage_pence: LOYALTY.min_spend_pence, sausages_for_reward: LOYALTY.sausages_for_reward, reward_pence: LOYALTY.reward_pence },
    // Can join from the phone: not a member yet, and today's order still going
    can_join: !member && order.business_day === londonDay() && !['cancelled', 'pending_payment'].includes(order.status),
    // Joining from the phone would get an order-ready text
    texts_offered: settings.ready_texts && ['takeaway', 'collection'].includes(order.order_type),
    texts: { possible: textable && settings.ready_texts, on: textable && settings.ready_texts && !pref?.no_text, sent: text?.status === 'sent' },
  };
}

/**
 * Join loyalty from the phone and put this order on it. A phone number that's already a member adds this
 * order to that member, without saying whose it is.
 */
export function joinFromTracker(db, order, input, now = new Date()) {
  if (order.customer_id != null) throw new OrderError('This order is already on a loyalty account');
  if (order.business_day !== londonDay(now) || ['cancelled', 'pending_payment'].includes(order.status)) throw new OrderError('This order can’t be added to loyalty any more');
  const phone = normalisePhone(input.phone);
  const existing = db.prepare('SELECT id FROM customers WHERE phone = ?').get(phone);
  const customer = existing ? getCustomer(db, existing.id) : createCustomer(db, { name: input.name, phone: input.phone, email: input.email, marketing_ok: !!input.marketing_ok }, now);
  db.prepare('UPDATE orders SET customer_id = ? WHERE id = ? AND customer_id IS NULL').run(customer.id, order.id);
  return { order: getOrder(db, order.id), existing: !!existing };
}

export function mountTracker(app, db, broadcast, sms = createSms()) {
  initTracker(db);
  const attempts = new Map(); // token → join attempts, to stop guessing phone numbers

  app.get('/api/track/:token', (req, res) => {
    const order = orderForToken(db, req.params.token);
    if (!order) return res.status(404).json({ error: 'We can’t find that order' });
    res.set('Cache-Control', 'no-store').json(trackView(db, order));
  });
  app.post('/api/track/:token/join', (req, res) => {
    const order = orderForToken(db, req.params.token);
    if (!order) return res.status(404).json({ error: 'We can’t find that order' });
    const n = (attempts.get(req.params.token) || 0) + 1; attempts.set(req.params.token, n);
    if (attempts.size > 5000) attempts.clear();
    if (n > 6) return res.status(429).json({ error: 'Too many tries. Ask at the counter and we’ll add you.' });
    const { order: saved, existing } = joinFromTracker(db, order, req.body || {});
    broadcast('order.updated', saved);
    res.json({ ...trackView(db, saved), joined: existing ? 'existing' : 'new' });
  });
  // { text_when_ready: false } stops the order-ready text for this order
  app.patch('/api/track/:token', (req, res) => {
    const order = orderForToken(db, req.params.token);
    if (!order) return res.status(404).json({ error: 'We can’t find that order' });
    const off = req.body?.text_when_ready === false ? 1 : 0;
    db.prepare('INSERT INTO tracker_prefs (order_id, no_text) VALUES (?, ?) ON CONFLICT(order_id) DO UPDATE SET no_text = excluded.no_text').run(order.id, off);
    res.json(trackView(db, order));
  });
  // The QR code for a tracker link (the customer display asks for it after payment)
  app.get('/api/qr.svg', async (req, res) => {
    const text = String(req.query.text || '');
    if (!/^https?:\/\/\S{1,300}$/.test(text)) return res.status(400).json({ error: 'Give a web address' });
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#151515', light: '#ffffff' } });
    res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(svg);
  });
  // Order-ready texts so far today, for checking (staff screens)
  app.get('/api/sms', (_req, res) => res.json({ provider: sms.provider,
    sent: db.prepare('SELECT order_id, status, provider, error, at FROM sms_log WHERE at >= ? ORDER BY at DESC').all(new Date(Date.now() - 86400000).toISOString()) }));

  return { notifyReady: (order) => notifyReady(db, order, sms, broadcast) };
}

/**
 * When a takeaway or collection order goes ready and it's on a loyalty member, text them once.
 * Only with the ready_texts setting on. Without an SMS provider the text is logged, not sent.
 */
export async function notifyReady(db, order, sms, broadcast = () => {}) {
  if (!order || order.status !== 'ready' || order.customer_id == null) return null;
  if (!['takeaway', 'collection'].includes(order.order_type)) return null;
  if (!getSettings(db).ready_texts) return null;
  if (db.prepare('SELECT no_text FROM tracker_prefs WHERE order_id = ?').get(order.id)?.no_text) return null;
  const member = getCustomer(db, order.customer_id);
  if (!member?.phone) return null;
  const body = readyText(firstName(order.customer_name) || firstName(member.name), order.number);
  // Claim the order's one text before sending, so two ready events can't send twice
  const claimed = db.prepare(`INSERT INTO sms_log (order_id, customer_id, phone, body, status, provider, at) VALUES (?, ?, ?, ?, 'sending', ?, ?)
    ON CONFLICT(order_id) DO NOTHING`).run(order.id, member.id, member.phone, body, sms.provider, new Date().toISOString());
  if (!claimed.changes) return null;
  let status = 'sent', id = null, error = null;
  try { ({ id = null, status = 'sent' } = await sms.send(member.phone, body)); } catch (e) { status = 'failed'; error = String(e.message || e).slice(0, 300); }
  db.prepare('UPDATE sms_log SET status = ?, provider_id = ?, error = ? WHERE order_id = ?').run(status, id, error, order.id);
  broadcast('sms.ready', { order_id: order.id, status });
  return { status, body, error };
}
