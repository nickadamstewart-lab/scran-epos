// Phone ordering: endpoints the AI phone agent calls as "functions" to ask the till what it may tell callers.
// The till is the source of truth: the agent never invents opening times, waits or whether deliveries are on.
// Every call needs PHONE_API_KEY, sent as "Authorization: Bearer <key>" or "X-Api-Key: <key>".
import { createHash, timingSafeEqual } from 'node:crypto';
import { getSettings, londonDay, WEEKDAYS } from './db.js';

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
    .filter((r) => r.started && r.ready && r.ready >= r.started)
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
  const hours = openNow(s.opening_hours, now);
  const prep = recentPrepMinutes(db, day);
  const outstanding = db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE business_day = ? AND status IN ('new', 'preparing')`).get(day).n;

  const accepting = hours.is_open && s.phone_orders_enabled;
  const base = Math.max(s.phone_min_wait_minutes, (prep.avg_minutes ?? 0) + outstanding * s.phone_minutes_per_queued_order);
  const collection = roundUp5(base + s.kitchen_delay_minutes);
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
    scheduled_orders_enabled: false,
    payment_methods: ['cash', 'card'],
    payment_timing: 'Paid on collection, or to the driver on delivery.',
    temporary_restrictions: restrictions,
  };
}

function keyMatches(given, expected) {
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

export function mountPhone(app, db, { apiKey = process.env.PHONE_API_KEY, now = () => new Date() } = {}) {
  app.use('/api/phone', requirePhoneKey(apiKey));
  // get_store_status. POST too, because voice platforms usually call tools with POST.
  const status = (_req, res) => res.json(storeStatus(db, now()));
  app.get('/api/phone/store-status', status);
  app.post('/api/phone/store-status', status);
}
