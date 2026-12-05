import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, recordPayment, planRefund, recordRefunds } from '../server/db.js';
import { cashStatus, openTill, addMovement, removeMovement, closeTill, listCashups, countTotal, DEFAULT_FLOAT_PENCE, DEFAULT_FLOAT_MAKEUP, getFloatMakeup, setFloatMakeup } from '../server/cashup.js';
import { createApp } from '../server/app.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const coke = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke'); // £1.50
const t = (h, m = 0) => new Date(Date.UTC(2026, 11, 1, h, m));
const order = (db, n, method, at) => createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: method, lines: [{ item_id: coke(db).id, quantity: n }] }, at);

test('expected cash = float + cash sales - cash refunds + paid in - paid out', () => {
  const db = fresh();
  openTill(db, { float_pence: 10000, by: 'nick' }, t(8));
  const a = order(db, 4, 'cash', t(9)); // £6 cash
  order(db, 2, 'cash', t(10)); // £3 cash
  const c = order(db, 2, 'split', t(11));
  recordPayment(db, c.id, { method: 'card', amount_pence: 300, card_payment_id: 'p1' }, t(11)); // £3 card
  const { plan } = planRefund(db, a.id, { amount_pence: 150, reason: 'Spilt' });
  recordRefunds(db, a.id, plan.map((s) => ({ ...s, how: 'cash' })), { reason: 'Spilt' }, t(12)); // £1.50 back from the drawer
  addMovement(db, { kind: 'paid_out', amount_pence: 250, reason: 'Milk', by: 'nick' }, t(13));
  addMovement(db, { kind: 'paid_in', amount_pence: 500, reason: 'Change from the bank' }, t(13));
  assert.throws(() => addMovement(db, { kind: 'paid_out', amount_pence: 100 }, t(13)), /what the money was for/);
  const s = cashStatus(db, t(17)).open;
  assert.equal(s.float_confirmed, true);
  assert.deepEqual([s.cash_sales.pence, s.cash_sales.count, s.card_sales.pence, s.cash_refunds.pence, s.paid_in_pence, s.paid_out_pence], [900, 2, 300, 150, 500, 250]);
  assert.equal(s.expected_cash_pence, 10000 + 900 - 150 + 500 - 250);
});

test('closing counts the drawer, records over/short, and carries the float to tomorrow', () => {
  const db = fresh();
  openTill(db, { float_pence: 10000 }, t(8));
  order(db, 4, 'cash', t(9)); // £6
  const counts = { 5000: 1, 2000: 2, 1000: 1, 500: 1, 50: 1 }; // £105.50, 50p short
  assert.equal(countTotal(counts), 10550);
  assert.throws(() => countTotal({ 300: 1 }), /isn't a UK note/);
  assert.throws(() => closeTill(db, { counts, next_float_pence: 20000 }, t(17)), /only £105.50/);
  const z = closeTill(db, { counts, next_float_pence: 10000, card_machine_pence: 0, by: 'nick', notes: 'Quiet day' }, t(17));
  assert.deepEqual([z.z_number, z.expected_pence, z.counted_pence, z.variance_pence, z.banked_pence, z.next_float_pence], [1, 10600, 10550, -50, 550, 10000]);
  assert.equal(z.summary.sales.net_pence, 600);
  assert.equal(z.summary.card_variance_pence, 0);
  // Next day: nothing open, float carried; the first cash sale opens the till by itself
  const next = cashStatus(db, t(20));
  assert.equal(next.open, null);
  assert.equal(next.carried_float_pence, 10000);
  order(db, 2, 'cash', t(21));
  addMovement(db, { kind: 'paid_out', amount_pence: 100, reason: 'Bin bags' }, t(21));
  const s = cashStatus(db, t(22)).open;
  assert.deepEqual([s.z_number, s.float_pence, s.float_confirmed, s.cash_sales.pence, s.expected_cash_pence], [2, 10000, false, 300, 10200]);
  // Sales before the first cash up don't count twice
  assert.equal(listCashups(db).length, 1);
});

test('a counted float that differs from what was left is used, and closed days are locked', () => {
  const db = fresh();
  const s0 = cashStatus(db, t(8));
  assert.equal(s0.carried_float_pence, DEFAULT_FLOAT_PENCE);
  const st = openTill(db, { counts: { 2000: 4, 1000: 1 } }, t(8)); // £90 actually there
  assert.deepEqual([st.open.float_pence, st.open.float_carried_pence], [9000, DEFAULT_FLOAT_PENCE]);
  const m = addMovement(db, { kind: 'paid_out', amount_pence: 100, reason: 'Milk' }, t(9)).open.movements[0];
  closeTill(db, { counted_pence: 8900, next_float_pence: 8900 }, t(17));
  assert.throws(() => removeMovement(db, m.id, t(18)), /cashed up already/);
});

test('cash up over the API', async () => {
  const db = fresh();
  const events = [];
  const app = createApp(db, (type) => events.push(type));
  const server = createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  try {
    let [st, out] = await call('/api/cash/open', { float_pence: 5000 });
    assert.equal(st, 200); assert.equal(out.open.float_pence, 5000);
    [st, out] = await call('/api/cash/movements', { kind: 'paid_out', amount_pence: 0, reason: 'x' });
    assert.equal(st, 400);
    [st, out] = await call('/api/cash/close', { counts: { 2000: 2, 1000: 1 }, next_float_pence: 4000 });
    assert.equal(st, 200); assert.deepEqual([out.variance_pence, out.banked_pence], [0, 1000]);
    [st, out] = await call('/api/cashups');
    assert.equal(out.length, 1);
    [st, out] = await call('/api/cash');
    assert.equal(out.carried_float_pence, 4000);
    assert.ok(events.includes('cash.updated'));
  } finally { server.close(); }
});

test('the float for tomorrow is left coin by coin, from a usual layout that can be changed', () => {
  const db = fresh();
  assert.equal(countTotal(DEFAULT_FLOAT_MAKEUP), DEFAULT_FLOAT_PENCE);
  // Fewer 50p's, more £1's: still £100
  const usual = setFloatMakeup(db, { ...DEFAULT_FLOAT_MAKEUP, 50: 10, 100: 25, 2: 0 });
  assert.equal(usual[2], undefined);
  assert.deepEqual(getFloatMakeup(db), usual);
  assert.equal(cashStatus(db, t(8)).carried_float_pence, countTotal(usual));
  assert.deepEqual(cashStatus(db, t(8)).float_makeup, usual);
  assert.throws(() => setFloatMakeup(db, {}), /at least one/);
  openTill(db, { counts: usual }, t(8));
  order(db, 4, 'cash', t(9)); // £6 in coins: a £5 note and a £1
  const counts = { ...usual, 500: usual[500] + 1, 100: usual[100] + 1 };
  // Can't leave more £1's than were counted
  assert.throws(() => closeTill(db, { counts, float_counts: { ...usual, 100: 99 } }, t(17)), /You counted 26 × £1, so you can't leave 99/);
  const z = closeTill(db, { counts }, t(17)); // leaves the usual float
  assert.deepEqual([z.variance_pence, z.next_float_pence, z.banked_pence], [0, countTotal(usual), 600]);
  assert.deepEqual(z.next_float_counts, usual);
  assert.deepEqual(z.summary.bank_counts, { 100: 1, 500: 1 });
  // Next morning the float to check is what was left, coin by coin
  assert.deepEqual(cashStatus(db, t(20)).carried_float_counts, usual);
});
