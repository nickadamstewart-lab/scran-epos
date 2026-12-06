import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createCardReader } from '../server/square.js';
import { hashPassword, makeSession } from '../server/management.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const ENV = { SUMUP_API_KEY: 'sup_sk_test', SUMUP_MERCHANT_CODE: 'MTEST1', SUMUP_AFFILIATE_KEY: 'aff_1', SUMUP_APP_ID: 'cafe.scran.till', SUMUP_READER_ID: 'rdr_1' };

// A pretend SumUp: records every call; the test decides what each transaction looks like
function fakeSumup() {
  const calls = [];
  const txns = new Map(); // client_transaction_id -> transaction
  let n = 0;
  const json = (body, status = 200) => new Response(body == null ? '' : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ method: opts.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body, auth: opts.headers?.Authorization });
    if (u.pathname.endsWith('/checkout')) return json({ data: { client_transaction_id: `ctx_${++n}` } }, 201);
    if (u.pathname.endsWith('/terminate')) return json(null, 202);
    if (u.pathname.endsWith('/transactions')) {
      const q = u.searchParams;
      const t = q.get('client_transaction_id') ? txns.get(q.get('client_transaction_id')) : [...txns.values()].find((x) => x.id === q.get('id'));
      return t ? json(t) : json({ title: 'Not Found', detail: 'Transaction not found', status: 404 }, 404);
    }
    if (u.pathname.endsWith('/refunds')) return json({}, 201);
    if (u.pathname.endsWith('/readers') && opts.method === 'POST') return body.pairing_code === 'BADCODE1'
      ? json({ title: 'Bad Request', detail: 'Pairing code is invalid', status: 400 }, 400)
      : json({ id: 'rdr_NEW', name: body.name, status: 'processing', device: { model: 'solo' } }, 201);
    if (u.pathname.endsWith('/status')) return json({ data: { status: 'ONLINE', state: 'IDLE', battery_level: 80, connection_type: 'Wi-Fi' } });
    return json({ detail: 'unexpected' }, 500);
  };
  const pay = (ctx, pounds, extra = {}) => txns.set(ctx, { id: `txn-${ctx}`, client_transaction_id: ctx, amount: pounds, currency: 'GBP', status: 'SUCCESSFUL', card: { last_4_digits: '4242', type: 'VISA' }, ...extra });
  return { calls, txns, fetchImpl, pay };
}

async function start(env = ENV) {
  const sumup = fakeSumup();
  const reader = createCardReader(env, sumup.fetchImpl);
  const db = openDb(':memory:'); importMenu(db, seed);
  const events = [];
  const passHash = hashPassword('pw');
  const server = createServer(createApp(db, (type, data) => events.push({ type, data }), reader, { management: { passHash } }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = `scran_mgr=${makeSession(passHash)}`;
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const coke = getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke');
  const cardOrder = async () => (await call('POST', '/api/orders', { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: coke.id, quantity: 2 }] })).body;
  return { db, sumup, reader, call, events, coke, cardOrder, cookie, close: () => server.close() };
}

test('SumUp settings switch the till to the SumUp Solo', async () => {
  const t = await start();
  const cfg = (await t.call('GET', '/api/config')).body;
  assert.deepEqual([cfg.card_mode, cfg.card_provider], ['sumup', 'SumUp']);
  assert.equal(createCardReader({ ...ENV, SQUARE_MODE: 'simulate' }).mode, 'sumup', 'SumUp keys win over the Square test setting');
  assert.throws(() => createCardReader({ SUMUP_API_KEY: 'x' }), /MERCHANT_CODE/);
  t.close();
});

test('SumUp: the amount goes to the Solo and the order waits until SumUp says it is paid', async () => {
  const t = await start();
  const o = await t.cardOrder();
  assert.equal(o.status, 'pending_payment');
  const started = await t.call('POST', `/api/orders/${o.id}/card`);
  assert.equal(started.status, 200);
  const sent = t.sumup.calls[0];
  assert.equal(sent.path, '/v0.1/merchants/MTEST1/readers/rdr_1/checkout');
  assert.equal(sent.auth, 'Bearer sup_sk_test');
  assert.deepEqual(sent.body.total_amount, { currency: 'GBP', minor_unit: 2, value: 300 });
  assert.equal(sent.body.affiliate.key, 'aff_1');
  assert.equal(sent.body.affiliate.app_id, 'cafe.scran.till');
  assert.match(sent.body.affiliate.foreign_transaction_id, /^scran-/);
  const ctx = started.body.order.card_checkout_id;
  assert.equal(ctx, 'ctx_1');

  // Customer hasn't tapped yet: SumUp has no transaction
  let p = await t.call('GET', `/api/orders/${o.id}/card`);
  assert.equal(p.body.checkout.status, 'pending');
  assert.equal(t.events.length, 0, 'kitchen must not see unpaid card orders');

  t.sumup.txns.set(ctx, { id: 'txn-1', client_transaction_id: ctx, amount: 3, currency: 'GBP', status: 'PENDING' });
  p = await t.call('GET', `/api/orders/${o.id}/card`);
  assert.equal(p.body.checkout.status, 'in_progress');

  t.sumup.pay(ctx, 3);
  p = await t.call('GET', `/api/orders/${o.id}/card`);
  assert.equal(p.body.checkout.status, 'completed');
  assert.equal(p.body.order.status, 'new');
  assert.equal(p.body.order.card_payment_id, 'txn-ctx_1');
  assert.equal(p.body.order.payments[0].card_last4, '4242');
  assert.equal(p.body.order.payments[0].card_brand, 'VISA');
  await t.call('GET', `/api/orders/${o.id}/card`);
  assert.equal(t.events.filter((e) => e.type === 'order.created').length, 1, 'announced to the kitchen once');
  t.close();
});

