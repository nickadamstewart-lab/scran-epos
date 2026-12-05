// End-of-day cash up for the till drawer. Tables: cash_sessions and cash_movements (migration 5 in db.js).
//
// One cash session per drawer count. A session starts with a float, collects cash sales, cash refunds and
// paid in / paid out, and is closed by counting the drawer. What's left in the drawer becomes the next
// session's float. Money is whole pence. The session's window is (previous close, this close], so nothing
// taken between closing one session and opening the next is ever lost.

import { londonDay, dayReport, OrderError } from './db.js';


// Notes and coins in a UK till, in pence
export const DENOMINATIONS = [5000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5, 2, 1];
// The usual float, coin by coin (pence value => how many). £100 in all. Saved over with setFloatMakeup.
export const DEFAULT_FLOAT_MAKEUP = { 1000: 2, 500: 4, 200: 10, 100: 20, 50: 20, 20: 25, 10: 30, 5: 20, 2: 25, 1: 50 };
export const DEFAULT_FLOAT_PENCE = 10000;

export function getFloatMakeup(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'float_makeup'").get();
  return r ? JSON.parse(r.value) : { ...DEFAULT_FLOAT_MAKEUP };
}

export function setFloatMakeup(db, counts) {
  const clean = cleanCounts(counts);
  if (countTotal(clean) === 0) fail('The float needs at least one coin or note');
  db.prepare("INSERT INTO settings (key, value) VALUES ('float_makeup', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(clean));
  return clean;
}

// Only real denominations with a count above 0, as whole numbers
function cleanCounts(counts) {
  const out = {};
  for (const [value, n] of Object.entries(counts || {})) {
    const v = Number(value);
    if (!DENOMINATIONS.includes(v)) fail(`${value}p isn't a UK note or coin`);
    const k = pence(n || 0, 'A count');
    if (k) out[v] = k;
  }
  return out;
}

function fail(msg) { throw new OrderError(msg); }

function pence(v, what) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) fail(`${what} must be a whole number of pence, 0 or more`);
  return n;
}

function lastClosed(db) {
  return db.prepare('SELECT * FROM cash_sessions WHERE closed_at IS NOT NULL ORDER BY id DESC LIMIT 1').get();
}

function openSession(db) {
  return db.prepare('SELECT * FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1').get();
}

function carriedFloat(db) {
  const last = lastClosed(db);
  return last ? last.next_float_pence : countTotal(getFloatMakeup(db));
}

function carriedCounts(db) {
  const last = lastClosed(db);
  if (!last) return getFloatMakeup(db);
  return last.next_float_counts ? JSON.parse(last.next_float_counts) : null;
}

// The open session, starting one with the carried float if there isn't one
function ensureSession(db, now = new Date()) {
  const open = openSession(db);
  if (open) return open;
  const carried = carriedFloat(db);
  const { lastInsertRowid } = db.prepare(`INSERT INTO cash_sessions (opened_at, float_pence, float_carried_pence) VALUES (?, ?, ?)`)
    .run(now.toISOString(), carried, carried);
  return db.prepare('SELECT * FROM cash_sessions WHERE id = ?').get(Number(lastInsertRowid));
}

// Morning: confirm (or correct) the float actually in the drawer
export function openTill(db, { float_pence, counts, by } = {}, now = new Date()) {
  const s = ensureSession(db, now);
  const fromCounts = counts ? countTotal(counts) : null;
  const float = fromCounts ?? (float_pence == null ? s.float_pence : pence(float_pence, 'Float'));
  db.prepare('UPDATE cash_sessions SET float_pence = ?, float_counts = ?, float_confirmed = 1, opened_by = COALESCE(?, opened_by) WHERE id = ?')
    .run(float, counts ? JSON.stringify(cleanCounts(counts)) : null, by || null, s.id);
  return cashStatus(db, now);
}

