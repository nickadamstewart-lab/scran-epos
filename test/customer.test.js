import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, recordPayment, createCustomer, customerInsight, getOrder, voidOrder } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createCardReader } from '../server/square.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const VISA = { fingerprint: 'fp-visa', brand: 'VISA', last4: '4242' };
const MC = { fingerprint: 'fp-mc', brand: 'MASTERCARD', last4: '5100' };
// Card paid on the reader at a given time
const cardOrder = (db, card, at, name = 'Coke', extra = {}) => {
  const o = createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'split', lines: [{ item_id: item(db, name).id, quantity: 1 }], ...extra }, new Date(at));
  return recordPayment(db, o.id, { method: 'card', card_payment_id: 'pay-' + o.id, card }, new Date(at)).order;
};

test('a new card is a first visit; the same card later is a returning customer', () => {
  const db = fresh();
  const first = cardOrder(db, VISA, '2026-11-20T09:00:00Z', 'Glass Of Milk');
  const i1 = customerInsight(db, first.id);
  assert.deepEqual([i1.known, i1.first_visit, i1.visits, i1.recognised_by, i1.card.last4], [true, true, 1, 'card', '4242']);
  cardOrder(db, MC, '2026-11-25T09:00:00Z'); // someone else
  cardOrder(db, VISA, '2026-11-24T09:00:00Z', 'Glass Of Milk');
  const now = cardOrder(db, VISA, '2026-12-01T09:00:00Z');
  const i = customerInsight(db, now.id);
  assert.deepEqual([i.first_visit, i.visits, i.last_visit_at, i.usual, i.spent_pence], [false, 3, '2026-11-24T09:00:00.000Z', 'Glass Of Milk', i.spent_pence]);
  assert.equal(getOrder(db, now.id).payments[0].card_fingerprint, undefined); // never sent to screens
});

test('cash with no loyalty member is unknown; a loyalty member is known by their orders', () => {
  const db = fresh();
  const cash = createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: item(db, 'Coke').id }] });
  assert.deepEqual(customerInsight(db, cash.id), { known: false, paid_by: 'cash' });
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  createOrder(db, { customer_name: 'Dave', customer_id: c.id, order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: item(db, 'Coke').id }] }, new Date('2026-11-30T10:00:00Z'));
  const o = createOrder(db, { customer_name: 'Dave', customer_id: c.id, order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: item(db, 'Coke').id }] }, new Date('2026-12-01T10:00:00Z'));
  const i = customerInsight(db, o.id);
  assert.deepEqual([i.recognised_by, i.visits, i.member.name, i.usual], ['loyalty', 2, 'Dave', 'Coke']);
});

test('a card used before by a loyalty member puts the order on their loyalty', () => {
  const db = fresh();
  const c = createCustomer(db, { name: 'Dave', phone: '07700900123' });
  cardOrder(db, VISA, '2026-11-30T10:00:00Z', 'Coke', { customer_id: c.id });
  const o = cardOrder(db, VISA, '2026-12-01T10:00:00Z');
  assert.equal(o.customer_id, c.id);
  const i = customerInsight(db, o.id);
  assert.deepEqual([i.recognised_by, i.member.name, i.visits], ['loyalty and card', 'Dave', 2]);
  // Voided orders don't count as visits
  voidOrder(db, o.id, { reason: 'Wrong order' });
  const again = cardOrder(db, VISA, '2026-12-01T11:00:00Z');
  assert.equal(customerInsight(db, again.id).visits, 2);
});

test('Square Terminal: the card fingerprint is read from the payment and used for the customer card', async () => {
  const calls = [];
  const fakeSquare = async (url, opts) => {
    calls.push(opts.method + ' ' + url.replace(/^https:\/\/[^/]+/, ''));
    const body = url.includes('/v2/payments/') ? { payment: { card_details: { card: { fingerprint: 'sq-fp-1', card_brand: 'VISA', last_4: '1111' } } } }
      : { checkout: { id: 'chk1', status: url.endsWith('/checkouts') ? 'PENDING' : 'COMPLETED', amount_money: { amount: 150 }, payment_ids: ['pay1'] } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const reader = createCardReader({ SQUARE_ACCESS_TOKEN: 't', SQUARE_DEVICE_ID: 'd' }, fakeSquare);
  const db = fresh();
  const server = createServer(createApp(db, () => {}, reader));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => (await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json();
  const o = await call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: item(db, 'Coke').id }] });
  await call('POST', `/api/orders/${o.id}/card`);
  const r = await call('GET', `/api/orders/${o.id}/card`);
  assert.equal(r.order.status, 'new');
  assert.ok(calls.includes('GET /v2/payments/pay1'));
  const i = await call('GET', `/api/orders/${o.id}/customer`);
  assert.deepEqual([i.first_visit, i.card.brand, i.card.last4], [true, 'VISA', '1111']);
  server.close();
});