test('SumUp: a declined card is reported, and staff can cancel a payment on the reader', async () => {
  const t = await start();
  const o = await t.cardOrder();
  const ctx = (await t.call('POST', `/api/orders/${o.id}/card`)).body.order.card_checkout_id;
  t.sumup.pay(ctx, 3, { status: 'FAILED' });
  const p = await t.call('GET', `/api/orders/${o.id}/card`);
  assert.deepEqual([p.body.checkout.status, p.body.checkout.reason], ['cancelled', 'DECLINED']);
  assert.equal(p.body.order.status, 'pending_payment');

  const ctx2 = (await t.call('POST', `/api/orders/${o.id}/card`)).body.order.card_checkout_id;
  const c = await t.call('POST', `/api/orders/${o.id}/card/cancel`);
  assert.ok(t.sumup.calls.some((x) => x.path === '/v0.1/merchants/MTEST1/readers/rdr_1/terminate'));
  assert.deepEqual([c.body.checkout.status, c.body.checkout.reason], ['cancelled', 'SELLER_CANCELED']);
  assert.notEqual(ctx, ctx2);
  t.close();
});

test('SumUp: if the card went through just as staff cancelled, the payment still counts', async () => {
  const t = await start();
  const o = await t.cardOrder();
  const ctx = (await t.call('POST', `/api/orders/${o.id}/card`)).body.order.card_checkout_id;
  t.sumup.pay(ctx, 3);
  const c = await t.call('POST', `/api/orders/${o.id}/card/cancel`);
  assert.equal(c.body.checkout.status, 'completed');
  assert.equal((await t.call('GET', `/api/orders/${o.id}/card`)).body.order.status, 'new');
  t.close();
});

test('SumUp result posted to the till releases the order, but only once SumUp confirms it', async () => {
  const t = await start();
  const o = await t.cardOrder();
  const ctx = (await t.call('POST', `/api/orders/${o.id}/card`)).body.order.card_checkout_id;
  // A made-up "successful" post is ignored: SumUp has no such payment
  await t.call('POST', '/api/sumup/webhook', { event_type: 'solo.transaction.updated', payload: { client_transaction_id: ctx, status: 'successful' } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await t.call('GET', `/api/orders/${o.id}`)).body.status, 'pending_payment');
  t.sumup.pay(ctx, 3);
  const r = await t.call('POST', '/api/sumup/webhook', { event_type: 'solo.transaction.updated', payload: { client_transaction_id: ctx, status: 'successful' } });
  assert.equal(r.status, 200);
  await new Promise((r2) => setTimeout(r2, 50));
  assert.equal((await t.call('GET', `/api/orders/${o.id}`)).body.status, 'new');
  assert.equal(t.events.filter((e) => e.type === 'order.created').length, 1);
  t.close();
});

test('SumUp: card failed, staff use the separate card machine and mark it paid', async () => {
  const t = await start();
  const o = await t.cardOrder();
  const ctx = (await t.call('POST', `/api/orders/${o.id}/card`)).body.order.card_checkout_id;
  t.sumup.pay(ctx, 3, { status: 'FAILED' });
  await t.call('GET', `/api/orders/${o.id}/card`);
  const paid = await t.call('POST', `/api/orders/${o.id}/payments`, { method: 'card', amount_pence: 300 });
  assert.equal(paid.body.status, 'new');
  assert.equal(t.events.filter((e) => e.type === 'order.created').length, 1);
  // Refunding that one is done on the card machine, not through SumUp
  const r = await t.call('POST', `/api/orders/${o.id}/refunds`, { amount_pence: 300, reason: 'Wrong order' });
  assert.equal(r.body.refunds[0].how, 'card_machine');
  assert.ok(!t.sumup.calls.some((c) => c.path.endsWith('/refunds')));
  t.close();
});

test('SumUp refunds go back to the card through SumUp', async () => {
  const t = await start();
  const o = await t.cardOrder();
  const ctx = (await t.call('POST', `/api/orders/${o.id}/card`)).body.order.card_checkout_id;
  t.sumup.pay(ctx, 3);
  await t.call('GET', `/api/orders/${o.id}/card`);
  const r = await t.call('POST', `/api/orders/${o.id}/refunds`, { amount_pence: 150, reason: 'Flat' });
  assert.equal(r.status, 200);
  assert.equal(r.body.refunds[0].how, 'sumup');
  const sent = t.sumup.calls.find((c) => c.path.endsWith('/refunds'));
  assert.equal(sent.path, '/v1.0/merchants/MTEST1/payments/txn-ctx_1/refunds');
  assert.deepEqual(sent.body, { amount: 150 });
  t.close();
});

