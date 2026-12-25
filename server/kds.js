// Kitchen display (KDS) support: per-item "done" ticks and prep-time stats.
// Kept separate from db.js/app.js so the till and the KDS can change independently.
import { mountDemo } from './demo.js';
import { getOrder, listOrders, setOrderStatus, londonDay, getSettings, OrderError } from './db.js';

// Orders the kitchen cares about. pending_payment, collected and cancelled never show.
export const KDS_STATUSES = ['new', 'preparing', 'ready'];

export function initKds(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS kds_line_done (
    line_id INTEGER PRIMARY KEY REFERENCES order_lines(id),
    done_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kds_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- Who is working each ticket, per screen (the kitchen and front of house can each have someone on it)
  CREATE TABLE IF NOT EXISTS kds_claims (
    order_id INTEGER NOT NULL REFERENCES orders(id),
    screen TEXT NOT NULL,
    staff_id TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (order_id, screen)
  )`);
}

// ---------- Screens ----------
// Each KDS unit shows one screen. Menu categories are assigned to a screen by name (names survive a
// menu reload, ids don't). Any category not assigned, including new ones, goes to the default screen.
export const DEFAULT_SCREENS = {
  screens: [{ id: 'kitchen', name: 'Kitchen' }, { id: 'foh', name: 'Front of house' }],
  default: 'kitchen',
  assign: { 'Hot Drinks': 'foh', 'Cold Drinks': 'foh', 'Milkshakes': 'foh', 'Desserts': 'foh', 'Cookies': 'foh' },
};

export function getScreens(db) {
  const row = db.prepare("SELECT value FROM kds_config WHERE key = 'screens'").get();
  return row ? JSON.parse(row.value) : structuredClone(DEFAULT_SCREENS);
}

export function setScreens(db, input) {
  const screens = (input?.screens || []).map((s) => ({ id: String(s.id || '').trim(), name: String(s.name || '').trim() }));
  if (!screens.length) throw new OrderError('Add at least one screen');
  const ids = new Set(screens.map((s) => s.id));
  if (screens.some((s) => !/^[a-z0-9-]{1,30}$/.test(s.id) || !s.name) || ids.size !== screens.length) {
    throw new OrderError('Each screen needs a name and a unique id (lower case letters, numbers and dashes)');
  }
  const def = ids.has(input.default) ? input.default : screens[0].id;
  const assign = {};
  for (const [cat, id] of Object.entries(input.assign || {})) {
    if (!ids.has(id)) throw new OrderError(`Unknown screen ${id} for ${cat}`);
    if (id !== def) assign[cat] = id;
  }
  const value = { screens, default: def, assign };
  db.prepare("INSERT INTO kds_config (key, value) VALUES ('screens', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(value));
  return value;
}

// ---------- Staff and shifts ----------
const getConfig = (db, key, fallback) => {
  const row = db.prepare('SELECT value FROM kds_config WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
};
const putConfig = (db, key, value) => db.prepare('INSERT INTO kds_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  .run(key, JSON.stringify(value));

export const STAFF_COLOURS = ['#2f6fd6', '#1f9d55', '#c9861a', '#8a3fd1', '#d6457a', '#14a3a3', '#e0662a', '#6b7a2a'];

/** The team: [{ id, name, colour }]. Shared by every KDS unit. */
// Scran's team to start with; edit under ⚙ on any KDS unit
export const DEFAULT_STAFF = [
  { id: 'brendan', name: 'Brendan', colour: '#2f6fd6' },
  { id: 'nick', name: 'Nick', colour: '#1f9d55' },
  { id: 'eden', name: 'Eden', colour: '#c9861a' },
  { id: 'casey', name: 'Casey', colour: '#8a3fd1' },
  { id: 'bella', name: 'Bella', colour: '#d6457a' },
];
export const getStaff = (db) => getConfig(db, 'staff', DEFAULT_STAFF);

export function setStaff(db, list) {
  if (!Array.isArray(list)) throw new OrderError('Send a list of staff');
  const seen = new Set();
  const staff = list.map((p, i) => {
    const name = String(p.name || '').trim().slice(0, 30);
    if (!name) throw new OrderError('Every staff member needs a name');
    let id = String(p.id || '').trim() || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `staff-${i}`;
    while (seen.has(id)) id += '-2';
    seen.add(id);
    const colour = /^#[0-9a-f]{6}$/i.test(p.colour || '') ? p.colour : STAFF_COLOURS[i % STAFF_COLOURS.length];
    return { id, name, colour };
  });
  putConfig(db, 'staff', staff);
  return staff;
}

/** Who is working today, per screen: { screenId: [staffId] }. Starts empty each morning. */
export const getShift = (db, day = londonDay()) => getConfig(db, `shift:${day}`, {});

export function setShift(db, screen, staffIds, day = londonDay()) {
  if (!getScreens(db).screens.some((s) => s.id === screen)) throw new OrderError(`Unknown screen ${screen}`);
  const known = new Set(getStaff(db).map((p) => p.id));
  const ids = [...new Set((staffIds || []).map(String))];
  if (ids.some((id) => !known.has(id))) throw new OrderError('Unknown staff member');
  const shift = { ...getShift(db, day), [screen]: ids };
  putConfig(db, `shift:${day}`, shift);
  return shift;
}

/**
 * "I'm working this ticket": assign a ticket on one screen to a staff member (or null to unassign).
 * Claiming a new order moves it to preparing.
 */
export function claimOrder(db, orderId, screen, staffId, now = new Date()) {
  const order = getOrder(db, orderId);
  if (!order) return { order: null };
  if (!KDS_STATUSES.includes(order.status)) throw new OrderError('Order is not open in the kitchen');
  if (!getScreens(db).screens.some((s) => s.id === screen)) throw new OrderError(`Unknown screen ${screen}`);
  if (staffId == null) {
    db.prepare('DELETE FROM kds_claims WHERE order_id = ? AND screen = ?').run(orderId, screen);
    return { order: withDone(db, getOrder(db, orderId)), statusChanged: false };
  }
  if (!getStaff(db).some((p) => p.id === staffId)) throw new OrderError('Unknown staff member');
  db.prepare(`INSERT INTO kds_claims (order_id, screen, staff_id, at) VALUES (?, ?, ?, ?)
    ON CONFLICT(order_id, screen) DO UPDATE SET staff_id = excluded.staff_id, at = excluded.at`).run(orderId, screen, staffId, now.toISOString());
  if (order.status === 'new') return { order: withDone(db, setOrderStatus(db, orderId, 'preparing', now)), statusChanged: true };
  return { order: withDone(db, getOrder(db, orderId)), statusChanged: false };
}

/** Adds each line's menu category name, so screens can filter by category. */
function withCategory(db, order) {
  const cats = new Map(db.prepare(`SELECT l.id, c.name FROM order_lines l JOIN items i ON i.id = l.item_id
    JOIN categories c ON c.id = i.category_id WHERE l.order_id = ?`).all(order.id).map((r) => [r.id, r.name]));
  return { ...order, lines: order.lines.map((l) => ({ ...l, category: cats.get(l.id) ?? null })) };
}

/** Adds `done` (true/false) to every line of an order. A delivery charge (station 'none') has nothing to make. */
export function withDone(db, order) {
  if (!order) return order;
  const done = new Set(db.prepare(`SELECT d.line_id FROM kds_line_done d JOIN order_lines l ON l.id = d.line_id WHERE l.order_id = ?`)
    .all(order.id).map((r) => r.line_id));
  // A line changed by an amendment after it was ticked needs making again
  const changedAt = new Map();
  for (const am of order.amendments || []) for (const c of am.changes || []) if (c.kind === 'changed' && c.line_id) changedAt.set(c.line_id, am.at);
  for (const [lineId, at] of changedAt) {
    const row = db.prepare('SELECT done_at FROM kds_line_done WHERE line_id = ?').get(lineId);
    if (row && row.done_at < at) { db.prepare('DELETE FROM kds_line_done WHERE line_id = ?').run(lineId); done.delete(lineId); }
  }
  const claims = Object.fromEntries(db.prepare('SELECT screen, staff_id FROM kds_claims WHERE order_id = ?').all(order.id).map((r) => [r.screen, r.staff_id]));
  return withCategory(db, { ...order, claims, lines: order.lines.map((l) => ({ ...l, done: done.has(l.id) || l.station === 'none' })) });
}

/** Open kitchen orders, oldest first. Includes yesterday's if still open (late-night shifts). */
export function kdsOrders(db) {
  return listOrders(db, { status: KDS_STATUSES.join(',') }).reverse().map((o) => withDone(db, o));
}

/**
 * Tick (or untick) items. Ticking the first item moves a new order to preparing;
 * ticking the last one moves it to ready. Unticking a ready order moves it back to preparing.
 * Returns { order, statusChanged }.
 */
export function setLinesDone(db, orderId, lineIds, done, now = new Date()) {
  const order = getOrder(db, orderId);
  if (!order) return { order: null };
  if (!KDS_STATUSES.includes(order.status)) throw new OrderError('Order is not open in the kitchen');
  const own = new Set(order.lines.map((l) => l.id));
  const ids = lineIds == null ? order.lines.filter((l) => !l.removed_at).map((l) => l.id) : lineIds.map(Number);
  if (ids.some((id) => !own.has(id))) throw new OrderError('Item is not on this order');

  const ts = now.toISOString();
  const ins = db.prepare('INSERT INTO kds_line_done (line_id, done_at) VALUES (?, ?) ON CONFLICT(line_id) DO UPDATE SET done_at = excluded.done_at');
  const del = db.prepare('DELETE FROM kds_line_done WHERE line_id = ?');
  for (const id of ids) done ? ins.run(id, ts) : del.run(id);

  const after = withDone(db, order);
  // Items taken off the order by an amendment (removed_at) don't count
  const live = after.lines.filter((l) => !l.removed_at);
  const all = live.length > 0 && live.every((l) => l.done);
  const any = live.some((l) => l.done);
  let next = order.status;
  if (all) next = 'ready';
  else if (order.status === 'ready' || (any && order.status === 'new')) next = 'preparing';
  if (next !== order.status) return { order: withDone(db, setOrderStatus(db, orderId, next, now)), statusChanged: true };
  return { order: after, statusChanged: false };
}

/** Today's prep stats from order_events: average and longest minutes from new to ready. */
export function prepStats(db, day = londonDay()) {
  const rows = db.prepare(`SELECT o.id,
      MIN(CASE WHEN e.status = 'new' THEN e.at END) AS started,
      MIN(CASE WHEN e.status = 'ready' THEN e.at END) AS ready
    FROM orders o JOIN order_events e ON e.order_id = o.id
    WHERE o.business_day = ? GROUP BY o.id`).all(day);
  const mins = rows.filter((r) => r.started && r.ready)
    .map((r) => (Date.parse(r.ready) - Date.parse(r.started)) / 60000).filter((m) => m >= 0);
  const avg = mins.length ? mins.reduce((a, b) => a + b, 0) / mins.length : null;
  return { completed: mins.length, avg_minutes: avg == null ? null : Math.round(avg * 10) / 10,
    max_minutes: mins.length ? Math.round(Math.max(...mins) * 10) / 10 : null };
}

// ---------- Completed orders ----------
/** Today's finished orders (ready, collected or cancelled), newest first, with when they were finished. */
export function doneOrders(db, day = londonDay()) {
  const finished = db.prepare(`SELECT order_id, MAX(at) AS at FROM order_events WHERE status IN ('ready', 'collected', 'cancelled') GROUP BY order_id`);
  const when = new Map(finished.all().map((r) => [r.order_id, r.at]));
  return listOrders(db, { status: 'ready,collected,cancelled', day })
    .map((o) => ({ ...withDone(db, o), finished_at: when.get(o.id) || o.updated_at }))
    .sort((a, b) => b.finished_at.localeCompare(a.finished_at));
}

// ---------- Customer board ----------
/**
 * What the customer-facing screen may show: ticket number, first name and progress only.
 * Delivery orders are left off (those customers aren't in the shop).
 * state: received (not started) | preparing (someone's on it) | ready (ready to collect)
 */
export function boardOrders(db) {
  // Who's making it, only when the chef_names_on_board setting is on (staff may not want to be named)
  const names = getSettings(db).chef_names_on_board ? new Map(getStaff(db).map((p) => [p.id, p.name.trim().split(/\s+/)[0]])) : null;
  const order = getScreens(db).screens.map((s) => s.id);
  const chefs = (o) => [...new Set(Object.entries(o.claims || {}).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([, id]) => names.get(id)).filter(Boolean))];
  return kdsOrders(db).filter((o) => o.order_type !== 'delivery').map((o) => ({
    id: o.id,
    number: o.number,
    name: (o.customer_name || '').trim().split(/\s+/)[0].slice(0, 16) || null,
    order_type: o.order_type,
    state: o.status === 'ready' ? 'ready' : o.status === 'preparing' || Object.keys(o.claims || {}).length ? 'preparing' : 'received',
    since: o.updated_at,
    ...(names ? { chefs: chefs(o) } : {}),
  }));
}

export function mountKds(app, db, broadcast = () => {}) {
  initKds(db);
  mountDemo(app, db, broadcast); // test mode only: a random order every 15 seconds

  app.get('/api/kds/orders', (_req, res) => res.json(kdsOrders(db)));
  app.get('/api/kds/done', (_req, res) => res.json(doneOrders(db)));
  app.get('/api/board', (_req, res) => res.json(boardOrders(db)));
  app.get('/api/kds/screens', (_req, res) => res.json(getScreens(db)));
  // { screens: [{id, name}], default: screen id, assign: { 'Category name': screen id } }
  app.put('/api/kds/screens', (req, res) => {
    const screens = setScreens(db, req.body);
    broadcast('kds.screens', screens);
    res.json(screens);
  });
  app.get('/api/kds/staff', (_req, res) => res.json(getStaff(db)));
  // [{ id?, name, colour? }] replaces the whole team
  app.put('/api/kds/staff', (req, res) => {
    const staff = setStaff(db, req.body);
    broadcast('kds.staff', staff);
    res.json(staff);
  });
  app.get('/api/kds/shift', (_req, res) => res.json(getShift(db)));
  // { screen, staff_ids: [] } who is working on that screen today
  app.put('/api/kds/shift', (req, res) => {
    const shift = setShift(db, req.body.screen, req.body.staff_ids);
    broadcast('kds.shift', shift);
    res.json(shift);
  });
  // { screen, staff_id } claim a ticket, or staff_id null to unassign
  app.post('/api/kds/orders/:id/claim', (req, res) => {
    const { order, statusChanged } = claimOrder(db, Number(req.params.id), req.body.screen, req.body.staff_id ?? null);
    if (!order) return res.status(404).json({ error: 'Not found' });
    if (statusChanged) broadcast('order.updated', order);
    broadcast('kds.lines', order);
    res.json(order);
  });
  app.get('/api/kds/stats', (_req, res) => res.json(prepStats(db)));

  // { line_ids?: number[] (all items if left out), done: boolean }
  app.post('/api/kds/orders/:id/lines', (req, res) => {
    const { order, statusChanged } = setLinesDone(db, Number(req.params.id), req.body.line_ids, req.body.done !== false);
    if (!order) return res.status(404).json({ error: 'Not found' });
    // order.updated keeps the till's order list in step; kds.lines carries the ticks
    if (statusChanged) broadcast('order.updated', order);
    broadcast('kds.lines', order);
    res.json(order);
  });
}
