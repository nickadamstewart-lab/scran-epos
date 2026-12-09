import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, setOrderStatus, getOrder } from '../server/db.js';
import { createApp } from '../server/app.js';
import { initKds, kdsOrders, setLinesDone, prepStats, getScreens, setScreens, setStaff, getStaff, getShift, setShift, claimOrder, boardOrders, withDone } from '../server/kds.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); initKds(db); return db; }
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
// One kitchen item and one drink, neither needs options
const twoStation = (db, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'cash', ...extra,
  lines: [{ item_id: item(db, 'Hash Brown').id, quantity: 2 }, { item_id: item(db, 'Latte').id }] });

test('KDS lists open kitchen orders oldest first, never pending card or collected ones', () => {
  const db = fresh();
  const a = twoStation(db); const b = twoStation(db); const c = twoStation(db);
  createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: item(db, 'Coke').id }] }, new Date(), { awaitCard: true });
  setOrderStatus(db, c.id, 'collected');
  const list = kdsOrders(db);
  assert.deepEqual(list.map((o) => o.id), [a.id, b.id]);
  assert.equal(list[0].lines[0].station, 'kitchen');
  assert.equal(list[0].lines[0].done, false);
});

test('ticking items moves the order through preparing to ready, and unticking recalls it', () => {
  const db = fresh(); const o = twoStation(db);
  const [food, drink] = o.lines;
  let r = setLinesDone(db, o.id, [drink.id], true);
  assert.equal(r.order.status, 'preparing'); assert.equal(r.statusChanged, true);
  assert.deepEqual(r.order.lines.map((l) => l.done), [false, true]);
  r = setLinesDone(db, o.id, [food.id], true);
  assert.equal(r.order.status, 'ready');
  r = setLinesDone(db, o.id, [food.id], false);
  assert.equal(r.order.status, 'preparing');
  r = setLinesDone(db, o.id, null, true); // whole order
  assert.equal(r.order.status, 'ready');
});

test('items from another order or closed orders are refused', () => {
  const db = fresh(); const a = twoStation(db); const b = twoStation(db);
  assert.throws(() => setLinesDone(db, a.id, [b.lines[0].id], true), /not on this order/);
  setOrderStatus(db, a.id, 'collected');
  assert.throws(() => setLinesDone(db, a.id, null, true), /not open/);
});

test('prep stats measure new to ready', () => {
  const db = fresh();
  const t0 = new Date('2026-12-01T10:00:00Z');
  const o = twoStation(db, {}); // created now; override event times for a stable test
  db.prepare("UPDATE order_events SET at = ? WHERE order_id = ?").run(t0.toISOString(), o.id);
  db.prepare('UPDATE orders SET business_day = ? WHERE id = ?').run('2026-12-01', o.id);
  setLinesDone(db, o.id, null, true, new Date(t0.getTime() + 7.5 * 60000));
  const s = prepStats(db, '2026-12-01');
  assert.equal(s.completed, 1); assert.equal(s.avg_minutes, 7.5);
});

test('KDS API ticks items and broadcasts to the till and other screens', async () => {
  const db = openDb(':memory:'); importMenu(db, seed);
  const events = [];
  const server = createServer(createApp(db, (type, data) => events.push({ type, data })));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const o = (await call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash',
      lines: [{ item_id: item(db, 'Hash Brown').id }, { item_id: item(db, 'Latte').id }] })).body;
    assert.equal((await call('GET', '/api/kds/orders')).body.length, 1);
    events.length = 0;
    const r = await call('POST', `/api/kds/orders/${o.id}/lines`, { line_ids: o.lines.map((l) => l.id), done: true });
    assert.equal(r.status, 200); assert.equal(r.body.status, 'ready');
    assert.deepEqual(events.map((e) => e.type), ['order.updated', 'kds.lines']);
    assert.equal((await call('POST', '/api/kds/orders/9999/lines', { done: true })).status, 404);
    assert.equal((await call('POST', `/api/kds/orders/${o.id}/lines`, { line_ids: [9999], done: true })).status, 400);
    const stats = (await call('GET', '/api/kds/stats')).body;
    assert.equal(stats.completed, 1);
  } finally { server.close(); }
});

test('screens: drinks and desserts go to front of house, everything else to the kitchen', () => {
  const db = fresh();
  const cfg = getScreens(db);
  assert.deepEqual(cfg.screens.map((s) => s.id), ['kitchen', 'foh']);
  assert.equal(cfg.default, 'kitchen');
  const o = kdsOrders((twoStation(db), db))[0];
  assert.deepEqual(o.lines.map((l) => l.category), ['Extras & Sides', 'Hot Drinks']);
  assert.equal(cfg.assign['Hot Drinks'], 'foh');
  assert.equal(cfg.assign['Extras & Sides'], undefined);
});

test('screen assignments can be changed and are checked', () => {
  const db = fresh();
  const cfg = getScreens(db);
  const saved = setScreens(db, { ...cfg, assign: { ...cfg.assign, 'Cold Sandwiches': 'foh', 'Hot Drinks': 'kitchen' } });
  assert.equal(getScreens(db).assign['Cold Sandwiches'], 'foh');
  assert.equal(saved.assign['Hot Drinks'], undefined); // default screen isn't stored
  assert.throws(() => setScreens(db, { ...cfg, assign: { Desserts: 'bar' } }), /Unknown screen/);
  assert.throws(() => setScreens(db, { screens: [] }), /at least one/);
});

