import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, voidOrder, compOrder, recordPayment, dayReport, createCustomer, updateCustomer, getCustomer, searchCustomers, normalisePhone } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const coke = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke'); // £1.50
const DAY = new Date('2026-12-01T10:00:00Z');
const buy = (db, customer_id, n, extra = {}) => createOrder(db, { customer_name: 'Dave', order_type: 'takeaway', payment_method: 'cash', customer_id, lines: [{ item_id: coke(db).id, quantity: n }], ...extra }, DAY);

test('members need a name and a UK phone; email is optional; phone is unique', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave Jones', phone: '+44 7700 900123', email: 'Dave@Example.com', marketing_ok: true });
  assert.deepEqual([c.phone, c.email, c.marketing_ok, c.sausages], ['07700900123', 'dave@example.com', true, 0]);
  assert.throws(() => createCustomer(db, { name: 'Other', phone: '07700 900123' }), /already belongs to Dave Jones/);
  assert.throws(() => createCustomer(db, { name: 'X', phone: '123' }), /UK phone/);
  assert.throws(() => createCustomer(db, { name: 'X', phone: '07700900124', email: 'nope' }), /email/);
  assert.equal(createCustomer(db, { name: 'Jo', phone: '07700900999' }).email, null);
  assert.equal(normalisePhone('447700900123'), '07700900123');
  assert.equal(updateCustomer(db, c.id, { email: '' }).email, null);
});

test('search finds members by phone, name or email', () => {
  const db = fresh();
  createCustomer(db, { name: 'Dave Jones', phone: '07700 900123', email: 'dave@example.com' });
  createCustomer(db, { name: 'Sue Smith', phone: '07811 222333' });
  assert.deepEqual(searchCustomers(db, '0123').map((c) => c.name), ['Dave Jones']);
  assert.deepEqual(searchCustomers(db, '07811 222').map((c) => c.name), ['Sue Smith']);
  assert.deepEqual(searchCustomers(db, 'smi').map((c) => c.name), ['Sue Smith']);
  assert.deepEqual(searchCustomers(db, 'example').map((c) => c.name), ['Dave Jones']);
  assert.deepEqual(searchCustomers(db, 'x'), []);
});

test('1 sausage for each single order of £10 or more; spend does not add up across orders', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  const o1 = buy(db, c.id, 6); // £9
  const o2 = buy(db, c.id, 6); // £9 again: still nothing, £18 in total doesn't count
  assert.deepEqual([o1.loyalty.earned, o2.loyalty.earned, o2.loyalty.sausages], [0, 0, 0]);
  const o3 = buy(db, c.id, 7); // £10.50
  assert.deepEqual([o3.loyalty.earned, o3.loyalty.sausages], [1, 1]);
  const o4 = buy(db, c.id, 20); // £30 is still 1 sausage
  assert.deepEqual([o4.loyalty.earned, getCustomer(db, c.id).sausages], [1, 2]);
  const exact = buy(db, c.id, 8, { discount: { kind: 'amount', value: 200, reason: 'Staff' } }); // £12 - £2 = exactly £10
  assert.equal(exact.loyalty.earned, 1);
  const under = buy(db, c.id, 7, { discount: { kind: 'amount', value: 100, reason: 'Staff' } }); // £10.50 - £1 = £9.50
  assert.equal(under.loyalty.earned, 0);
});

test('unpaid, split-in-progress and voided orders earn nothing', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  const split = buy(db, c.id, 8, { payment_method: 'split' });
  assert.equal(getCustomer(db, c.id).sausages, 0);
  recordPayment(db, split.id, { method: 'cash' });
  assert.equal(getCustomer(db, c.id).sausages, 1);
  voidOrder(db, split.id, { reason: 'Wrong order' });
  assert.equal(getCustomer(db, c.id).sausages, 0);
  buy(db, c.id, 8, { payment_method: 'unpaid' });
  assert.equal(getCustomer(db, c.id).sausages, 0);
});

test('5 sausages gives £5 off, uses them up, and a void gives them back', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  assert.throws(() => buy(db, c.id, 1, { use_loyalty_reward: true }), /0 of 5 sausages/);
  for (let i = 0; i < 5; i++) buy(db, c.id, 7); // five £10.50 orders → 5 sausages
  assert.equal(getCustomer(db, c.id).reward_ready, true);
  const r = buy(db, c.id, 4, { use_loyalty_reward: true }); // £6 - £5 = £1
  assert.deepEqual([r.subtotal_pence, r.loyalty_reward_pence, r.total_pence, r.loyalty.used, r.loyalty.sausages], [600, 500, 100, 5, 0]);
  assert.equal(dayReport(db, '2026-12-01').loyalty_rewards.pence, 500);
  voidOrder(db, r.id, { reason: 'Wrong order' });
  assert.equal(getCustomer(db, c.id).sausages, 5);
  const small = buy(db, c.id, 2, { use_loyalty_reward: true, discount: { kind: 'amount', value: 100, reason: 'Staff' } }); // £3 - £1 = £2 left, reward capped at £2
  assert.deepEqual([small.loyalty_reward_pence, small.total_pence], [200, 0]);
});

test('comping a bill hands back any loyalty reward it used', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  for (let i = 0; i < 5; i++) buy(db, c.id, 7);
  const r = buy(db, c.id, 4, { use_loyalty_reward: true, payment_method: 'split' });
  assert.equal(getCustomer(db, c.id).sausages, 0);
  compOrder(db, r.id, { reason: 'Long wait' });
  assert.equal(getCustomer(db, c.id).sausages, 5);
  assert.throws(() => buy(db, 999, 1), /Unknown loyalty member/);
});