test('returning customers: loyalty works without card recognition; a card account reference is used when SumUp sends one', async () => {
  const t = await start();
  const member = (await t.call('POST', '/api/customers', { name: 'Jo Bloggs', phone: '07700 900111' })).body;
  const payFor = async (extra) => {
    const { body: o } = await t.call('POST', '/api/orders', { customer_name: 'Jo', order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: t.coke.id }], ...extra });
    const ctx = (await t.call('POST', `/api/orders/${o.id}/card`)).body.order.card_checkout_id;
    return { o, ctx };
  };
  // Loyalty member picked on the till: recognised whatever the card says
  let { o, ctx } = await payFor({ customer_id: member.id });
  t.sumup.pay(ctx, 1.5);
  await t.call('GET', `/api/orders/${o.id}/card`);
  ({ o, ctx } = await payFor({ customer_id: member.id }));
  t.sumup.pay(ctx, 1.5);
  await t.call('GET', `/api/orders/${o.id}/card`);
  let i = (await t.call('GET', `/api/orders/${o.id}/customer`)).body;
  assert.equal(i.known, true); assert.equal(i.first_visit, false); assert.equal(i.member.name, 'Jo Bloggs');

  // No loyalty and no card reference: not recognised, and nothing breaks
  ({ o, ctx } = await payFor({}));
  t.sumup.pay(ctx, 1.5);
  await t.call('GET', `/api/orders/${o.id}/card`);
  i = (await t.call('GET', `/api/orders/${o.id}/customer`)).body;
  assert.deepEqual([i.known, i.paid_by], [false, 'card']);

  // SumUp sends a payment account reference: the same card is recognised next time
  ({ o, ctx } = await payFor({}));
  t.sumup.pay(ctx, 1.5, { card: { last_4_digits: '1111', type: 'MASTERCARD', payment_account_reference: 'PAR-ABC' } });
  await t.call('GET', `/api/orders/${o.id}/card`);
  ({ o, ctx } = await payFor({}));
  t.sumup.pay(ctx, 1.5, { card: { last_4_digits: '1111', type: 'MASTERCARD', payment_account_reference: 'PAR-ABC' } });
  await t.call('GET', `/api/orders/${o.id}/card`);
  i = (await t.call('GET', `/api/orders/${o.id}/customer`)).body;
  assert.deepEqual([i.known, i.recognised_by, i.first_visit], [true, 'card', false]);
  const row = t.db.prepare("SELECT card_fingerprint FROM order_payments WHERE card_last4 = '1111' LIMIT 1").get();
  assert.ok(!row.card_fingerprint.includes('PAR-ABC'), 'the raw reference is not stored');
  t.close();
});

test('pairing a Solo from the management site (manager sign-in needed)', async () => {
  const t = await start({ ...ENV, SUMUP_READER_ID: '' });
  const o = await t.cardOrder();
  const refused = await t.call('POST', `/api/orders/${o.id}/card`);
  assert.equal(refused.status, 400); assert.match(refused.body.error, /No SumUp reader is paired/);

  assert.equal((await t.call('POST', '/management/api/card-reader/pair', { pairing_code: 'ABCD1234' })).status, 401);
  const bad = await t.call('POST', '/management/api/card-reader/pair', { pairing_code: 'BADCODE1' }, { Cookie: t.cookie });
  assert.match(bad.body.error, /Pairing code is invalid/);
  const short = await t.call('POST', '/management/api/card-reader/pair', { pairing_code: 'abc' }, { Cookie: t.cookie });
  assert.equal(short.status, 400);
  const ok = await t.call('POST', '/management/api/card-reader/pair', { pairing_code: 'abcd1234' }, { Cookie: t.cookie });
  assert.equal(ok.body.reader_id, 'rdr_NEW');
  assert.equal(t.sumup.calls.filter((c) => c.path === '/v0.1/merchants/MTEST1/readers').at(-1).body.pairing_code, 'ABCD1234');
  const st = await t.call('GET', '/management/api/card-reader', null, { Cookie: t.cookie });
  assert.deepEqual([st.body.reader_id, st.body.status.status], ['rdr_NEW', 'ONLINE']);
  assert.equal((await t.call('POST', `/api/orders/${o.id}/card`)).status, 200);
  assert.ok(t.sumup.calls.some((c) => c.path === '/v0.1/merchants/MTEST1/readers/rdr_NEW/checkout'));
  // Remembered after a restart
  const reader2 = createCardReader({ ...ENV, SUMUP_READER_ID: '' }, t.sumup.fetchImpl);
  createApp(t.db, () => {}, reader2);
  assert.equal(reader2.readerId, 'rdr_NEW');
  t.close();
});
