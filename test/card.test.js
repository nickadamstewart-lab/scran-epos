import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createCardReader, simulatedReader } from '../server/square.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));

async function start(reader) {
  const db = openDb(':memory:'); importMenu(db, seed);
  const events = [];
  const server = createServer(createApp(db, (type, data) => events.push({ type, data }), reader));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const coke = getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke');
  return { call, events, coke, close: () => server.close() };
}

test('every order needs a customer name', async () => {
  const t = await start({ mode: 'manual' });
  const r = await t.call('POST', '/api/orders', { order_type: 'collection', payment_method: 'cash', lines: [{ item_id: t.coke.id }] });
  assert.equal(r.status, 400); assert.match(r.body.error, /name/);
  const ok = await t.call('POST', '/api/orders', { order_type: 'collection', customer_name: 'Dave', payment_method: 'cash', lines: [{ item_id: t.coke.id }] });
  assert.equal(ok.status, 201); assert.equal(ok.body.order_type, 'collection');
  t.close();
});

test('manual card mode records card and sends straight to kitchen', async () => {
  const t = await start({ mode: 'manual' });
  assert.equal((await t.call('GET', '/api/config')).body.card_mode, 'manual');
  const r = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: t.coke.id }] });
  assert.equal(r.body.status, 'new');
  assert.equal(t.events[0].type, 'order.created');
  t.close();
});

test('card reader: order waits for payment, then goes to the kitchen', async () => {
  const t = await start(simulatedReader(0));
  const { body: o } = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: t.coke.id, quantity: 2 }] });
  assert.equal(o.status, 'pending_payment');
  assert.equal(t.events.length, 0, 'kitchen must not see unpaid card orders');
  const started = await t.call('POST', `/api/orders/${o.id}/card`);
  assert.ok(started.body.order.card_checkout_id);
  const polled = await t.call('GET', `/api/orders/${o.id}/card`);
  assert.equal(polled.body.checkout.status, 'completed');
  assert.equal(polled.body.order.status, 'new');
  assert.ok(polled.body.order.card_payment_id);
  await t.call('GET', `/api/orders/${o.id}/card`); // polling again must not double-announce
  assert.equal(t.events.filter((e) => e.type === 'order.created').length, 1);
  t.close();
});

test('card reader: cancelled card can be paid with cash instead', async () => {
  const t = await start(simulatedReader(60_000));
  const { body: o } = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: t.coke.id }] });
  await t.call('POST', `/api/orders/${o.id}/card`);
  const c = await t.call('POST', `/api/orders/${o.id}/card/cancel`);
  assert.equal(c.body.checkout.status, 'cancelled');
  assert.equal((await t.call('POST', `/api/orders/${o.id}/cash`, { cash_tendered_pence: 100 })).status, 400);
  const paid = await t.call('POST', `/api/orders/${o.id}/cash`, { cash_tendered_pence: 200 });
  assert.equal(paid.body.status, 'new'); assert.equal(paid.body.payment_method, 'cash');
  t.close();
});

test('Square Terminal client sends the right request and maps statuses', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    const checkout = url.endsWith('/v2/terminals/checkouts')
      ? { id: 'chk_1', status: 'PENDING', amount_money: { amount: 300, currency: 'GBP' } }
      : { id: 'chk_1', status: 'COMPLETED', amount_money: { amount: 300, currency: 'GBP' }, payment_ids: ['pay_9'] };
    return new Response(JSON.stringify({ checkout }), { status: 200 });
  };
  const reader = createCardReader({ SQUARE_ACCESS_TOKEN: 'tok', SQUARE_DEVICE_ID: 'dev_1' }, fakeFetch);
  assert.equal(reader.mode, 'terminal');
  const c = await reader.start({ total_pence: 300, number: 7, business_day: '2026-12-01' });
  assert.equal(c.status, 'pending');
  assert.equal(calls[0].url, 'https://connect.squareupsandbox.com/v2/terminals/checkouts');
  const sent = JSON.parse(calls[0].opts.body);
  assert.deepEqual(sent.checkout.amount_money, { amount: 300, currency: 'GBP' });
  assert.equal(sent.checkout.device_options.device_id, 'dev_1');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok');
  const done = await reader.get('chk_1');
  assert.deepEqual([done.status, done.payment_id], ['completed', 'pay_9']);
});