test('staff, shifts and claiming tickets', () => {
  const db = fresh();
  assert.deepEqual(getStaff(db).map((p) => p.name), ['Brendan', 'Nick', 'Eden', 'Casey', 'Bella']);
  const staff = setStaff(db, [{ name: 'Brendan' }, { name: 'Sarah', colour: '#d6457a' }]);
  assert.deepEqual(staff.map((p) => p.id), ['brendan', 'sarah']);
  assert.equal(staff[1].colour, '#d6457a');
  assert.ok(/^#/.test(staff[0].colour));
  assert.throws(() => setStaff(db, [{ name: ' ' }]), /needs a name/);

  assert.deepEqual(getShift(db), {});
  setShift(db, 'kitchen', ['brendan']);
  assert.deepEqual(setShift(db, 'foh', ['sarah']), { kitchen: ['brendan'], foh: ['sarah'] });
  assert.throws(() => setShift(db, 'kitchen', ['nobody']), /Unknown staff/);
  assert.throws(() => setShift(db, 'bar', []), /Unknown screen/);

  const o = twoStation(db);
  let r = claimOrder(db, o.id, 'kitchen', 'brendan');
  assert.equal(r.order.status, 'preparing'); assert.equal(r.statusChanged, true);
  assert.deepEqual(r.order.claims, { kitchen: 'brendan' });
  r = claimOrder(db, o.id, 'foh', 'sarah');
  assert.deepEqual(r.order.claims, { kitchen: 'brendan', foh: 'sarah' });
  r = claimOrder(db, o.id, 'kitchen', 'sarah'); // hand it over
  assert.equal(r.order.claims.kitchen, 'sarah');
  r = claimOrder(db, o.id, 'kitchen', null);
  assert.deepEqual(r.order.claims, { foh: 'sarah' });
  assert.deepEqual(kdsOrders(db)[0].claims, { foh: 'sarah' });
  assert.throws(() => claimOrder(db, o.id, 'kitchen', 'nobody'), /Unknown staff/);
});

test('customer board shows first names and progress only, never delivery orders', () => {
  const db = fresh();
  const a = twoStation(db, { customer_name: 'Alex Smith', table_ref: '4' });
  const b = twoStation(db);
  createOrder(db, { order_type: 'delivery', payment_method: 'cash', customer_name: 'Jo', customer_phone: '07700 900123', delivery_address: '1 High St',
    lines: [{ item_id: item(db, 'Latte').id }] });
  claimOrder(db, b.id, 'kitchen', getStaff(db)[0].id);
  setLinesDone(db, a.id, null, true);
  const board = boardOrders(db);
  assert.deepEqual(board.map((o) => [o.number, o.name, o.state]), [[1, 'Alex', 'ready'], [2, 'Sam', 'preparing']]);
  assert.deepEqual(Object.keys(board[0]).sort(), ['id', 'name', 'number', 'order_type', 'since', 'state']);
});

test('test mode demo orders are always valid orders', async () => {
  const { makeDemoOrder, createDemoRunner } = await import('../server/demo.js');
  const db = fresh();
  let seed = 7; const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 200; i++) {
    const input = makeDemoOrder(db, rand);
    const o = createOrder(db, input);
    assert.ok(o.customer_name && o.lines.length >= 1);
    if (o.order_type === 'delivery') assert.ok(o.delivery_address && o.customer_phone);
  }
  const events = [];
  const runner = createDemoRunner(db, (type, data) => events.push(type));
  assert.equal(runner.state.enabled, false);
  assert.ok(runner.tick()); assert.deepEqual(events, ['order.created']);
  runner.start(15); assert.deepEqual(runner.state, { enabled: true, every_seconds: 15 });
  runner.stop(); assert.equal(runner.state.enabled, false);
});

test('an amended item loses its tick and can be ticked again', () => {
  const db = fresh();
  const o = twoStation(db, { customer_name: 'Bea' });
  const [food] = o.lines;
  setLinesDone(db, o.id, [food.id], true, new Date(Date.now() - 60000));
  // what the till's amend records for a changed line
  const fake = { ...withDone(db, getOrder(db, o.id)), amendments: [{ id: 1, at: new Date(Date.now() - 30000).toISOString(), changes: [{ kind: 'changed', line_id: food.id, name: food.name }] }] };
  assert.equal(withDone(db, fake).lines[0].done, false);
  setLinesDone(db, o.id, [food.id], true);
  assert.equal(withDone(db, fake).lines[0].done, true);
});

test('test mode: demo orders start off, and every open order can be cleared', async () => {
  const { mountDemo, makeDemoOrder } = await import('../server/demo.js');
  const db = fresh();
  const routes = {};
  const app = { get: (p, h) => { routes[`GET ${p}`] = h; }, put: (p, h) => { routes[`PUT ${p}`] = h; }, post: (p, h) => { routes[`POST ${p}`] = h; } };
  const before = process.env.TEST_MODE; const every = process.env.DEMO_ORDERS_EVERY;
  process.env.TEST_MODE = '1'; delete process.env.DEMO_ORDERS_EVERY;
  try {
    const events = [];
    const runner = mountDemo(app, db, (t) => events.push(t));
    assert.equal(runner.state.enabled, false, 'no pretend orders until someone switches them on');
    const open = [createOrder(db, makeDemoOrder(db)), createOrder(db, makeDemoOrder(db))];
    const done = createOrder(db, makeDemoOrder(db)); setOrderStatus(db, done.id, 'collected');
    let out; routes['POST /api/demo/clear']({}, { json: (b) => { out = b; } });
    assert.equal(out.cleared, 2);
    for (const o of open) assert.equal(getOrder(db, o.id).status, 'cancelled');
    assert.equal(getOrder(db, done.id).status, 'collected');
    assert.deepEqual(events, ['order.updated', 'order.updated']);
  } finally {
    if (before === undefined) delete process.env.TEST_MODE; else process.env.TEST_MODE = before;
    if (every !== undefined) process.env.DEMO_ORDERS_EVERY = every;
  }
});
