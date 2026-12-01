import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, recordPayment, planRefund, recordRefunds, listTransactions, dayReport, createCustomer, getCustomer, voidOrder } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createCardReader } from '../server/square.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const coke = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke'); // £1.50
const AT = new Date('2026-12-01T12:00:00Z');
const cash = (db, n, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: coke(db).id, quantity: n }], ...extra }, AT);
const refund = (db, id, body) => { const { plan } = planRefund(db, id, { reason: 'Wrong order', ...body }); return recordRefunds(db, id, plan.map((s) => ({ ...s, how: s.payment.method === 'cash' ? 'cash' : 'card_machine' })), { reason: 'Wrong order', ...body }, AT); };

test('part and full refunds, never more than was paid, and a reason is needed', () => {
  const db = fresh();
  const o = cash(db, 4); // £6
  assert.throws(() => planRefund(db, o.id, { amount_pence: 100 }), /why/);
  const part = refund(db, o.id, { amount_pence: 150 });
  assert.deepEqual([part.refunded_pence, part.refundable_pence, part.refunds.length, part.payments[0].refundable_pence], [150, 450, 1, 450]);
  assert.throws(() => planRefund(db, o.id, { amount_pence: 500, reason: 'x' }), /Only 4.50/);
  const rest = refund(db, o.id, {}); // the rest
  assert.equal(rest.refundable_pence, 0);
  assert.throws(() => planRefund(db, o.id, { reason: 'x' }), /Nothing left/);
});

test('split bills refund from the most recent payment first, or a chosen payment', () => {
  const db = fresh();
  const o = cash(db, 4, { payment_method: 'split' });
  recordPayment(db, o.id, { method: 'cash', amount_pence: 200 }, AT);
  recordPayment(db, o.id, { method: 'card', amount_pence: 400, card_payment_id: 'pay-1' }, AT);
  const { plan } = planRefund(db, o.id, { amount_pence: 500, reason: 'x' });
  assert.deepEqual(plan.map((s) => [s.payment.method, s.amount_pence]), [['card', 400], ['cash', 100]]);
  const cashFirst = planRefund(db, o.id, { amount_pence: 150, payment_id: plan[1].payment.id, reason: 'x' }).plan;
  assert.deepEqual(cashFirst.map((s) => [s.payment.method, s.amount_pence]), [['cash', 150]]);
});

test('refunds show in transactions and the end of day, and take back loyalty sausages', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  const o = cash(db, 14, { customer_id: c.id }); // £21 = 2 sausages
  assert.equal(getCustomer(db, c.id).sausages, 2);
  refund(db, o.id, { amount_pence: 300 }); // £18 left = 1 sausage
  assert.equal(getCustomer(db, c.id).sausages, 1);
  const t = listTransactions(db, { day: '2026-12-01' });
  assert.deepEqual(t.map((x) => [x.type, x.amount_pence]).sort(), [['payment', 2100], ['refund', -300]]);
  assert.equal(listTransactions(db, { day: '2026-12-01', q: 'nobody' }).length, 0);
  assert.equal(listTransactions(db, { day: '2026-12-01', q: '#' + o.number }).length, 2);
  const r = dayReport(db, '2026-12-01');
  assert.deepEqual([r.refunds.count, r.refunds.pence, r.refunds.by_method.cash], [1, 300, 300]);
});

test('voiding a paid order says what is still to refund; refunding it clears that', () => {
  const db = fresh();
  const o = cash(db, 2);
  const v = voidOrder(db, o.id, { reason: 'Wrong order' });
  assert.deepEqual([v.refund_due_pence, v.refund_by_method.cash], [300, 300]);
  assert.deepEqual(dayReport(db, '2026-12-01').voids.refunded_pence, { cash: 300 });
  refund(db, o.id, {});
  assert.deepEqual(dayReport(db, '2026-12-01').voids.refunded_pence, {});
});

async function serve(reader) {
  const db = fresh();
  const server = createServer(createApp(db, () => {}, reader));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => { const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  return { db, call, close: () => server.close() };
}

test('card refunds go back to the card through Square', async () => {
  const calls = [];
  const fakeSquare = async (url, opts) => {
    const path = url.replace(/^https:\/\/[^/]+/, ''); calls.push([opts.method, path, opts.body && JSON.parse(opts.body)]);
    const body = path === '/v2/refunds' ? { refund: { id: 'ref1', status: 'PENDING' } }
      : path.startsWith('/v2/payments/') ? { payment: { card_details: { card: { fingerprint: 'fp', card_brand: 'VISA', last_4: '1111' } } } }
      : { checkout: { id: 'chk1', status: path.endsWith('/checkouts') ? 'PENDING' : 'COMPLETED', amount_money: { amount: 300 }, payment_ids: ['pay1'] } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const t = await serve(createCardReader({ SQUARE_ACCESS_TOKEN: 't', SQUARE_DEVICE_ID: 'd' }, fakeSquare));
  const { body: o } = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: coke(t.db).id, quantity: 2 }] });
  await t.call('POST', `/api/orders/${o.id}/card`); await t.call('GET', `/api/orders/${o.id}/card`);
  const r = await t.call('POST', `/api/orders/${o.id}/refunds`, { amount_pence: 150, reason: 'Cold food' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.refunds[0].how, r.body.refunds[0].square_refund_id, r.body.refunds[0].square_status], ['square', 'ref1', 'pending']);
  const sent = calls.find((c) => c[1] === '/v2/refunds')[2];
  assert.deepEqual([sent.payment_id, sent.amount_money], ['pay1', { amount: 150, currency: 'GBP' }]);
  const tx = await t.call('GET', '/api/transactions');
  assert.deepEqual(tx.body.map((x) => x.amount_pence).sort((a, b) => a - b), [-150, 300]);
  t.close();
});

test('without a card reader, card refunds are recorded as done on the card machine', async () => {
  const t = await serve(createCardReader({}));
  const { body: o } = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: coke(t.db).id }] });
  const r = await t.call('POST', `/api/orders/${o.id}/refunds`, { reason: 'Wrong order' });
  assert.deepEqual([r.status, r.body.refunds[0].how, r.body.refundable_pence], [200, 'card_machine', 0]);
  t.close();
});
