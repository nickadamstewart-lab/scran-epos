import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, recordPayment, compOrder, voidOrder, dayReport, getOrder, markCardPaid } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const DAY = new Date('2026-12-01T10:00:00Z');
const cokes = (db, n, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: item(db, 'Coke').id, quantity: n }], ...extra }, DAY);

test('percentage and amount discounts come off the total and need a reason', () => {
  const db = fresh();
  const pct = cokes(db, 4, { discount: { kind: 'percent', value: 10, reason: 'Staff' } }); // 600 - 60
  assert.deepEqual([pct.subtotal_pence, pct.discount_pence, pct.total_pence, pct.discount_reason], [600, 60, 540, 'Staff']);
  assert.equal(pct.payments[0].amount_pence, 540);
  const amt = cokes(db, 2, { discount: { kind: 'amount', value: 50, reason: 'Loyalty card' } });
  assert.equal(amt.total_pence, 250);
  assert.throws(() => cokes(db, 1, { discount: { kind: 'percent', value: 10 } }), /why the discount/);
  assert.throws(() => cokes(db, 1, { discount: { kind: 'amount', value: 500, reason: 'x' } }), /more than the bill/);
  assert.throws(() => cokes(db, 1, { discount: { kind: 'percent', value: 150, reason: 'x' } }), /1 to 100/);
});

test('comp at checkout makes the bill free and records why', () => {
  const db = fresh();
  assert.throws(() => cokes(db, 2, { payment_method: 'comp' }), /why the bill is comped/);
  const o = cokes(db, 2, { payment_method: 'comp', discount: { reason: 'Cold food complaint' } });
  assert.deepEqual([o.total_pence, o.discount_kind, o.status, o.payments.length], [0, 'comp', 'new', 0]);
});

test('custom open-price items', () => {
  const db = fresh();
  const o = createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'cash', lines: [{ custom_name: 'Birthday cake slice', custom_price_pence: 350, quantity: 2 }] }, DAY);
  assert.equal(o.total_pence, 700); assert.equal(o.lines[0].name, 'Birthday cake slice'); assert.equal(o.lines[0].item_id, null);
  assert.throws(() => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'cash', lines: [{ custom_name: 'x', custom_price_pence: -1 }] }), /Bad price/);
});

test('split bill: several payments, released to the kitchen when fully paid', () => {
  const db = fresh();
  const o = cokes(db, 4, { payment_method: 'split' }); // 600
  assert.equal(o.status, 'pending_payment');
  let r = recordPayment(db, o.id, { method: 'cash', amount_pence: 200, cash_tendered_pence: 500 });
  assert.deepEqual([r.released, r.order.remaining_pence], [false, 400]);
  assert.throws(() => recordPayment(db, o.id, { method: 'card', amount_pence: 500 }), /Only 4.00 is left/);
  r = recordPayment(db, o.id, { method: 'card', amount_pence: 150 });
  r = markCardPaid(db, o.id, 'sq_pay_1', new Date(), 250); // card reader part
  assert.equal(r.changed, true);
  const done = getOrder(db, o.id);
  assert.deepEqual([done.status, done.payment_method, done.remaining_pence, done.payments.length], ['new', 'split', 0, 3]);
  assert.throws(() => recordPayment(db, o.id, { method: 'cash', amount_pence: 1 }), /not waiting/);
});

test('comp a pending bill, but not one that has been paid', () => {
  const db = fresh();
  const a = cokes(db, 1, { payment_method: 'split' });
  assert.equal(compOrder(db, a.id, { reason: 'Owner', by: 'nick' }).total_pence, 0);
  const b = cokes(db, 2, { payment_method: 'split' });
  recordPayment(db, b.id, { method: 'cash', amount_pence: 100 });
  assert.throws(() => compOrder(db, b.id, { reason: 'x' }), /Only unpaid/);
});

test('void needs a reason and reports the refund due', () => {
  const db = fresh();
  const o = cokes(db, 2);
  assert.throws(() => voidOrder(db, o.id, {}), /why the bill is voided/);
  const v = voidOrder(db, o.id, { reason: 'Wrong order', by: 'casey' });
  assert.deepEqual([v.status, v.void_reason, v.voided_by, v.refund_due_pence, v.refund_by_method.cash], ['cancelled', 'Wrong order', 'casey', 300, 300]);
  assert.throws(() => voidOrder(db, o.id, { reason: 'again' }), /already void/);
});

test('end of day report adds it all up', () => {
  const db = fresh();
  cokes(db, 2);                                                                  // 300 cash
  createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: item(db, 'Coke').id }] }, DAY); // 150 card
  cokes(db, 4, { discount: { kind: 'percent', value: 50, reason: 'Staff' } });   // 600 -> 300 cash
  cokes(db, 1, { payment_method: 'comp', discount: { reason: 'Complaint' } });   // 150 comp
  const v = cokes(db, 2); voidOrder(db, v.id, { reason: 'Mistake' });              // void 300, refund cash 300
  const r = dayReport(db, '2026-12-01');
  assert.equal(r.orders, 4);
  assert.equal(r.gross_pence, 300 + 150 + 600 + 150);
  assert.deepEqual(r.discounts, { count: 1, pence: 300 });
  assert.deepEqual(r.comps, { count: 1, pence: 150 });
  assert.equal(r.net_pence, 750);
  assert.deepEqual(r.takings_pence, { cash: 600, card: 150 });
  assert.deepEqual(r.voids, { count: 1, pence: 300, refunded_pence: { cash: 300 } });
  assert.equal(r.by_type.takeaway.orders, 3);
});
