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

test('1 sausage per full £10 in a single order; nothing carries over between orders', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  const o1 = buy(db, c.id, 6); // £9
  const o2 = buy(db, c.id, 6); // £9 again: £18 across two orders still earns nothing
  assert.deepEqual([o1.loyalty.earned, o2.loyalty.earned, o2.loyalty.sausages], [0, 0, 0]);
  const o3 = buy(db, c.id, 7); // £10.50
  assert.deepEqual([o3.loyalty.earned, o3.loyalty.sausages], [1, 1]);
  const o4 = buy(db, c.id, 20); // £30 = 3
  assert.deepEqual([o4.loyalty.earned, getCustomer(db, c.id).sausages], [3, 4]);
  const o5 = buy(db, c.id, 13); // £19.50 = 1, the £9.50 over doesn't carry
  assert.deepEqual([o5.loyalty.earned, getCustomer(db, c.id).sausages], [1, 5]);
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
  buy(db, c.id, 34); // £51 in one order → 5 sausages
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
  buy(db, c.id, 34);
  const r = buy(db, c.id, 4, { use_loyalty_reward: true, payment_method: 'split' });
  assert.equal(getCustomer(db, c.id).sausages, 0);
  compOrder(db, r.id, { reason: 'Long wait' });
  assert.equal(getCustomer(db, c.id).sausages, 5);
  assert.throws(() => buy(db, 999, 1), /Unknown loyalty member/);
});

test('sausages expire 3 months after they were earned; the reward uses the oldest first', async () => {
  const { sausageExpiry, sausageLedger } = await import('../server/db.js');
  assert.equal(sausageExpiry('2026-09-01T10:00:00.000Z'), '2026-12-01T10:00:00.000Z');
  assert.equal(sausageExpiry('2026-11-30T10:00:00.000Z'), '2027-02-28T10:00:00.000Z'); // no 30 Feb
  const paid = (at, pounds, extra = {}) => ({ status: 'collected', payment_method: 'cash', total_pence: pounds * 100, refunded_pence: 0, loyalty_sausages_used: 0, paid_at: at, created_at: at, ...extra });
  // 5 earned on 1 Sep have gone by 2 Dec
  assert.deepEqual(sausageLedger([paid('2026-09-01T10:00:00.000Z', 50)], new Date('2026-11-30T12:00:00Z')).sausages, 5);
  const gone = sausageLedger([paid('2026-09-01T10:00:00.000Z', 50)], new Date('2026-12-02T12:00:00Z'));
  assert.deepEqual([gone.sausages, gone.sausages_expired], [0, 5]);
  // 3 from Sep + 3 from Nov; on 2 Dec only the Nov ones are left, and the next to go are those 3 in Feb
  const mixed = sausageLedger([paid('2026-09-01T10:00:00.000Z', 30), paid('2026-11-01T10:00:00.000Z', 30)], new Date('2026-12-02T12:00:00Z'));
  assert.deepEqual([mixed.sausages, mixed.next_expiry], [3, { count: 3, at: '2027-02-01T10:00:00.000Z' }]);
  // Reward on 10 Nov uses the 3 old ones first, then 2 new: 1 left, from November
  const used = sausageLedger([paid('2026-09-01T10:00:00.000Z', 30), paid('2026-11-01T10:00:00.000Z', 30), paid('2026-11-10T10:00:00.000Z', 1, { loyalty_sausages_used: 5 })], new Date('2026-12-02T12:00:00Z'));
  assert.deepEqual([used.sausages, used.sausages_expired], [1, 0]);
});

test('an expired balance cannot claim the reward', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  buy(db, c.id, 34, {}); // £51 on 1 Dec 2026 → 5 sausages
  const later = new Date('2027-03-02T10:00:00Z');
  assert.equal(getCustomer(db, c.id, later).sausages, 0);
  assert.throws(() => createOrder(db, { customer_name: 'Dave', order_type: 'takeaway', payment_method: 'cash', customer_id: c.id, use_loyalty_reward: true, lines: [{ item_id: coke(db).id, quantity: 4 }] }, later), /0 of 5/);
});
