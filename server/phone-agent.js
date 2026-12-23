// The AI phone receptionist's 20 functions, in the exact shapes the voice agent was given
// (docs/phone-agent-functions.json). runPhoneFunction(db, name, args, ctx) is the one dispatcher: the
// OpenAI call bridge (server/phone-bridge.js) calls it in-process, and POST /api/phone/fn/<name> calls it over HTTP.
//
// The till stays the source of truth: every answer comes from settings, the menu, orders and bookings here.
// Every call is logged against its call id (function name and outcome only, not what the caller said).
// phone_sandbox: nothing real is created (orders and bookings come back marked sandbox: true).
import { randomBytes } from 'node:crypto';
import { getSettings, londonDay, londonTime, londonHHMM, WEEKDAYS, getMenu, priceLine, checkStock, createOrder, getOrder, OrderError } from './db.js';
import { phoneUsage } from './phone-limits.js';
import { storeStatus, openNow, londonClock, recentPrepMinutes, checkDelivery } from './phone.js';

// ---------- Storage ----------

export function initPhoneAgent(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS phone_calls (
      call_id TEXT PRIMARY KEY, caller TEXT, started_at TEXT NOT NULL, ended_at TEXT,
      outcome TEXT, summary TEXT, order_id INTEGER, booking_id INTEGER, sandbox INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS phone_transcript (
      id INTEGER PRIMARY KEY, call_id TEXT NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_phone_transcript_call ON phone_transcript(call_id, id);
    CREATE TABLE IF NOT EXISTS phone_actions (
      id INTEGER PRIMARY KEY, call_id TEXT, fn TEXT NOT NULL, ok INTEGER NOT NULL, note TEXT, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_phone_actions_call ON phone_actions(call_id);
    CREATE TABLE IF NOT EXISTS phone_baskets (
      ref TEXT PRIMARY KEY, call_id TEXT, order_type TEXT NOT NULL, postcode TEXT, lines TEXT NOT NULL,
      total_pence INTEGER NOT NULL, item_count INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS phone_order_keys (
      key TEXT PRIMARY KEY, order_id INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, date TEXT NOT NULL, time TEXT NOT NULL,
      party_size INTEGER NOT NULL, purpose TEXT, customer_name TEXT NOT NULL, customer_phone TEXT NOT NULL,
      requirements TEXT, notes TEXT, status TEXT NOT NULL DEFAULT 'confirmed', -- confirmed | cancelled | arrived | no_show
      source TEXT NOT NULL DEFAULT 'ai_telephone', call_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date);
    CREATE TABLE IF NOT EXISTS booking_verifications (
      ref TEXT PRIMARY KEY, booking_id INTEGER NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS phone_callbacks (
      id INTEGER PRIMARY KEY, customer_name TEXT NOT NULL, customer_phone TEXT NOT NULL, reason TEXT NOT NULL,
      summary TEXT, preferred_time TEXT, order_ref TEXT, booking_ref TEXT, status TEXT NOT NULL DEFAULT 'open', -- open | done
      call_id TEXT, created_at TEXT NOT NULL, done_at TEXT, done_by TEXT);
    CREATE TABLE IF NOT EXISTS phone_feedback (
      id INTEGER PRIMARY KEY, feedback_type TEXT NOT NULL, customer_name TEXT, customer_phone TEXT, order_ref TEXT,
      summary TEXT NOT NULL, requested_resolution TEXT, priority TEXT NOT NULL, callback_requested INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', call_id TEXT, created_at TEXT NOT NULL, done_at TEXT);
    CREATE TABLE IF NOT EXISTS phone_transfers (
      id INTEGER PRIMARY KEY, call_id TEXT, reason TEXT NOT NULL, summary TEXT, status TEXT NOT NULL, at TEXT NOT NULL);
  `);
  // Numbers that hear busy instead of the AI (staff tap "Block number" on a call)
  db.exec('CREATE TABLE IF NOT EXISTS phone_blocked (number TEXT PRIMARY KEY, at TEXT NOT NULL, call_id TEXT)');
  // What each call used and cost (from OpenAI's usage when the call ends)
  for (const col of ['usage TEXT', 'cost_pence REAL']) {
    try { db.exec(`ALTER TABLE phone_calls ADD COLUMN ${col}`); } catch { /* already there */ }
  }
}

// ---------- Small helpers ----------

const pounds = (p) => `£${(p / 100).toFixed(2)}`;
export const phoneDigits = (p) => String(p ?? '').replace(/\D/g, '').replace(/^44/, '0').replace(/^(?!0)(\d{10})$/, '0$1');
const samePhone = (a, b) => phoneDigits(a).length >= 10 && phoneDigits(a) === phoneDigits(b);
const firstName = (n) => String(n ?? '').trim().toLowerCase().split(/\s+/)[0] || '';
const sameName = (a, b) => !!firstName(a) && firstName(a) === firstName(b);
const token = (prefix, n = 8) => prefix + randomBytes(n).toString('base64url').replace(/[-_]/g, '').slice(0, n);
const clip = (v, n = 300) => (v == null ? null : String(v).trim().slice(0, n) || null);
const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d ?? '')) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`));
const weekday = (date) => WEEKDAYS[(new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7];
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);

class PhoneError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}

/** Opening hours on a date: special hours win, then the weekly hours. null = hours not set on the till. */
export function hoursOn(settings, date) {
  if (date in settings.special_hours) return settings.special_hours[date] || 'closed';
  const h = settings.opening_hours || {};
  if (!WEEKDAYS.some((d) => d in h)) return null;
  return h[weekday(date)] || 'closed';
}

// Which ai_capabilities switch each function needs. Ordering uses phone_orders_enabled instead.
const NEEDS = {
  check_table_availability: 'bookings', book_table: 'bookings', get_table_booking: 'bookings', amend_table_booking: 'bookings', cancel_table_booking: 'bookings',
  transfer_to_staff: 'transfers', request_callback: 'callbacks', submit_customer_feedback: 'feedback',
  get_cafe_information: 'cafe_info', get_scran_slam_information: 'slam_info', send_payment_link: 'payment_links',
};

// ---------- Ordering: menu and basket ----------

function getMenuFn(db) {
  const groups = new Map();
  const categories = getMenu(db).categories.map((c) => ({
    category: c.name,
    // Kept short so the backend model reads it quickly: empty or default fields are left out.
    // Sizes are choices in a modifier group (e.g. Large Breadcake), so variation_id is always null.
    products: c.items.map((i) => ({
      product_id: String(i.id),
      name: i.name,
      price_pence: i.price_pence,
      ...(i.description ? { description: i.description } : {}),
      ...(i.sold_out ? { available: false } : {}),
      ...(i.stock_count != null ? { remaining_stock: i.stock_count } : {}),
      // Choice groups are shared by many products, so each is listed once in choice_groups and named here by id
      ...(i.modifier_groups.length ? { choice_group_ids: i.modifier_groups.map((g) => { groups.set(String(g.id), g); return String(g.id); }) } : {}),
    })),
  }));
  return {
    categories,
    choice_groups: Object.fromEntries([...groups].map(([id, g]) => [id, {
      name: g.name, ...(g.min_select > 0 ? { required: true } : {}), max_select: g.max_select,
      modifiers: g.modifiers.map((m) => ({ modifier_id: String(m.id), name: m.name, ...(m.price_pence ? { price_pence: m.price_pence } : {}) })),
    }])),
    collection_available: true,
    delivery_available: getSettings(db).deliveries_enabled,
    notes: 'Prices in pence include VAT. Choices with no price_pence are free. Each product lists its choice_group_ids, in the order to ask them; the groups and their modifiers are in choice_groups. Sizes such as Large Breadcake are choices in a group. Products marked available false are sold out. variation_id is always null.',
  };
}

/** The live menu for the backend's instructions as a call starts, so it can take the first item without a get_menu round trip */
export function menuForPrompt(db) {
  const m = getMenuFn(db);
  for (const c of m.categories) for (const p of c.products) delete p.description;
  delete m.notes;
  return JSON.stringify(m);
}

// The agent's basket items → till order lines (modifier quantity 2 = that choice twice)
function toLines(items) {
  if (!Array.isArray(items) || !items.length) throw new PhoneError('empty_basket', 'The basket has no items.');
  return items.map((it) => {
    const mods = [];
    for (const m of it.modifiers || []) for (let n = 0; n < Math.max(1, Number(m.quantity) || 1); n++) mods.push(Number(m.modifier_id));
    if (it.variation_id != null && it.variation_id !== '') mods.push(Number(it.variation_id));
    return { item_id: Number(it.product_id), quantity: Number(it.quantity ?? 1), modifier_ids: mods, notes: clip(it.special_instructions, 200) || undefined };
  });
}

/**
 * How staff would ask a choice at the counter. Bread asks "regular or large breadcake?" first (other breads if they ask);
 * other groups are already worded as questions on the menu ("Would you like Lurpack butter?").
 */
export function counterQuestion(g) {
  const names = g.modifiers.map((m) => m.name.toLowerCase());
  if (names.some((n) => n.startsWith('regular breadcake')) && names.some((n) => n.startsWith('large breadcake'))) return 'Is that on a regular or large breadcake?';
  const q = String(g.name || '').trim();
  if (/\?$/.test(q)) return q;
  // A label like "Coffee Syrup" or "Milk Choice" isn't something to say out loud: make it a question with the choices
  const opts = g.modifiers.map((m) => m.name.trim()).filter(Boolean);
  const list = opts.length > 1 ? `${opts.slice(0, -1).join(', ')} or ${opts[opts.length - 1]}` : opts[0] || '';
  const what = q.toLowerCase().replace(/\s+(choice|options?|add-?ons?)$/, '') || 'anything';
  if (opts.length === 1) return `Would you like ${opts[0].toLowerCase()}?`.replace(/^Would you like (extra|add)\b/, (_m, w) => `Would you like ${w === 'extra' ? 'an extra' : 'to add'}`);
  if (opts.length > 6) return g.min_select > 0 ? `Which ${what} would you like?` : `Would you like any ${what}?`;
  return g.min_select > 0 ? `Which ${what} would you like? ${list}.` : `Would you like any ${what}? We've got ${list}.`;
}

/** Prices a basket against the live menu. Returns the response shape plus the till lines. */
function priceBasket(db, { order_type, postcode, items }) {
  const s = getSettings(db);
  const type = order_type === 'delivery' ? 'delivery' : 'collection';
  const lines = toLines(items);
  const menu = new Map(getMenu(db).categories.flatMap((c) => c.items).map((i) => [i.id, i]));
  const errors = []; const warnings = []; const out = []; const priced = []; const toAsk = [];
  lines.forEach((l, n) => {
    const item = menu.get(l.item_id);
    if (!item) { errors.push({ code: 'unknown_product', line: n + 1, message: `Product ${items[n].product_id} is not on the menu.` }); return; }
    const missing = item.modifier_groups.filter((g) => l.modifier_ids.filter((id) => g.modifiers.some((m) => m.id === id)).length < g.min_select);
    for (const g of missing) {
      errors.push({ code: 'choice_required', line: n + 1, product: item.name, message: `Ask the customer: ${counterQuestion(g)}`, question: counterQuestion(g), group_id: String(g.id),
        options: g.modifiers.map((m) => ({ modifier_id: String(m.id), name: m.name, price_pence: m.price_pence })) });
    }
    // Optional choices with nothing picked (butter, sauce, extras): the agent must ask these, like staff at the counter.
    // Listed even while a required choice is missing, so the agent gets the whole item's questions in one call.
    for (const g of item.modifier_groups) {
      if (g.min_select > 0 || l.modifier_ids.some((id) => g.modifiers.some((m) => m.id === id))) continue;
      toAsk.push({ line: n + 1, product: item.name, group_id: String(g.id), question: counterQuestion(g),
        options: g.modifiers.map((m) => ({ modifier_id: String(m.id), name: m.name, price_pence: m.price_pence })) });
    }
    if (missing.length) return;
    try {
      const p = priceLine(db, l);
      priced.push(p);
      out.push({ product_id: String(item.id), name: item.name, variation: null, quantity: p.qty, unit_price_pence: p.unit,
        modifiers: p.mods.map((m) => ({ name: m.name, price_pence: m.price_pence })), special_instructions: p.notes, line_total_pence: p.total });
      if (item.stock_count != null && item.stock_count <= 3) warnings.push({ code: 'low_stock', message: `Only ${item.stock_count} ${item.name} left.` });
    } catch (err) {
      if (!(err instanceof OrderError)) throw err;
      errors.push({ code: /sold out/.test(err.message) ? 'sold_out' : 'invalid_item', line: n + 1, product: item.name, message: err.message });
    }
  });
  // Silly quantities (more than phone_max_item_quantity of one thing): the agent gives Scran's cheeky reply
  const max = s.phone_max_item_quantity;
  if (max) {
    const qty = new Map();
    lines.forEach((l) => { const item = menu.get(l.item_id); if (item) qty.set(item.name, (qty.get(item.name) || 0) + (l.quantity || 0)); });
    for (const [name, n] of qty) if (n > max) {
      errors.push({ code: 'too_many', product: name, quantity: n, max,
        message: `${n} ${name} is more than the ${max} we take by phone. Say exactly: "Nah then, are you taking the mick? Have you got a serious order or are you just messing with me?" If they say it's serious, say it's a big order and offer a callback (request_callback) or to put them through to staff.` });
    }
  }
  if (!errors.length) {
    const needs = new Map();
    for (const p of priced) needs.set(p.item.id, (needs.get(p.item.id) || 0) + p.qty);
    try { checkStock(db, needs); } catch (err) { if (!(err instanceof OrderError)) throw err; errors.push({ code: 'not_enough_stock', message: err.message }); }
  }
  const subtotal = priced.reduce((t, p) => t + p.total, 0);
  let charge = 0; let minimumMet = true;
  if (type === 'delivery') {
    charge = s.delivery_charge_pence;
    if (!s.deliveries_enabled) errors.push({ code: 'delivery_unavailable', message: 'Deliveries are switched off. Offer collection.' });
    if (subtotal < s.delivery_min_spend_pence) { minimumMet = false; errors.push({ code: 'minimum_order_not_met', message: `Delivery needs at least ${pounds(s.delivery_min_spend_pence)}; the basket is ${pounds(subtotal)}.` }); }
    if (!postcode) errors.push({ code: 'postcode_required', message: 'Ask for the delivery postcode.' });
    else { const area = checkDelivery(db, { postcode }); if (!area.deliverable) errors.push({ code: 'outside_delivery_area', message: area.message }); }
  }
  return { type, lines, out, errors, warnings, toAsk, subtotal, charge, minimumMet, itemCount: priced.reduce((t, p) => t + p.qty, 0) };
}

function waitFor(db, type, itemCount, now) {
  const st = storeStatus(db, now);
  const base = type === 'delivery' ? st.estimated_delivery_minutes : st.estimated_collection_minutes;
  if (base == null) return { available: false, reason: st.temporary_restrictions.join(' ') || 'Not taking this kind of order right now.', st };
  const min = getSettings(db).phone_sandbox ? base : Math.ceil((base + Math.max(0, itemCount - 4)) / 5) * 5;
  const max = min + (type === 'delivery' ? 10 : 5);
  return { available: true, min, max, ready_at: new Date(now.getTime() + max * 60000).toISOString(), st };
}

// Silly orders seen on each call (three strikes), kept for the call only
const sillyStrikes = new Map();
const SILLY_SAY = [
  'Nah then, are you taking the mick? Have you got a serious order or are you just messing with me?',
  "Look, I haven't got time to mess about. Either place a serious order or get on thee bike.",
  'Get thee sen off.',
];

function calculateOrder(db, a, ctx) {
  const b = priceBasket(db, a);
  const silly = b.errors.find((e) => e.code === 'too_many');
  if (silly) {
    const key = ctx.callId || 'nocall';
    const n = (sillyStrikes.get(key) || 0) + 1;
    sillyStrikes.set(key, n); if (sillyStrikes.size > 500) sillyStrikes.delete(sillyStrikes.keys().next().value);
    silly.strike = n;
    silly.message = n === 1 ? `${silly.message.split(' Say exactly')[0]} Say exactly: "${SILLY_SAY[0]}" If they say it's serious, say it's a big order and offer a callback (request_callback) or to put them through to staff.`
      : n === 2 ? `Second silly order on this call. Say exactly: "${SILLY_SAY[1]}"`
      : `Third silly order on this call. Say exactly: "${SILLY_SAY[2]}" then call end_call straight away, with no goodbye.`;
  }
  const valid = b.errors.length === 0;
  let ref = null;
  if (valid) {
    ref = token('basket_', 10);
    db.prepare(`INSERT INTO phone_baskets (ref, call_id, order_type, postcode, lines, total_pence, item_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ref, ctx.callId, b.type, a.postcode || null, JSON.stringify(b.lines), b.subtotal + b.charge, b.itemCount, ctx.now.toISOString());
  }
  // Every question still to ask, in the counter's order (each item's groups in menu order), so the agent can ask
  // them one after another without coming back to the till between answers
  const byName = new Map(getMenu(db).categories.flatMap((c) => c.items).map((i) => [i.name, i]));
  const menuPos = (q) => byName.get(q.product)?.modifier_groups.findIndex((g) => String(g.id) === q.group_id) ?? 0;
  const questions = [...b.errors.filter((e) => e.code === 'choice_required'), ...b.toAsk]
    .map((q) => ({ line: q.line, product: q.product, question: q.question, required: q.code === 'choice_required', group_id: q.group_id, options: q.options }))
    .sort((x, y) => x.line - y.line || menuPos(x) - menuPos(y));
  return {
    ask_now: questions[0]?.question ?? null,
    questions,
    questions_note: questions.length ? 'Ask these one at a time, in this order, straight from this list: do not call calculate_order between answers. Skip any the caller has already answered. When they are all answered, call calculate_order once with every choice.' : null,
    ask_now_note: questions.length ? `${questions[0].product}: ask exactly this now, then the rest of questions in order. Don't say the item is done or read anything back until they're all answered.` : null,
    valid, order_type: b.type, items: b.out,
    subtotal_pence: b.subtotal, discount_pence: 0, delivery_charge_pence: b.type === 'delivery' ? b.charge : 0,
    total_pence: b.subtotal + b.charge, total_spoken: pounds(b.subtotal + b.charge),
    minimum_order_met: b.minimumMet, // no wait time here: it's only given once the order is placed
    basket_reference: ref, errors: b.errors, warnings: b.warnings,
    still_to_ask: b.toAsk,
    still_to_ask_note: b.toAsk.length ? "Ask each of these, one at a time, unless the caller has already answered it (an answer of no counts). Add what they choose with calculate_order again." : null,
  };
}

function basketFrom(db, ref) {
  const row = ref ? db.prepare('SELECT * FROM phone_baskets WHERE ref = ?').get(String(ref)) : null;
  return row ? { ...row, lines: JSON.parse(row.lines) } : null;
}

function estimatedWait(db, a, ctx) {
  const type = a.order_type === 'delivery' ? 'delivery' : 'collection';
  const basket = basketFrom(db, a.basket_reference);
  const w = waitFor(db, type, basket?.item_count ?? 0, ctx.now);
  const st = w.st;
  const kitchen = st.outstanding_orders >= 10 ? 'very_busy' : st.outstanding_orders >= 5 ? 'busy' : 'normal';
  return {
    available: w.available, order_type: type, accepting_orders: st.telephone_orders_enabled,
    average_completion_minutes: st.average_completion_minutes, outstanding_orders: st.outstanding_orders, kitchen_status: kitchen,
    manual_delay_minutes: st.kitchen_delay_minutes,
    estimated_preparation_minutes: w.available ? (type === 'delivery' ? w.min - getSettings(db).delivery_extra_minutes : w.min) : null,
    estimated_delivery_travel_minutes: type === 'delivery' && w.available ? getSettings(db).delivery_extra_minutes : null,
    estimated_wait_min_minutes: w.available ? w.min : null, estimated_wait_max_minutes: w.available ? w.max : null,
    estimated_ready_at: w.available ? w.ready_at : null, reason: w.available ? null : w.reason,
  };
}

// ---------- Orders for a later time ----------
// Slots every 15 minutes while we're open (the whole day while ignore_opening_hours is on for testing), from
// SLOT_MIN_AHEAD minutes or the current wait (whichever is longer), and not before the kitchen has been open for
// scheduled_lead_minutes (it starts on them that long before), up to the last slot before closing.
const SLOT_STEP = 15;
const SLOT_MIN_AHEAD = 30;
const sayDay = (date, ctx) => (date === londonDay(ctx.now) ? 'today' : date === addDays(londonDay(ctx.now), 1) ? 'tomorrow'
  : new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }));
const sayTime = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`; };

/** The times an order can be booked for on a date: { times: ['12:00', ...], reason } */
function slotTimes(db, type, date, ctx) {
  const s = getSettings(db);
  const today = londonDay(ctx.now);
  if (!isDate(date)) return { times: [], reason: 'Give the date as YYYY-MM-DD.' };
  if (date < today) return { times: [], reason: 'That date has gone.' };
  if (daysBetween(today, date) > s.scheduled_days_ahead) return { times: [], reason: `We only take orders up to ${s.scheduled_days_ahead} days ahead.` };
  if (type === 'delivery' && !s.deliveries_enabled) return { times: [], reason: 'Deliveries are switched off. Offer collection.' };
  const span = s.ignore_opening_hours ? null : hoursOn(s, date);
  if (span === 'closed') return { times: [], reason: `We're closed ${sayDay(date, ctx)}.` };
  const [from, to] = span ? span.split('-').map(toMin) : [0, 24 * 60];
  // Not before the kitchen could have it ready anyway
  const wait = waitFor(db, type, 0, ctx.now);
  const ahead = Math.max(SLOT_MIN_AHEAD, wait.available ? wait.max : SLOT_MIN_AHEAD);
  const earliest = date === today ? toMin(londonHHMM(new Date(ctx.now.getTime() + ahead * 60000))) + (londonDay(new Date(ctx.now.getTime() + ahead * 60000)) === today ? 0 : 24 * 60) : 0;
  const times = [];
  for (let m = Math.ceil(Math.max(from + s.scheduled_lead_minutes, earliest) / SLOT_STEP) * SLOT_STEP; m <= to - SLOT_STEP && m < 24 * 60; m += SLOT_STEP) times.push(toHHMM(m));
  return { times, reason: times.length ? null : date === today ? 'There are no times left today. Offer as soon as possible or another day.' : `There are no times ${sayDay(date, ctx)}.`, earliest_minutes: date === today ? ahead : null };
}

const orderSlotId = (type, date, hhmm) => `slot_${type}_${date}_${hhmm.replace(':', '')}`;
function parseOrderSlot(id) {
  const m = /^slot_(collection|delivery)_(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})$/.exec(String(id ?? ''));
  return m ? { type: m[1], date: m[2], time: `${m[3]}:${m[4]}` } : null;
}
const slotOut = (type, date, t, ctx) => ({ slot_id: orderSlotId(type, date, t), date, time: t, spoken: `${sayDay(date, ctx)} at ${sayTime(t)}` });

function timeSlots(db, a, ctx) {
  const type = a.order_type === 'delivery' ? 'delivery' : 'collection';
  const date = String(a.requested_date ?? '').trim() || londonDay(ctx.now);
  const want = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(a.requested_time ?? '')) ? a.requested_time : null;
  const { times, reason } = slotTimes(db, type, date, ctx);
  // Their exact time if it's open (any minute, not just the quarter hours), else the nearest times either side
  const exact = want && times.length && want >= times[0] && want <= times.at(-1) ? want : null;
  const near = want ? [...times].sort((x, y) => Math.abs(toMin(x) - toMin(want)) - Math.abs(toMin(y) - toMin(want))).slice(0, 4).sort() : times.slice(0, 12);
  return {
    scheduled_orders_enabled: true, service_available: times.length > 0, order_type: type,
    requested_date: date, requested_time: want, requested_time_available: !!exact,
    requested_slot: exact ? slotOut(type, date, exact, ctx) : null,
    timezone: 'Europe/London',
    available_slots: (exact ? [] : near).map((t) => slotOut(type, date, t, ctx)),
    first_time: times[0] ?? null, last_time: times.at(-1) ?? null,
    reason: exact ? null : want && times.length ? `${sayTime(want)} isn't available ${sayDay(date, ctx)}. Offer the nearest times in available_slots.` : reason,
    note: 'Put the slot_id of the time the caller agrees in create_order as scheduled_slot_id.',
  };
}

/** Check a slot from get_available_time_slots is still open. Returns the ISO time it's for. */
function checkSlot(db, id, type, ctx) {
  const slot = parseOrderSlot(id);
  if (!slot) throw new PhoneError('slot_invalid', 'That time slot is not valid. Call get_available_time_slots again.');
  if (slot.type !== type) throw new PhoneError('slot_mismatch', `That slot was for ${slot.type}. Call get_available_time_slots again for ${type}.`);
  const { times } = slotTimes(db, type, slot.date, ctx);
  if (!times.length || slot.time < times[0] || slot.time > times.at(-1)) throw new PhoneError('slot_unavailable', 'That time is no longer available. Call get_available_time_slots again and offer another time.');
  return { at: londonTime(slot.date, slot.time).toISOString(), spoken: slotOut(type, slot.date, slot.time, ctx).spoken, time: slot.time };
}

function createOrderFn(db, a, ctx) {
  const s = getSettings(db);
  if (a.customer_confirmed !== true) throw new PhoneError('not_confirmed', 'Read the order back and get a clear yes before placing it.');
  const basket = basketFrom(db, a.basket_reference);
  if (!basket) throw new PhoneError('basket_not_found', 'That basket reference is not valid. Call calculate_order again.');
  const key = `${ctx.callId || 'nocall'}:${basket.ref}`;
  const seen = db.prepare('SELECT order_id FROM phone_order_keys WHERE key = ?').get(key);
  if (seen) return { ...orderResult(db, getOrder(db, seen.order_id), ctx), duplicate_order: true };

  const type = a.order_type === 'delivery' ? 'delivery' : 'collection';
  if (type !== basket.order_type) throw new PhoneError('basket_mismatch', `The basket was priced for ${basket.order_type}. Call calculate_order again.`);
  const st = storeStatus(db, ctx.now);
  // A later time can be booked while we're closed now; it was checked against that day's hours instead
  const slot = a.scheduled_slot_id ? checkSlot(db, a.scheduled_slot_id, type, ctx) : null;
  if (!slot && !st.telephone_orders_enabled) throw new PhoneError('ordering_unavailable', `We're not taking phone orders right now. ${st.temporary_restrictions.join(' ')}`.trim());
  if (type === 'delivery' && !st.delivery_enabled && !slot) throw new PhoneError('delivery_unavailable', 'Deliveries are switched off. Offer collection.');
  const name = clip(a.customer_name, 60);
  if (!name) throw new PhoneError('name_required', "Ask for the customer's name for the order.");
  const phone = clip(a.customer_phone, 30) || clip(ctx.callerPhone, 30);
  if (type === 'delivery' && phoneDigits(phone).length < 10) throw new PhoneError('phone_required', 'Ask for a phone number for the driver.');

  // Price again now: menu, stock and settings may have changed since the basket was made
  const items = basket.lines.map((l) => ({ product_id: l.item_id, variation_id: null, quantity: l.quantity, special_instructions: l.notes ?? null,
    modifiers: l.modifier_ids.map((id) => ({ modifier_id: id, quantity: 1 })) }));
  const addr = a.delivery_address;
  const b = priceBasket(db, { order_type: type, postcode: type === 'delivery' ? addr?.postcode || basket.postcode : null, items });
  if (b.errors.length) throw new PhoneError('basket_invalid', 'The order can no longer be placed as it is.', { errors: b.errors });
  const total = b.subtotal + b.charge;
  if (Number(a.confirmed_total_pence) !== total) {
    throw new PhoneError('price_changed', `The total is now ${pounds(total)}, not ${pounds(Number(a.confirmed_total_pence) || 0)}. Tell the customer and get them to confirm again.`, { total_pence: total });
  }
  let address = null;
  if (type === 'delivery') {
    if (!addr?.address_line_1 || !addr?.postcode) throw new PhoneError('address_required', 'Ask for the delivery address and postcode.');
    address = [addr.address_line_1, addr.address_line_2, addr.town, addr.postcode].map((x) => clip(x, 80)).filter(Boolean).join(', ');
    if (addr.delivery_instructions) address += ` (${clip(addr.delivery_instructions, 120)})`;
  }
  const wait = slot ? null : waitFor(db, type, b.itemCount, ctx.now);
  const method = clip(a.payment_method, 40) || 'on collection';
  const told = slot ? `, for ${slot.spoken}` : wait.available ? `, told ${wait.min}-${wait.max} min` : '';
  const notes = [`PHONE ORDER, not paid yet (${method.replace(/_/g, ' ')})${told}`,
    b.charge ? `Plus delivery charge ${pounds(b.charge)}, total to take ${pounds(total)}` : '', clip(a.order_notes, 300)].filter(Boolean).join('. ');

  if (s.phone_sandbox) {
    return { success: true, sandbox: true, order_id: null, order_number: null, order_source: 'ai_telephone', order_type: type, customer_name: name,
      order_status: 'simulated', total_pence: total, payment_method: method, payment_status: 'unpaid',
      scheduled_for: slot?.at ?? null, scheduled_for_spoken: slot?.spoken ?? null,
      estimated_wait_min_minutes: wait?.min ?? null, estimated_wait_max_minutes: wait?.max ?? null, estimated_ready_at: slot?.at ?? wait?.ready_at ?? null,
      kitchen_order_created: false, duplicate_order: false, errors: [], warnings: [{ code: 'sandbox', message: 'Test mode: no real order was placed. Tell the caller this was a test.' }] };
  }
  const order = createOrder(db, { order_type: type, customer_name: name, customer_phone: phone, delivery_address: address,
    payment_method: 'unpaid', taken_by: 'phone', notes, lines: b.lines, scheduled_for: slot?.at ?? null }, ctx.now);
  db.prepare("UPDATE orders SET source = 'ai_telephone' WHERE id = ?").run(order.id);
  db.prepare('INSERT INTO phone_order_keys (key, order_id, created_at) VALUES (?, ?, ?)').run(key, order.id, ctx.now.toISOString());
  if (ctx.callId) db.prepare('UPDATE phone_calls SET order_id = ? WHERE call_id = ?').run(order.id, ctx.callId);
  ctx.broadcast('order.created', getOrder(db, order.id));
  // Big phone orders are still taken, but staff ring the caller back (on the number they rang from) to check it's genuine.
  // The caller isn't told and isn't asked for a number.
  if (s.phone_order_check_pence && total > s.phone_order_check_pence) {
    const cbPhone = clip(ctx.callerPhone, 30) || phone;
    const { lastInsertRowid } = db.prepare(`INSERT INTO phone_callbacks (customer_name, customer_phone, reason, summary, order_ref, call_id, created_at)
      VALUES (?, ?, 'confirm_order', ?, ?, ?, ?)`).run(name, cbPhone || '', `Check order #${order.number} (${pounds(total)}) is genuine before cooking it`,
      `ord_${order.id}`, ctx.callId, ctx.now.toISOString());
    ctx.broadcast('phone.callback', { id: Number(lastInsertRowid), customer_name: name, reason: 'confirm_order' });
  }
  return { ...orderResult(db, getOrder(db, order.id), ctx, wait, method), duplicate_order: false };
}

function orderResult(db, o, ctx, wait = null, method = null) {
  // A scheduled order is ready for its time: no wait to quote
  const w = o.scheduled_for ? { available: false } : wait || waitFor(db, o.order_type, o.lines.reduce((t, l) => t + l.quantity, 0), ctx.now);
  const at = o.scheduled_for ? new Date(o.scheduled_for) : null;
  return {
    success: true, sandbox: false, order_id: `ord_${o.id}`, order_number: String(o.number), order_source: 'ai_telephone', order_type: o.order_type,
    customer_name: o.customer_name, order_status: 'accepted', total_pence: o.total_pence, payment_method: method || 'on_collection',
    payment_status: o.remaining_pence > 0 ? 'unpaid' : 'paid',
    scheduled_for: o.scheduled_for || null, scheduled_for_spoken: at ? `${sayDay(londonDay(at), ctx)} at ${sayTime(londonHHMM(at))}` : null,
    estimated_wait_min_minutes: w.available ? w.min : null, estimated_wait_max_minutes: w.available ? w.max : null,
    estimated_ready_at: at ? o.scheduled_for : w.available ? w.ready_at : null, kitchen_order_created: true, errors: [], warnings: [],
  };
}

const orderIdNum = (v) => Number(String(v ?? '').replace(/^ord_/, '')) || null;

function orderStatus(db, a, ctx) {
  const day = londonDay(ctx.now);
  const phone = a.customer_phone || ctx.callerPhone;
  let rows;
  // Today's orders, and any booked for a later day
  if (a.order_number) rows = db.prepare('SELECT id, customer_name, customer_phone FROM orders WHERE business_day >= ? AND number = ?').all(day, Number(String(a.order_number).replace(/\D/g, '')));
  else rows = db.prepare("SELECT id, customer_name, customer_phone FROM orders WHERE business_day >= ? AND customer_phone IS NOT NULL AND status != 'cancelled' ORDER BY id DESC").all(day)
    .filter((r) => samePhone(r.customer_phone, phone));
  // Need the name to match and, if the order has a phone number, the phone too. Same answer for "not found" and "doesn't match".
  rows = rows.filter((r) => sameName(r.customer_name, a.customer_name) && (!r.customer_phone || samePhone(r.customer_phone, phone)));
  if (!rows.length) return { found: false, verified: false, reason: "No order today matches those details. Offer to put them through to staff." };
  if (rows.length > 1) return { found: true, verified: false, reason: 'More than one order matches. Ask for the order number.' };
  const o = getOrder(db, rows[0].id);
  const started = Date.parse(o.released_at || o.created_at); // a scheduled order's clock starts when it reached the kitchen
  const elapsed = Math.max(0, Math.round((ctx.now.getTime() - started) / 60000));
  const active = o.status === 'new' || o.status === 'preparing' || o.status === 'pending_payment';
  const w = active ? waitFor(db, o.order_type, 0, ctx.now) : null;
  const avg = recentPrepMinutes(db, day).avg_minutes ?? getSettings(db).phone_min_wait_minutes;
  const remMin = active ? Math.max(0, Math.round(avg - elapsed)) : 0;
  return {
    found: true, verified: true, order_number: String(o.number), order_type: o.order_type,
    order_status: o.status, payment_status: o.status === 'cancelled' ? 'cancelled' : o.remaining_pence > 0 ? 'unpaid' : 'paid',
    total_pence: o.total_pence, elapsed_minutes: elapsed,
    estimated_remaining_min_minutes: active ? remMin : null, estimated_remaining_max_minutes: active ? remMin + 5 : null,
    estimated_ready_at: active ? new Date(ctx.now.getTime() + (remMin + 5) * 60000).toISOString() : null,
    delayed: active && w?.st.kitchen_delay_minutes > 0, delay_reason: active && w?.st.kitchen_delay_minutes > 0 ? 'The kitchen is busy.' : null,
    ready_for_collection: o.status === 'ready' && o.order_type !== 'delivery',
    out_for_delivery: o.status === 'ready' && o.order_type === 'delivery', // the till has no separate "out for delivery" step yet
    completed: o.status === 'collected', cancelled: o.status === 'cancelled',
    scheduled_for: o.scheduled_for || null,
    scheduled_for_spoken: o.scheduled_for ? `${sayDay(londonDay(new Date(o.scheduled_for)), ctx)} at ${sayTime(londonHHMM(new Date(o.scheduled_for)))}` : null,
    reason: o.status === 'scheduled' ? 'Booked for a later time: the kitchen starts it 30 minutes before. Tell them the time it is booked for.' : null,
  };
}

function paymentLink(db, a) {
  return { success: false, order_id: a.order_id ?? null, payment_status: 'not_available', sms_sent: false,
    reason: 'Card payment by text is not set up yet. The customer can pay when they collect, or pay the driver.', errors: [], warnings: [] };
}

// ---------- Staff, callbacks, feedback, end of call ----------

function transferToStaff(db, a, ctx) {
  const s = getSettings(db);
  const open = s.ignore_opening_hours || openNow(s.opening_hours, ctx.now).is_open;
  const available = !!s.staff_phone_number && open;
  const status = !available ? 'unavailable' : ctx.transfer ? 'initiated' : 'pending_telephony';
  const { lastInsertRowid } = db.prepare('INSERT INTO phone_transfers (call_id, reason, summary, status, at) VALUES (?, ?, ?, ?, ?)')
    .run(ctx.callId, String(a.reason || 'other'), clip(a.summary, 500), status, ctx.now.toISOString());
  if (available) {
    ctx.broadcast('phone.transfer', { reason: a.reason, summary: clip(a.summary, 200), customer_name: clip(a.customer_name, 60) });
    ctx.transfer?.(s.staff_phone_number);
  }
  return {
    success: available, staff_available: available, transfer_status: status, transfer_reference: `transfer_${lastInsertRowid}`,
    department: 'front_of_house', estimated_hold_seconds: available ? 15 : null,
    callback_available: getSettings(db).ai_capabilities.callbacks,
    reason: available ? null : !s.staff_phone_number ? 'No staff number is set on the till.' : 'We are closed, so nobody is free to take the call.',
  };
}

function requestCallback(db, a, ctx) {
  if (a.customer_consent !== true) throw new PhoneError('consent_required', 'Ask the customer if they are happy for us to ring them back.');
  const name = clip(a.customer_name, 60); const phone = clip(a.customer_phone, 30) || clip(ctx.callerPhone, 30);
  if (!name) throw new PhoneError('name_required', "Ask for the customer's name.");
  if (phoneDigits(phone).length < 10) throw new PhoneError('phone_required', 'Ask for a phone number to ring back on.');
  const dup = db.prepare("SELECT id FROM phone_callbacks WHERE status = 'open' AND reason = ? AND customer_phone = ? AND (call_id IS ? OR created_at > ?)")
    .get(a.reason, phone, ctx.callId, new Date(ctx.now.getTime() - 3600000).toISOString());
  if (dup) return { success: true, callback_id: `cb_${dup.id}`, duplicate: true, message: 'A callback is already booked for this.' };
  const { lastInsertRowid } = db.prepare(`INSERT INTO phone_callbacks (customer_name, customer_phone, reason, summary, preferred_time, order_ref, booking_ref, call_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(name, phone, String(a.reason || 'other'), clip(a.summary, 500), clip(a.preferred_callback_time, 60),
    clip(a.order_id, 40), clip(a.booking_id, 40), ctx.callId, ctx.now.toISOString());
  ctx.broadcast('phone.callback', { id: Number(lastInsertRowid), customer_name: name, reason: a.reason });
  return { success: true, callback_id: `cb_${lastInsertRowid}`, duplicate: false,
    message: 'Callback request passed to the team. Do not promise a time: say someone will ring back as soon as they can.' };
}

const URGENT = new Set(['food_safety', 'allergy_incident']);
function submitFeedback(db, a, ctx) {
  const type = String(a.feedback_type || 'other');
  const priority = URGENT.has(type) ? 'urgent' : ['low', 'normal', 'high', 'urgent'].includes(a.priority) ? a.priority : 'normal';
  const summary = clip(a.feedback_summary, 1000);
  if (!summary) throw new PhoneError('summary_required', 'Summarise what the customer said.');
  const { lastInsertRowid } = db.prepare(`INSERT INTO phone_feedback (feedback_type, customer_name, customer_phone, order_ref, summary, requested_resolution, priority, callback_requested, call_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(type, clip(a.customer_name, 60), clip(a.customer_phone, 30), clip(a.order_id, 40), summary,
    clip(a.requested_resolution, 300), priority, a.callback_requested ? 1 : 0, ctx.callId, ctx.now.toISOString());
  const escalated = priority === 'urgent';
  if (escalated) ctx.broadcast('phone.alert', { id: Number(lastInsertRowid), feedback_type: type, summary: clip(summary, 200) });
  return {
    success: true, feedback_id: `fb_${lastInsertRowid}`, priority, escalated,
    advice: type === 'allergy_incident' ? 'If anyone is having a serious allergic reaction now, tell them to call 999 straight away.'
      : escalated ? 'This has been flagged to staff as urgent. Offer to put them through or take a callback.' : 'Thank them; the team will see it.',
  };
}

function endCall(db, a, ctx) {
  if (ctx.callId) {
    db.prepare('UPDATE phone_calls SET ended_at = ?, outcome = ?, summary = ? WHERE call_id = ?')
      .run(ctx.now.toISOString(), String(a.call_outcome || 'other'), clip(a.summary, 500), ctx.callId);
  }
  ctx.hangup?.();
  return { success: true, will_disconnect: true, message: 'Say a short goodbye; the call ends after it.' };
}

// ---------- Cafe information and the Scran Slam ----------

function cafeInfo(db, a, ctx) {
  const s = getSettings(db);
  const topic = String(a.topic || 'general');
  const today = londonDay(ctx.now);
  const date = isDate(a.requested_date) ? a.requested_date : today;
  const base = { found: false, topic, answer: null, is_open_now: null, opening_time: null, closing_time: null, timezone: 'Europe/London',
    temporary_closure: false, additional_information: null, requires_staff_assistance: false };
  if (topic === 'opening_hours') {
    const h = hoursOn(s, date);
    if (h == null) return { ...base, requires_staff_assistance: true, answer: null, additional_information: 'Opening hours are not set on the till yet.' };
    const special = date in s.special_hours;
    const week = WEEKDAYS.map((d) => `${d}: ${s.opening_hours[d] || 'closed'}`).join(', ');
    const [from, to] = h === 'closed' ? [null, null] : h.split('-');
    return { ...base, found: true, answer: h === 'closed' ? `Closed on ${date}.` : `Open ${from} to ${to} on ${date}.`,
      is_open_now: date === today ? storeStatus(db, ctx.now).is_open : null,
      opening_time: from, closing_time: to, temporary_closure: special && h === 'closed', additional_information: `Usual hours: ${week}.${special ? ' This date has special hours.' : ''}` };
  }
  if (topic === 'payment_methods') return { ...base, found: true, answer: 'We take cash and card. Phone orders are paid when you collect, or to the driver on delivery.' };
  if (topic === 'table_reservations' && !s.ai_capabilities.bookings) {
    return { ...base, found: true, answer: "I can't book tables on the phone at the minute, but I can get someone to ring you back.", requires_staff_assistance: true };
  }
  const answer = s.cafe_info[topic] || '';
  if (!answer) return { ...base, requires_staff_assistance: true, additional_information: "The till has no approved answer for this. Don't guess: offer staff or a callback." };
  return { ...base, found: true, answer };
}

function slamInfo(db, a) {
  const s = getSettings(db);
  const topic = String(a.topic || 'general');
  const answer = s.slam_info[topic] || '';
  return answer
    ? { found: true, challenge_type: a.challenge_type || 'general', topic, answer, offer_table_booking: s.ai_capabilities.bookings, requires_staff_assistance: false }
    : { found: false, challenge_type: a.challenge_type || 'general', topic, answer: null, offer_table_booking: s.ai_capabilities.bookings, requires_staff_assistance: true,
      additional_information: "The till has no approved answer for this. Don't guess: offer staff or a callback." };
}

// ---------- Table bookings ----------

const PURPOSES = ['general_visit', 'scran_slam', 'mini_scran_slam', 'special_occasion', 'other'];
const slotId = (date, time, party) => `slot_${date}_${time.replace(':', '')}_${party}`;
function parseSlot(id) {
  const m = String(id ?? '').match(/^slot_(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})_(\d{1,3})$/);
  if (!m) throw new PhoneError('invalid_slot', 'That slot id is not valid. Call check_table_availability again.');
  return { date: m[1], time: `${m[2]}:${m[3]}`, party: Number(m[4]) };
}

/** Every start time on a date with the seats it has free, leaving out one booking (when amending it). */
function slotsOn(db, s, date, ctx, ignoreId = null) {
  const h = hoursOn(s, date);
  if (h == null) throw new PhoneError('hours_not_set', 'Opening hours are not set on the till, so bookings cannot be checked. Offer a callback.');
  if (h === 'closed') return { closed: true, slots: [] };
  const [from, to] = h.split('-').map(toMin);
  const last = to - s.booking_last_minutes;
  const today = londonDay(ctx.now); const nowMin = toMin(londonClock(ctx.now).time);
  const bookings = db.prepare("SELECT id, time, party_size FROM bookings WHERE date = ? AND status IN ('confirmed', 'arrived')").all(date)
    .filter((b) => b.id !== ignoreId);
  const slots = [];
  for (let t = from; t <= last; t += Math.max(5, s.booking_slot_minutes)) {
    if (date === today && t < nowMin + 15) continue;
    const used = bookings.filter((b) => { const bt = toMin(b.time); return bt < t + s.booking_duration_minutes && t < bt + s.booking_duration_minutes; })
      .reduce((n, b) => n + b.party_size, 0);
    slots.push({ time: toHHMM(t), free: s.booking_seats - used });
  }
  return { closed: false, slots };
}

function checkBookingRequest(s, date, party, ctx) {
  if (!isDate(date)) throw new PhoneError('invalid_date', 'Dates look like 2026-12-24.');
  const today = londonDay(ctx.now);
  if (date < today) throw new PhoneError('date_in_past', 'That date has passed.');
  if (daysBetween(today, date) > s.booking_days_ahead) throw new PhoneError('too_far_ahead', `We only take bookings up to ${s.booking_days_ahead} days ahead.`);
  if (!Number.isInteger(party) || party < 1) throw new PhoneError('invalid_party_size', 'Ask how many people, including children.');
  if (party > s.booking_max_party) throw new PhoneError('party_too_large', `Bookings over ${s.booking_max_party} people need a member of staff. Offer a transfer or callback.`);
}

function availability(db, a, ctx) {
  const s = getSettings(db);
  const date = a.requested_date; const party = Number(a.party_size);
  checkBookingRequest(s, date, party, ctx);
  const { closed, slots } = slotsOn(db, s, date, ctx);
  const base = { reservations_enabled: true, requested_date: date, requested_time: a.requested_time ?? null, party_size: party, timezone: 'Europe/London' };
  if (closed) return { ...base, available: false, requested_time_available: false, available_slots: [], reason: `We're closed on ${date}.`, next_open_dates: nextOpen(db, s, date, party, ctx) };
  const ok = slots.filter((x) => x.free >= party);
  const want = a.requested_time && /^\d{2}:\d{2}$/.test(a.requested_time) ? a.requested_time : null;
  const exact = want ? ok.find((x) => x.time === want) : null;
  // Nearest free times to what they asked for, else the first few of the day
  const sorted = want ? [...ok].sort((x, y) => Math.abs(toMin(x.time) - toMin(want)) - Math.abs(toMin(y.time) - toMin(want))) : ok;
  const offer = (exact ? [exact] : []).concat(sorted.filter((x) => x !== exact)).slice(0, 6).sort((x, y) => x.time.localeCompare(y.time));
  return {
    ...base, available: ok.length > 0, requested_time_available: !!exact,
    available_slots: offer.map((x) => ({ slot_id: slotId(date, x.time, party), time: x.time })),
    booking_duration_minutes: s.booking_duration_minutes,
    reason: !ok.length ? 'We are fully booked that day for that many people.' : want && !exact ? `${want} is not available; these are the nearest times.` : null,
    ...(ok.length ? {} : { next_open_dates: nextOpen(db, s, date, party, ctx) }),
  };
}

function nextOpen(db, s, date, party, ctx) {
  const out = [];
  for (let i = 1; i <= 14 && out.length < 3; i++) {
    const d = addDays(date, i);
    if (daysBetween(londonDay(ctx.now), d) > s.booking_days_ahead) break;
    try { const r = slotsOn(db, s, d, ctx); if (r.slots.some((x) => x.free >= party)) out.push(d); } catch { break; }
  }
  return out;
}

function seatsFree(db, s, date, time, party, ctx, ignoreId = null) {
  const { closed, slots } = slotsOn(db, s, date, ctx, ignoreId);
  const slot = !closed && slots.find((x) => x.time === time);
  return !!slot && slot.free >= party;
}

function newRef(db) {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const ref = 'SCR-' + Array.from(randomBytes(4), (b) => A[b % A.length]).join('');
    if (!db.prepare('SELECT 1 FROM bookings WHERE ref = ?').get(ref)) return ref;
  }
}

const bookingOut = (b) => ({ booking_id: `bkg_${b.id}`, booking_reference: b.ref, date: b.date, time: b.time, party_size: b.party_size,
  booking_purpose: b.purpose, customer_name: b.customer_name, special_requirements: b.requirements, status: b.status });

function bookTable(db, a, ctx) {
  const s = getSettings(db);
  if (a.customer_confirmed !== true) throw new PhoneError('not_confirmed', 'Read the booking back and get a clear yes first.');
  const slot = parseSlot(a.slot_id);
  const party = Number(a.party_size ?? slot.party);
  checkBookingRequest(s, slot.date, party, ctx);
  const name = clip(a.customer_name, 60); const phone = clip(a.customer_phone, 30) || clip(ctx.callerPhone, 30);
  if (!name) throw new PhoneError('name_required', "Ask for the name for the booking.");
  if (phoneDigits(phone).length < 10) throw new PhoneError('phone_required', 'Ask for a contact phone number.');
  const dup = db.prepare("SELECT * FROM bookings WHERE status = 'confirmed' AND date = ? AND time = ? AND customer_phone = ?").get(slot.date, slot.time, phone);
  if (dup) return { success: true, duplicate_booking: true, ...bookingOut(dup) };
  if (!seatsFree(db, s, slot.date, slot.time, party, ctx)) {
    throw new PhoneError('slot_unavailable', 'That time has just gone. Check availability again and offer another time.');
  }
  const purpose = PURPOSES.includes(a.booking_purpose) ? a.booking_purpose : 'general_visit';
  if (s.phone_sandbox) {
    return { success: true, sandbox: true, duplicate_booking: false, booking_id: null, booking_reference: 'TEST', date: slot.date, time: slot.time,
      party_size: party, booking_purpose: purpose, customer_name: name, status: 'simulated', message: 'Test mode: no real booking was made. Tell the caller this was a test.' };
  }
  const ts = ctx.now.toISOString();
  const { lastInsertRowid } = db.prepare(`INSERT INTO bookings (ref, date, time, party_size, purpose, customer_name, customer_phone, requirements, notes, call_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(newRef(db), slot.date, slot.time, party, purpose, name, phone,
    clip(a.special_requirements, 300), clip(a.booking_notes, 300), ctx.callId, ts, ts);
  const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(lastInsertRowid));
  if (ctx.callId) db.prepare('UPDATE phone_calls SET booking_id = ? WHERE call_id = ?').run(b.id, ctx.callId);
  ctx.broadcast('bookings.updated', { date: b.date });
  return { success: true, sandbox: false, duplicate_booking: false, ...bookingOut(b), booking_duration_minutes: s.booking_duration_minutes };
}

function findBooking(db, a, ctx) {
  const phone = a.customer_phone || ctx.callerPhone;
  let rows;
  if (a.booking_reference) rows = db.prepare('SELECT * FROM bookings WHERE ref = ?').all(String(a.booking_reference).toUpperCase().replace(/^SCR-?/, 'SCR-').replace(/\s/g, ''));
  else rows = db.prepare("SELECT * FROM bookings WHERE date >= ? AND status = 'confirmed' ORDER BY date, time").all(londonDay(ctx.now)).filter((b) => samePhone(b.customer_phone, phone));
  if (a.booking_date && isDate(a.booking_date)) rows = rows.filter((b) => b.date === a.booking_date);
  // The name must match, and the phone must too unless they gave the booking reference
  rows = rows.filter((b) => sameName(b.customer_name, a.customer_name) && (a.booking_reference || samePhone(b.customer_phone, phone)));
  if (!rows.length) return { found: false, verified: false, reason: "No booking matches those details. Check the name and booking reference, or offer staff." };
  if (rows.length > 1) return { found: true, verified: false, reason: 'More than one booking matches. Ask which date it is for.',
    dates: rows.map((b) => b.date) };
  const b = rows[0];
  const ref = token('ver_', 16);
  db.prepare('INSERT INTO booking_verifications (ref, booking_id, expires_at) VALUES (?, ?, ?)').run(ref, b.id, new Date(ctx.now.getTime() + 30 * 60000).toISOString());
  return { found: true, verified: true, ...bookingOut(b), verification_reference: ref, verification_expires_minutes: 30 };
}

function verified(db, a, ctx) {
  const id = Number(String(a.booking_id ?? '').replace(/^bkg_/, ''));
  const v = db.prepare('SELECT * FROM booking_verifications WHERE ref = ?').get(String(a.verification_reference ?? ''));
  if (!v || v.booking_id !== id || v.expires_at < ctx.now.toISOString()) {
    throw new PhoneError('not_verified', 'Find the booking with get_table_booking first and use the verification reference it gives.');
  }
  const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
  if (!b || b.status === 'cancelled') throw new PhoneError('booking_cancelled', 'That booking has already been cancelled.');
  return b;
}

function amendBooking(db, a, ctx) {
  const s = getSettings(db);
  if (a.customer_confirmed !== true) throw new PhoneError('not_confirmed', 'Read the change back and get a clear yes first.');
  const b = verified(db, a, ctx);
  const slot = a.new_slot_id ? parseSlot(a.new_slot_id) : { date: b.date, time: b.time };
  const party = a.new_party_size != null ? Number(a.new_party_size) : b.party_size;
  checkBookingRequest(s, slot.date, party, ctx);
  if (!seatsFree(db, s, slot.date, slot.time, party, ctx, b.id)) {
    throw new PhoneError('slot_unavailable', 'That change will not fit. The original booking is unchanged. Check availability again.');
  }
  const requirements = a.new_special_requirements != null ? clip(a.new_special_requirements, 300) : b.requirements;
  const notes = [b.notes, a.amendment_notes ? `Changed by phone: ${clip(a.amendment_notes, 200)}` : null].filter(Boolean).join('. ') || null;
  if (s.phone_sandbox) return { success: true, sandbox: true, ...bookingOut({ ...b, date: slot.date, time: slot.time, party_size: party, requirements }), message: 'Test mode: nothing was changed.' };
  db.prepare('UPDATE bookings SET date = ?, time = ?, party_size = ?, requirements = ?, notes = ?, updated_at = ? WHERE id = ?')
    .run(slot.date, slot.time, party, requirements, notes, ctx.now.toISOString(), b.id);
  ctx.broadcast('bookings.updated', { date: slot.date });
  return { success: true, sandbox: false, ...bookingOut(db.prepare('SELECT * FROM bookings WHERE id = ?').get(b.id)) };
}

function cancelBooking(db, a, ctx) {
  if (a.customer_confirmed !== true) throw new PhoneError('not_confirmed', 'Check they want to cancel and get a clear yes first.');
  const b = verified(db, a, ctx);
  if (getSettings(db).phone_sandbox) return { success: true, sandbox: true, booking_id: `bkg_${b.id}`, status: 'simulated', message: 'Test mode: nothing was cancelled.' };
  db.prepare("UPDATE bookings SET status = 'cancelled', notes = ?, updated_at = ? WHERE id = ?")
    .run([b.notes, `Cancelled by phone${a.cancellation_reason ? `: ${clip(a.cancellation_reason, 200)}` : ''}`].filter(Boolean).join('. '), ctx.now.toISOString(), b.id);
  db.prepare('DELETE FROM booking_verifications WHERE booking_id = ?').run(b.id);
  ctx.broadcast('bookings.updated', { date: b.date });
  return { success: true, sandbox: false, booking_id: `bkg_${b.id}`, booking_reference: b.ref, status: 'cancelled' };
}

// ---------- The dispatcher ----------

const FUNCTIONS = {
  get_store_status: (db, a, ctx) => {
    // Leave the wait times out: the caller only hears how long once the order is placed
    const { estimated_collection_minutes, estimated_collection_range, estimated_delivery_minutes, estimated_delivery_range, average_completion_minutes, ...st } = storeStatus(db, ctx.now);
    return { ...st, sandbox_mode: getSettings(db).phone_sandbox, table_bookings_enabled: getSettings(db).ai_capabilities.bookings };
  },
  get_menu: (db) => getMenuFn(db),
  check_delivery_address: (db, a, ctx) => {
    const r = checkDelivery(db, a);
    const st = storeStatus(db, ctx.now);
    return {
      delivery_enabled: r.delivery_enabled, address_valid: r.valid_postcode && !!clip(a.address_line_1), delivery_eligible: r.deliverable && !!clip(a.address_line_1),
      area_checked: r.area_checked ?? null,
      validated_address: r.valid_postcode ? { address_line_1: clip(a.address_line_1, 80), town: null, postcode: r.postcode } : null,
      delivery_charge_pence: r.delivery_charge_pence, minimum_order_pence: r.minimum_spend_pence,
      estimated_delivery_minutes: st.estimated_delivery_minutes, collection_available: st.collection_enabled,
      reason: !clip(a.address_line_1) ? 'Ask for the house number and street.' : r.deliverable ? null : r.message,
    };
  },
  calculate_order: calculateOrder,
  get_estimated_wait_time: estimatedWait,
  get_available_time_slots: timeSlots,
  create_order: createOrderFn,
  get_order_status: orderStatus,
  send_payment_link: paymentLink,
  transfer_to_staff: transferToStaff,
  get_cafe_information: cafeInfo,
  check_table_availability: availability,
  book_table: bookTable,
  get_table_booking: findBooking,
  amend_table_booking: amendBooking,
  cancel_table_booking: cancelBooking,
  get_scran_slam_information: slamInfo,
  request_callback: requestCallback,
  submit_customer_feedback: submitFeedback,
  end_call: endCall,
};
export const PHONE_FUNCTION_NAMES = Object.keys(FUNCTIONS);

const ORDERING = new Set(['check_delivery_address', 'calculate_order', 'create_order', 'get_available_time_slots']);

/** Make sure the call has a row in the call log. */
export function startCall(db, callId, caller, now = new Date()) {
  if (!callId) return;
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at, sandbox) VALUES (?, ?, ?, ?) ON CONFLICT(call_id) DO NOTHING')
    .run(String(callId).slice(0, 100), clip(caller, 30), now.toISOString(), getSettings(db).phone_sandbox ? 1 : 0);
}

/**
 * Run one of the 20 functions. Always returns a plain object for the model: problems come back as
 * { success: false, error: <code>, message } so it can explain them, never as a thrown error.
 * ctx: { callId, callerPhone, now, broadcast, transfer(number), hangup() }
 */
export function runPhoneFunction(db, name, args = {}, ctx = {}) {
  const c = { callId: ctx.callId ? String(ctx.callId).slice(0, 100) : null, callerPhone: ctx.callerPhone || null,
    now: ctx.now || new Date(), broadcast: ctx.broadcast || (() => {}), transfer: ctx.transfer, hangup: ctx.hangup };
  const fn = FUNCTIONS[name];
  let result;
  if (!fn) result = { success: false, error: 'unknown_function', message: `There is no function called ${name}.` };
  else {
    const s = getSettings(db);
    const cap = NEEDS[name];
    if (cap && !s.ai_capabilities[cap]) {
      result = { success: false, error: 'capability_disabled', message: `That is switched off on the till right now (${cap.replace('_', ' ')}). Offer a callback or staff instead.` };
    } else if (ORDERING.has(name) && !s.phone_orders_enabled) {
      result = { success: false, error: 'ordering_unavailable', message: 'Phone orders are switched off on the till right now. Offer a callback or staff instead.' };
    } else {
      try {
        if (c.callId) startCall(db, c.callId, c.callerPhone, c.now);
        result = fn(db, args && typeof args === 'object' ? args : {}, c);
      } catch (err) {
        if (err instanceof PhoneError) result = { success: false, error: err.code, message: err.message, ...err.extra };
        else if (err instanceof OrderError) result = { success: false, error: 'invalid_request', message: err.message };
        else { console.error(`Phone function ${name}`, err); result = { success: false, error: 'system_error', message: 'Something went wrong on the till. Offer staff or a callback.' }; }
      }
    }
  }
  const ok = result.success !== false;
  db.prepare('INSERT INTO phone_actions (call_id, fn, ok, note, at) VALUES (?, ?, ?, ?, ?)')
    .run(c.callId, String(name).slice(0, 60), ok ? 1 : 0, ok ? null : String(result.error || '').slice(0, 60), c.now.toISOString());
  return result;
}

// ---------- What the till's Phone screen shows ----------

// What each call came to, in words the café uses, and whether the caller got what they rang for
const OUTCOME_LABEL = {
  order_placed: 'Order placed', reservation_created: 'Table booked', reservation_amended: 'Booking changed', reservation_cancelled: 'Booking cancelled',
  enquiry_resolved: 'Question answered', order_status_provided: 'Told them how their order is doing', callback_requested: 'Callback requested',
  feedback_recorded: 'Feedback taken', customer_requested_end: 'Caller finished', no_order_placed: 'No order placed', unresolved: 'Not sorted',
  not_answered: 'Not answered', withheld_to_staff: 'Withheld number: sent to the Scran phone', silent: 'Silent line: hung up', blocked: 'Blocked number', ended_by_staff: 'Ended from the till', time_limit: 'Hung up: over the time limit', other: 'Other',
};
export function callStatus(db, c, now = new Date()) {
  // No end recorded: live, unless it started hours ago (the server restarted mid-call)
  if (!c.ended_at && now - new Date(c.started_at) < 2 * 3600000) return { live: true, label: 'Live', complete: null };
  const fns = new Set(db.prepare('SELECT fn FROM phone_actions WHERE call_id = ? AND ok = 1').all(c.call_id).map((r) => r.fn));
  if (c.order_id) {
    const o = db.prepare('SELECT number, total_pence FROM orders WHERE id = ?').get(c.order_id);
    return { label: o ? `Order placed · #${o.number} · £${(o.total_pence / 100).toFixed(2)}` : 'Order placed', complete: true };
  }
  if (c.booking_id) return { label: 'Table booked', complete: true };
  if (c.sandbox && fns.has('create_order')) return { label: 'Test order (nothing placed)', complete: true };
  if (db.prepare("SELECT 1 FROM phone_transfers WHERE call_id = ? AND reason = 'staff_takeover'").get(c.call_id)) return { label: 'Sent to the Scran phone', complete: true };
  if (fns.has('transfer_to_staff')) return { label: 'Put through to staff', complete: true };
  if (fns.has('request_callback')) return { label: 'Callback requested', complete: true };
  if (c.outcome && c.outcome !== 'caller_hung_up' && OUTCOME_LABEL[c.outcome]) {
    return { label: OUTCOME_LABEL[c.outcome], complete: !['no_order_placed', 'unresolved', 'not_answered', 'time_limit', 'silent', 'other'].includes(c.outcome) };
  }
  if (fns.has('calculate_order')) return { label: 'Hung up before ordering', complete: false };
  if (fns.has('get_cafe_information') || fns.has('get_scran_slam_information') || fns.has('get_order_status')) return { label: 'Question answered', complete: true };
  return { label: 'Hung up', complete: false };
}

// Transcripts are deleted after 2 hours; nothing older is ever shown, even before the bridge's next sweep
const TRANSCRIPT_KEEP_MS = 2 * 3600000;
export function callTranscript(db, callId, now = new Date()) {
  db.prepare('DELETE FROM phone_transcript WHERE at < ?').run(new Date(now.getTime() - TRANSCRIPT_KEEP_MS).toISOString());
  return db.prepare('SELECT id, who, text, at FROM phone_transcript WHERE call_id = ? ORDER BY id').all(String(callId));
}

export function phoneDashboard(db, now = new Date()) {
  const today = londonDay(now);
  db.prepare('DELETE FROM phone_transcript WHERE at < ?').run(new Date(now.getTime() - TRANSCRIPT_KEEP_MS).toISOString());
  return {
    bookings: db.prepare("SELECT * FROM bookings WHERE date >= ? AND date <= ? AND status != 'cancelled' ORDER BY date, time").all(today, addDays(today, 6)),
    callbacks: db.prepare("SELECT * FROM phone_callbacks WHERE status = 'open' OR done_at > ? ORDER BY id DESC LIMIT 50").all(new Date(now.getTime() - 86400000).toISOString()),
    feedback: db.prepare("SELECT * FROM phone_feedback ORDER BY (status = 'open') DESC, id DESC LIMIT 50").all(),
    calls: db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM phone_actions a WHERE a.call_id = c.call_id) AS actions,
      (SELECT COUNT(*) FROM phone_transcript t WHERE t.call_id = c.call_id) AS transcript_lines
      FROM phone_calls c ORDER BY started_at DESC LIMIT 30`).all().map((c) => ({ ...c, status: callStatus(db, c, now) })),
    usage: phoneUsage(db, now),
    blocked: db.prepare('SELECT number, at FROM phone_blocked ORDER BY at DESC').all().map((r) => ({ ...r })),
    transfers_today: db.prepare('SELECT COUNT(*) AS n FROM phone_transfers WHERE at >= ?').get(`${today}T00:00:00`).n,
    line_log: (() => { try { return db.prepare('SELECT * FROM phone_line_log ORDER BY id DESC LIMIT 8').all(); } catch { return []; } })(),
    // Which server settings are present (never their values)
    line: { api_key: !!process.env.OPENAI_API_KEY, webhook_secret: !!process.env.OPENAI_WEBHOOK_SECRET,
      voice: process.env.OPENAI_VOICE ? (/^[a-z]+$/.test(process.env.OPENAI_VOICE.trim()) ? process.env.OPENAI_VOICE.trim() : 'custom voice') : 'marin (default)',
      model: process.env.OPENAI_LIVE_MODEL || 'gpt-live-1' },
  };
}

export function bookingsOn(db, date) {
  return db.prepare('SELECT * FROM bookings WHERE date = ? ORDER BY time, id').all(date);
}