export function addMovement(db, { kind, amount_pence, reason, by } = {}, now = new Date()) {
  if (!['paid_in', 'paid_out'].includes(kind)) fail('Say whether money went in or out');
  const amount = pence(amount_pence, 'Amount');
  if (amount === 0) fail('Enter an amount');
  const why = String(reason || '').trim();
  if (!why) fail(kind === 'paid_out' ? 'Say what the money was for, e.g. milk' : 'Say where the money came from');
  const s = ensureSession(db, now);
  db.prepare('INSERT INTO cash_movements (session_id, kind, amount_pence, reason, by, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(s.id, kind, amount, why, by || null, now.toISOString());
  return cashStatus(db, now);
}

export function removeMovement(db, id, now = new Date()) {
  const m = db.prepare('SELECT m.*, s.closed_at FROM cash_movements m JOIN cash_sessions s ON s.id = m.session_id WHERE m.id = ?').get(Number(id));
  if (!m) fail('That entry has gone');
  if (m.closed_at) fail('That day has been cashed up already');
  db.prepare('DELETE FROM cash_movements WHERE id = ?').run(m.id);
  return cashStatus(db, now);
}

export function countTotal(counts) {
  let total = 0;
  for (const [value, n] of Object.entries(counts || {})) {
    const v = Number(value);
    if (!DENOMINATIONS.includes(v)) fail(`${value}p isn't a UK note or coin`);
    total += v * pence(n || 0, 'A count');
  }
  return total;
}

// Everything that moved cash or card in a window (after, until]
function takings(db, after, until) {
  const range = (col) => `${col} > ? AND ${col} <= ?`;
  const a = after || '0000', u = until;
  const pays = db.prepare(`SELECT method, COUNT(*) AS n, SUM(amount_pence) AS pence FROM order_payments WHERE ${range('at')} GROUP BY method`).all(a, u);
  const refunds = db.prepare(`SELECT how, method, COUNT(*) AS n, SUM(amount_pence) AS pence FROM order_refunds WHERE ${range('at')} GROUP BY how, method`).all(a, u);
  const by = (list, f) => list.filter(f).reduce((t, r) => ({ count: t.count + r.n, pence: t.pence + (r.pence || 0) }), { count: 0, pence: 0 });
  return {
    cash_sales: by(pays, (p) => p.method === 'cash'),
    card_sales: by(pays, (p) => p.method === 'card'),
    cash_refunds: by(refunds, (r) => r.how === 'cash'), // handed back from the drawer
    card_refunds: by(refunds, (r) => r.how !== 'cash'), // back to a card, through Square or on the card machine
  };
}

function summarise(db, s, until) {
  const prev = db.prepare('SELECT closed_at FROM cash_sessions WHERE id < ? AND closed_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(s.id);
  const t = takings(db, prev?.closed_at, until);
  const moves = db.prepare('SELECT * FROM cash_movements WHERE session_id = ? ORDER BY at').all(s.id);
  const paidIn = moves.filter((m) => m.kind === 'paid_in').reduce((n, m) => n + m.amount_pence, 0);
  const paidOut = moves.filter((m) => m.kind === 'paid_out').reduce((n, m) => n + m.amount_pence, 0);
  const expected = s.float_pence + t.cash_sales.pence - t.cash_refunds.pence + paidIn - paidOut;
  return {
    z_number: s.id,
    from: prev?.closed_at || null,
    opened_at: s.opened_at,
    opened_by: s.opened_by,
    float_pence: s.float_pence,
    float_carried_pence: s.float_carried_pence,
    float_confirmed: !!s.float_confirmed,
    ...t,
    paid_in_pence: paidIn,
    paid_out_pence: paidOut,
    movements: moves,
    expected_cash_pence: expected,
    card_net_pence: t.card_sales.pence - t.card_refunds.pence,
  };
}

// What the cash up screen shows: the open session (if any) worked out up to now
export function cashStatus(db, now = new Date()) {
  const open = openSession(db);
  const last = lastClosed(db);
  return {
    open: open ? summarise(db, open, now.toISOString()) : null,
    carried_float_pence: carriedFloat(db),
    carried_float_counts: carriedCounts(db),
    float_makeup: getFloatMakeup(db),
    last_cashup: last ? cashupOut(last) : null,
    denominations: DENOMINATIONS,
  };
}

function cashupOut(s) {
  return {
    id: s.id, z_number: s.id, opened_at: s.opened_at, closed_at: s.closed_at, closed_by: s.closed_by,
    counts: s.counts ? JSON.parse(s.counts) : null, counted_pence: s.counted_pence, expected_pence: s.expected_pence,
    variance_pence: s.variance_pence, card_machine_pence: s.card_machine_pence, next_float_pence: s.next_float_pence,
    next_float_counts: s.next_float_counts ? JSON.parse(s.next_float_counts) : null,
    banked_pence: s.banked_pence, notes: s.notes, summary: s.summary ? JSON.parse(s.summary) : null,
  };
}

// Count the drawer and close the session. Returns the Z report.
export function closeTill(db, { counts, counted_pence, float_counts, next_float_pence, card_machine_pence, notes, by } = {}, now = new Date()) {
  const s = openSession(db) || ensureSession(db, now);
  const counted = counts ? countTotal(counts) : (counted_pence == null ? fail('Count the drawer first') : pence(counted_pence, 'Counted cash'));
  // What stays in the drawer: coin by coin (float_counts), a plain amount, or the usual float
  let leave = float_counts ? cleanCounts(float_counts) : null;
  if (!leave && next_float_pence == null) leave = getFloatMakeup(db);
  const nextFloat = leave ? countTotal(leave) : pence(next_float_pence, 'Float for tomorrow');
  if (leave && counts) {
    const have = cleanCounts(counts);
    for (const [d, n] of Object.entries(leave)) {
      if (n > (have[d] || 0)) fail(`You counted ${have[d] || 0} × ${label(Number(d))}, so you can't leave ${n}. Change the float for tomorrow.`);
    }
  }
  if (nextFloat > counted) fail(`There's only £${(counted / 100).toFixed(2)} in the drawer to leave as a float`);
  const bank = leave && counts ? Object.fromEntries(Object.entries(cleanCounts(counts)).map(([d, n]) => [d, n - (leave[d] || 0)]).filter(([, n]) => n > 0)) : null;
  const cardMachine = card_machine_pence == null || card_machine_pence === '' ? null : pence(card_machine_pence, 'Card machine total');
  const at = now.toISOString();
  const sum = summarise(db, s, at);
  const variance = counted - sum.expected_cash_pence;
  const day = londonDay(now);
  let sales = null;
  try { sales = dayReport(db, day); } catch { /* report is a nice-to-have on the Z */ }
  const summary = {
    ...sum, closed_at: at, closed_by: by || null, day,
    counts: counts || null, counted_pence: counted, variance_pence: variance,
    card_machine_pence: cardMachine, card_variance_pence: cardMachine == null ? null : cardMachine - sum.card_net_pence,
    next_float_pence: nextFloat, next_float_counts: leave, bank_counts: bank, banked_pence: counted - nextFloat, notes: String(notes || '').trim() || null,
    sales,
  };
  db.prepare(`UPDATE cash_sessions SET closed_at = ?, closed_by = ?, counts = ?, counted_pence = ?, expected_pence = ?, variance_pence = ?,
    card_machine_pence = ?, next_float_pence = ?, next_float_counts = ?, banked_pence = ?, notes = ?, summary = ? WHERE id = ?`)
    .run(at, by || null, counts ? JSON.stringify(cleanCounts(counts)) : null, counted, sum.expected_cash_pence, variance,
      cardMachine, nextFloat, leave ? JSON.stringify(leave) : null, counted - nextFloat, summary.notes, JSON.stringify(summary), s.id);
  return cashupOut(db.prepare('SELECT * FROM cash_sessions WHERE id = ?').get(s.id));
}

const label = (p) => (p >= 100 ? `£${p / 100}` : `${p}p`);

export function listCashups(db, { limit = 30 } = {}) {
  return db.prepare('SELECT * FROM cash_sessions WHERE closed_at IS NOT NULL ORDER BY id DESC LIMIT ?').all(Number(limit) || 30).map(cashupOut);
}

export function getCashup(db, id) {
  const s = db.prepare('SELECT * FROM cash_sessions WHERE id = ? AND closed_at IS NOT NULL').get(Number(id));
  if (!s) fail('No cash up with that number');
  return cashupOut(s);
}

// Express routes, mounted from createApp
export function mountCash(app, db, broadcast = () => {}) {
  const send = (res, fn) => {
    try { res.json(fn()); } catch (e) {
      if (e instanceof OrderError) res.status(400).json({ error: e.message }); else throw e;
    }
  };
  const changed = (out) => { broadcast('cash.updated', {}); return out; };
  app.get('/api/cash', (_req, res) => send(res, () => cashStatus(db)));
  app.post('/api/cash/open', (req, res) => send(res, () => changed(openTill(db, req.body || {}))));
  app.post('/api/cash/movements', (req, res) => send(res, () => changed(addMovement(db, req.body || {}))));
  app.delete('/api/cash/movements/:id', (req, res) => send(res, () => changed(removeMovement(db, req.params.id))));
  app.post('/api/cash/close', (req, res) => send(res, () => changed(closeTill(db, req.body || {}))));
  app.put('/api/cash/float-makeup', (req, res) => send(res, () => changed({ float_makeup: setFloatMakeup(db, req.body?.counts) })));
  app.get('/api/cashups', (_req, res) => send(res, () => listCashups(db)));
  app.get('/api/cashups/:id', (req, res) => send(res, () => getCashup(db, req.params.id)));
}