test('Square errors are reported clearly', async () => {
  const reader = createCardReader({ SQUARE_ACCESS_TOKEN: 'tok', SQUARE_DEVICE_ID: 'dev_1', SQUARE_ENVIRONMENT: 'production' },
    async (url) => { assert.ok(url.startsWith('https://connect.squareup.com/')); return new Response(JSON.stringify({ errors: [{ detail: 'Device offline' }] }), { status: 400 }); });
  await assert.rejects(reader.start({ total_pence: 100, number: 1, business_day: 'x' }), /Square: Device offline/);
});

test('delivery orders need details and can be switched off', async () => {
  const t = await start({ mode: 'manual' });
  const base = { customer_name: 'Sam', order_type: 'delivery', payment_method: 'card', lines: [{ item_id: t.coke.id }] };
  assert.match((await t.call('POST', '/api/orders', { ...base, customer_name: 'Ann' })).body.error, /phone number and address/);
  const ok = await t.call('POST', '/api/orders', { ...base, customer_name: 'Ann', customer_phone: '07700 900123', delivery_address: '1 High St, S65 2NW' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.delivery_address, '1 High St, S65 2NW');
  assert.equal(ok.body.customer_phone, '07700 900123');
  const off = await t.call('PATCH', '/api/settings', { deliveries_enabled: false });
  assert.equal(off.body.deliveries_enabled, false);
  assert.equal(t.events.at(-1).type, 'settings.updated');
  assert.equal((await t.call('GET', '/api/config')).body.deliveries_enabled, false);
  const refused = await t.call('POST', '/api/orders', { ...base, customer_name: 'Ann', customer_phone: '1', delivery_address: 'x' });
  assert.equal(refused.status, 400); assert.match(refused.body.error, /switched off/);
  assert.equal((await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: t.coke.id }] })).status, 201);
  assert.equal((await t.call('PATCH', '/api/settings', { deliveries_enabled: 'nope' })).status, 400);
  t.close();
});

test('Square app hand-off: order waits, callback releases it to the kitchen', async () => {
  const reader = createCardReader({ SQUARE_MODE: 'square_app', SQUARE_APPLICATION_ID: 'sq0idp-test' });
  const t = await start(reader);
  const cfg = (await t.call('GET', '/api/config')).body;
  assert.deepEqual([cfg.card_mode, cfg.square_application_id], ['square_app', 'sq0idp-test']);
  const { body: o } = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: t.coke.id }] });
  assert.equal(o.status, 'pending_payment');
  const failed = await t.call('POST', `/api/orders/${o.id}/square-app`, { status: 'error', error_code: 'payment_canceled' });
  assert.equal(failed.body.paid, false); assert.equal(t.events.length, 0);
  const paid = await t.call('POST', `/api/orders/${o.id}/square-app`, { status: 'ok', transaction_id: 'txn_1' });
  assert.equal(paid.body.paid, true);
  assert.equal(paid.body.order.status, 'new');
  assert.equal(paid.body.order.card_payment_id, 'txn_1');
  assert.equal(t.events.filter((e) => e.type === 'order.created').length, 1);
  t.close();
});

test('orders record which staff member took them', async () => {
  const t = await start({ mode: 'manual' });
  const staff = (await t.call('GET', '/api/kds/staff')).body;
  assert.ok(staff.length > 0);
  const ok = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', taken_by: staff[0].id, lines: [{ item_id: t.coke.id }] });
  assert.equal(ok.status, 201); assert.equal(ok.body.taken_by, staff[0].id);
  const bad = await t.call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', taken_by: 'nobody', lines: [{ item_id: t.coke.id }] });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /Unknown staff/);
  t.close();
});
