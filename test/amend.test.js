import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, amendOrder, recordPayment, setOrderStatus, getOrder, popularItems, createCustomer, getCustomer } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const order = (db, lines, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'cash',
  lines: lines.map(([name, quantity]) => ({ item_id: item(db, name).id, quantity })), ...extra });

test('add, remove and change lines; removed lines are kept and the bill is re-priced', () => {
  const db = fresh();
  const o = order(db, [['Coke', 2], ['Bottled Water', 1]]); // £3 + £1.50
  const [coke, water] = o.lines;
  const a = amendOrder(db, o.id, { remove: [water.id], change: [{ line_id: coke.id, quantity: 3, notes: 'no ice' }], add: [{ item_id: item(db, 'Diet Coke').id, quantity: 1 }], by: 'nick' });
  assert.equal(a.lines.length, 3);
  assert.ok(a.lines.find((l) => l.id === water.id).removed_at);
  assert.equal(a.lines.find((l) => l.id === coke.id).quantity, 3); // same line id
  assert.equal(a.total_pence, 450 + item(db, 'Diet Coke').price_pence);
  assert.equal(a.remaining_pence, a.total_pence - 450); // paid £4.50 at the till, the rest is owed
  const ch = a.amendments[0];
  assert.equal(ch.by, 'nick');
  assert.deepEqual(ch.changes.map((c) => c.kind).sort(), ['added', 'changed', 'removed']);
  assert.deepEqual(ch.changes.find((c) => c.kind === 'changed'), { kind: 'changed', line_id: coke.id, name: 'Coke', quantity: 3, before: '2x Coke', after: '3x Coke ("no ice")' });
  assert.equal(ch.changes.find((c) => c.kind === 'removed').before, '1x Bottled Water');
  assert.equal(a.last_amended_at, ch.at);
});

test('the extra can be paid while the order stays in the kitchen; a cheaper bill shows a refund due', () => {
  const db = fresh();
  const o = order(db, [['Coke', 1]]); // £1.50 paid
  const up = amendOrder(db, o.id, { add: [{ item_id: item(db, 'Coke').id, quantity: 1 }] });
  assert.deepEqual([up.status, up.remaining_pence, up.refund_due_pence], ['new', 150, 0]);
  const paid = recordPayment(db, o.id, { method: 'card' });
  assert.deepEqual([paid.order.status, paid.order.remaining_pence, paid.order.payment_method, paid.released], ['new', 0, 'split', false]);
  const down = amendOrder(db, o.id, { remove: [up.lines[1].id] });
  assert.deepEqual([down.total_pence, down.remaining_pence, down.refund_due_pence], [150, 0, 150]);
});

test('rules: only orders in the kitchen, at least one item left, something must change', () => {
  const db = fresh();
  const o = order(db, [['Coke', 1]]);
  assert.throws(() => amendOrder(db, o.id, { remove: [o.lines[0].id] }), /at least one item/);
  assert.throws(() => amendOrder(db, o.id, { change: [{ line_id: o.lines[0].id, quantity: 1 }] }), /Nothing has changed/);
  assert.throws(() => amendOrder(db, o.id, { remove: [99999] }), /not on this order/);
  setOrderStatus(db, o.id, 'collected');
  assert.throws(() => amendOrder(db, o.id, { notes: 'x' }), /Only orders in the kitchen/);
});

test('adding to a ready order sends it back to preparing; order notes are logged', () => {
  const db = fresh();
  const o = order(db, [['Coke', 1]]);
  setOrderStatus(db, o.id, 'ready');
  const n = amendOrder(db, o.id, { notes: 'Birthday' });
  assert.deepEqual([n.status, n.amendments[0].changes], ['ready', [{ kind: 'note', before: '', after: 'Birthday' }]]);
  const a = amendOrder(db, o.id, { add: [{ item_id: item(db, 'Coke').id }] });
  assert.equal(a.status, 'preparing');
});

test('discounts are re-applied, and removed lines leave popular items', () => {
  const db = fresh();
  const o = order(db, [['Coke', 4], ['Bottled Water', 2]], { discount: { kind: 'percent', value: 10, reason: 'Staff' } });
  const a = amendOrder(db, o.id, { remove: [o.lines[0].id] });
  assert.deepEqual([a.subtotal_pence, a.discount_pence, a.total_pence], [300, 30, 270]);
  assert.deepEqual(popularItems(db).map((p) => p.item_id), [item(db, 'Bottled Water').id]);
});

test('loyalty follows the amended total', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  const o = order(db, [['Coke', 7]], { customer_id: c.id }); // £10.50 = 1
  assert.equal(getCustomer(db, c.id).sausages, 1);
  amendOrder(db, o.id, { change: [{ line_id: o.lines[0].id, quantity: 14 }] }); // £21 = 2
  assert.equal(getCustomer(db, c.id).sausages, 2);
});

test('over the API: amend, then pay the extra on the card reader without resending to the kitchen', async () => {
  const { createServer } = await import('node:http');
  const { createApp } = await import('../server/app.js');
  const { createCardReader } = await import('../server/square.js');
  const db = fresh();
  const events = [];
  const server = createServer(createApp(db, (type, data) => events.push({ type, data }), createCardReader({ SQUARE_MODE: 'simulate', SIMULATE_DELAY_MS: '0' })));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => { const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  const { body: o } = await call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: item(db, 'Coke').id }] });
  events.length = 0;
  const { body: a } = await call('POST', `/api/orders/${o.id}/amend`, { add: [{ item_id: item(db, 'Coke').id }], by: 'nobody' });
  assert.match(a.error, /Unknown staff/);
  const { status, body: am } = await call('POST', `/api/orders/${o.id}/amend`, { add: [{ item_id: item(db, 'Coke').id }] });
  assert.deepEqual([status, am.remaining_pence], [200, 150]);
  assert.deepEqual(events.map((e) => e.type), ['order.updated']);
  await call('POST', `/api/orders/${o.id}/card`);
  const { body: polled } = await call('GET', `/api/orders/${o.id}/card`);
  assert.deepEqual([polled.order.status, polled.order.remaining_pence, polled.order.payments.length], ['new', 0, 2]);
  assert.ok(!events.some((e) => e.type === 'order.created'));
  server.close();
});
