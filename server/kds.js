// Kitchen display (KDS) support: per-item "done" ticks and prep-time stats.
// Kept separate from db.js/app.js so the till and the KDS can change independently.
import { getOrder, listOrders, setOrderStatus, londonDay, OrderError } from './db.js';

// Orders the kitchen cares about. pending_payment, collected and cancelled never show.
export const KDS_STATUSES = ['new', 'preparing', 'ready'];

export function initKds(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS kds_line_done (
    line_id INTEGER PRIMARY KEY REFERENCES order_lines(id),
    done_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kds_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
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

/** Adds each line's menu category name, so screens can filter by category. */
function withCategory(db, order) {
  const cats = new Map(db.prepare(`SELECT l.id, c.name FROM order_lines l JOIN items i ON i.id = l.item_id
    JOIN categories c ON c.id = i.category_id WHERE l.order_id = ?`).all(order.id).map((r) => [r.id, r.name]));
  return { ...order, lines: order.lines.map((l) => ({ ...l, category: cats.get(l.id) ?? null })) };
}

/** Adds `done` (true/false) to every line of an order. */
export function withDone(db, order) {
  if (!order) return order;
  const done = new Set(db.prepare(`SELECT d.line_id FROM kds_line_done d JOIN order_lines l ON l.id = d.line_id WHERE l.order_id = ?`)
    .all(order.id).map((r) => r.line_id));
  return withCategory(db, { ...order, lines: order.lines.map((l) => ({ ...l, done: done.has(l.id) })) });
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
  const ids = lineIds == null ? [...own] : lineIds.map(Number);
  if (ids.some((id) => !own.has(id))) throw new OrderError('Item is not on this order');

  const ts = now.toISOString();
  const ins = db.prepare('INSERT OR IGNORE INTO kds_line_done (line_id, done_at) VALUES (?, ?)');
  const del = db.prepare('DELETE FROM kds_line_done WHERE line_id = ?');
  for (const id of ids) done ? ins.run(id, ts) : del.run(id);

  const after = withDone(db, order);
  const all = after.lines.every((l) => l.done);
  const any = after.lines.some((l) => l.done);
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

export function mountKds(app, db, broadcast = () => {}) {
  initKds(db);

  app.get('/api/kds/orders', (_req, res) => res.json(kdsOrders(db)));
  app.get('/api/kds/screens', (_req, res) => res.json(getScreens(db)));
  // { screens: [{id, name}], default: screen id, assign: { 'Category name': screen id } }
  app.put('/api/kds/screens', (req, res) => {
    const screens = setScreens(db, req.body);
    broadcast('kds.screens', screens);
    res.json(screens);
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
