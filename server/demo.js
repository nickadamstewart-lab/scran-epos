// Test mode demo orders: while the server runs with TEST_MODE=1, staff can switch on a random but realistic order
// every 15 seconds from the kitchen screen's settings (off at start-up unless DEMO_ORDERS_EVERY=seconds is set). Staff can then practise
// on the till, kitchen display and customer board. Never runs outside test mode.
import { getMenu, getSettings, getTables, createOrder, getOrder, setOrderStatus } from './db.js';
import { getStaff } from './kds.js';

const NAMES = ['Alex', 'Sam', 'Priya', 'Jo', 'Mo', 'Bea', 'Tom', 'Lou', 'Chris', 'Ella', 'Dan', 'Zara', 'Kai', 'Megan', 'Raj', 'Holly', 'Liam', 'Ruth'];
const NOTES = ['No butter', 'Well done', 'Extra crispy', 'No sauce', 'Cut in half', 'Allergy: no nuts', 'Brown sauce on the side'];
const STREETS = ['High Street', 'Mill Lane', 'Station Road', 'Church Street', 'Park View', 'Victoria Road'];
const MAX_OPEN = 15;            // don't bury the kitchen: pause while this many demo orders are waiting
const AUTO_COLLECT_MS = 5 * 60000; // ready demo orders clear themselves after 5 minutes

const pick = (list, rand) => list[Math.floor(rand() * list.length)];

/** A random order that passes all the till's rules (names, tables, required options, deliveries switch). */
export function makeDemoOrder(db, rand = Math.random) {
  const items = getMenu(db).categories.flatMap((c) => c.items).filter((i) => !i.sold_out);
  if (!items.length) return null;
  const types = ['takeaway', 'takeaway', 'eat_in', 'eat_in', 'collection'];
  if (getSettings(db).deliveries_enabled) types.push('delivery');
  const order_type = pick(types, rand);
  const tables = getTables(db);
  const staff = getStaff(db);

  const lines = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => {
    const item = pick(items, rand);
    const modifier_ids = [];
    for (const g of item.modifier_groups) {
      // Required choices first (the default if there is one), sometimes an optional extra
      const opts = [...g.modifiers].sort((a, b) => Number(b.is_default) - Number(a.is_default));
      let chosen = [];
      if (g.min_select) {
        const extra = g.max_select > g.min_select && rand() < 0.25 ? 1 : 0;
        chosen = opts.slice(0, Math.min(g.max_select, g.min_select + extra));
      } else if (g.max_select > 0 && opts.length && rand() < 0.25) chosen = [pick(opts, rand)];
      modifier_ids.push(...chosen.map((m) => m.id));
    }
    return { item_id: item.id, quantity: rand() < 0.8 ? 1 : 2, modifier_ids, notes: rand() < 0.15 ? pick(NOTES, rand) : undefined };
  });

  const input = {
    order_type,
    payment_method: 'cash',
    customer_name: pick(NAMES, rand),
    lines,
    taken_by: staff.length ? pick(staff, rand).id : undefined,
  };
  if (order_type === 'eat_in' && tables.length) input.table_ref = pick(tables, rand).label;
  if (order_type === 'delivery') {
    input.customer_phone = `07700 900${String(Math.floor(rand() * 1000)).padStart(3, '0')}`; // Ofcom's drama range
    input.delivery_address = `${1 + Math.floor(rand() * 80)} ${pick(STREETS, rand)}`;
  }
  return input;
}

export function createDemoRunner(db, broadcast, { everySeconds = 15, now = () => new Date() } = {}) {
  const demoIds = new Set();
  let timer = null;
  let every = everySeconds;

  function tick() {
    // Tidy up: ready demo orders nobody collected
    for (const id of demoIds) {
      const o = getOrder(db, id);
      if (!o || ['collected', 'cancelled'].includes(o.status)) { demoIds.delete(id); continue; }
      if (o.status === 'ready' && now() - new Date(o.updated_at) > AUTO_COLLECT_MS) {
        broadcast('order.updated', setOrderStatus(db, id, 'collected', now()));
        demoIds.delete(id);
      }
    }
    const waiting = [...demoIds].filter((id) => ['new', 'preparing'].includes(getOrder(db, id)?.status)).length;
    if (waiting >= MAX_OPEN) return null;
    try {
      const input = makeDemoOrder(db);
      if (!input) return null;
      const order = createOrder(db, input, now());
      demoIds.add(order.id);
      broadcast('order.created', order);
      return order;
    } catch (err) {
      console.warn('Demo order skipped:', err.message); // e.g. an item just sold out
      return null;
    }
  }

  const runner = {
    tick,
    get state() { return { enabled: !!timer, every_seconds: every }; },
    start(seconds = every) {
      every = Math.max(5, Math.min(600, Number(seconds) || 15));
      clearInterval(timer);
      timer = setInterval(tick, every * 1000);
      timer.unref?.();
      return runner.state;
    },
    stop() { clearInterval(timer); timer = null; return runner.state; },
  };
  return runner;
}

/** Wire up the demo runner and its on/off switch (GET/PUT /api/demo). Only in test mode. */
export function mountDemo(app, db, broadcast) {
  if (process.env.TEST_MODE !== '1') {
    app.get('/api/demo', (_req, res) => res.json({ available: false, enabled: false }));
    return null;
  }
  // Off at start-up: Nick is testing real orders now, and pretend ones every 15 seconds bury them
  const every = Number(process.env.DEMO_ORDERS_EVERY ?? 0);
  const runner = createDemoRunner(db, broadcast, { everySeconds: every || 15 });
  if (every > 0) { runner.start(every); console.log(`Test mode: a demo order every ${every} seconds`); }
  app.get('/api/demo', (_req, res) => res.json({ available: true, ...runner.state }));
  // { enabled: boolean, every_seconds?: number }
  app.put('/api/demo', (req, res) => {
    const state = req.body?.enabled === false ? runner.stop() : runner.start(req.body?.every_seconds);
    broadcast('demo.updated', state);
    res.json({ available: true, ...state });
  });
  // Clear every open order off the till and kitchen screens (marked cancelled, so they stay in the history)
  app.post('/api/demo/clear', (_req, res) => {
    const open = db.prepare(`SELECT id FROM orders WHERE status IN ('pending_payment', 'scheduled', 'new', 'preparing', 'ready')`).all();
    // quiet: the kitchen screen takes them off without a STOP notice or announcement for each one
    for (const { id } of open) broadcast('order.updated', { ...setOrderStatus(db, id, 'cancelled'), quiet: true });
    res.json({ cleared: open.length });
  });
  return runner;
}
