import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { openDb, optionNames, importMenu, getMenu, updateSettings, listOrders, setItemStock, setOrderStatus, dayReport, getOrder, voidOrder } from '../server/db.js';
import { createApp } from '../server/app.js';
import { pretendOnline, sumupOnline } from '../server/online-pay.js';
import { onlineSlots } from '../server/online.js';
import { kdsOrders } from '../server/kds.js';
import { listRangeOrders } from '../server/management.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const DAY = '2026-12-09'; // a Wednesday
async function shop({ settings = {}, at = '11:00', payments = pretendOnline(), limit = 1000 } = {}) {
  const db = openDb(':memory:'); importMenu(db, seed);
  const clock = { now: new Date(`${DAY}T${at}:00Z`) };
  const events = [];
  const app = createApp(db, (type, data) => events.push([type, data]), { mode: 'manual' }, { scheduleTimer: false, online: { payments, now: () => clock.now, sweepMs: 0, ordersPerTenMinutes: limit } });
  updateSettings(db, { online_orders_enabled: true, ignore_opening_hours: false, ...settings });
  const server = createServer(app); await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}/order/api/`;
  const call = async (path, body) => { const r = await fetch(base + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: r.status, ...(await r.json()) }; };
  return { db, clock, events, call, payments, close: () => server.close() };
}
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
let n = 0;
const order = (db, extra = {}) => ({ request_id: `test-request-${String(++n).padStart(8, '0')}`, order_type: 'collection', when: 'asap', pay: 'online', name: 'Sam', phone: '07700 900123',
  items: [{ item_id: item(db, 'Hash Brown').id, quantity: 2, modifier_ids: [] }], expected_total_pence: 200, ...extra });

test('sugars are counted, and the kitchen and bill read the number', async (t) => {
  const s = await shop(); t.after(s.close);
  const tea = (await s.call('menu')).categories.flatMap((c) => c.items).find((i) => i.name === 'Tea');
  const g = tea.groups.find((x) => /sugar/i.test(x.name));
  assert.deepEqual(g.options.map((o) => [o.label, o.up_to]).slice(0, 2), [['White sugar', 4], ['Brown sugar', 4]]);
  assert.ok(!g.options.some((o) => o.name === 'None'));
  assert.ok(tea.groups.filter((x) => x !== g).every((x) => x.options.every((o) => o.up_to === null)));
  const white = g.options.find((o) => o.name === '1 White sugar').id;
  const need = tea.groups.filter((x) => x.min).flatMap((x) => x.options.slice(0, x.min)).map((o) => o.id);
  const send = (k) => s.call('orders', order(s.db, { items: [{ item_id: tea.id, quantity: 1, modifier_ids: [...need, ...Array(k).fill(white)] }], expected_total_pence: tea.price_pence }));
  assert.match((await send(5)).error, /up to 4 of each/);
  const r = await send(3); assert.equal(r.status, 201);
  const paid = await s.call(`orders/${r.token}/pretend`, { ok: true });
  assert.ok(paid.bill[0].options.includes('3 White sugar'));
  const line = kdsOrders(s.db)[0].lines[0];
  assert.equal(line.modifiers.filter((m) => m.modifier_id === white).length, 3);
  assert.ok(optionNames(line.modifiers).includes('3 White sugar'));
});

test('extras can be had up to 4 times each, are charged each time, and read naturally', async (t) => {
  const s = await shop(); t.after(s.close);
  const bf = (await s.call('menu')).categories.flatMap((c) => c.items).find((i) => i.name === 'Small Breakfast');
  const g = bf.groups.find((x) => /add anything/.test(x.name));
  const opt = (name) => g.options.find((o) => o.name === name);
  assert.equal(opt('1 Sausage').label, 'Add a sausage'); assert.equal(opt('1 Bacon').label, 'Add a rasher of bacon'); assert.equal(opt('Cheese').label, 'Add cheese');
  assert.equal(opt('1 Bacon').up_to, 4); assert.equal(opt('Salt').up_to, null);
  const need = bf.groups.filter((x) => x.min).flatMap((x) => x.options.slice(0, x.min)).map((o) => o.id);
  const send = (k) => s.call('orders', order(s.db, { items: [{ item_id: bf.id, quantity: 1, modifier_ids: [...need, ...Array(k).fill(opt('1 Bacon').id), opt('Cheese').id, opt('Cheese').id] }],
    expected_total_pence: bf.price_pence + k * 125 + 250 }));
  assert.match((await send(5)).error, /up to 4 of each/);
  const r = await send(3); assert.equal(r.status, 201);
  const paid = await s.call(`orders/${r.token}/pretend`, { ok: true });
  assert.equal(paid.total_pence, bf.price_pence + 625);
  assert.ok(['3 Bacon', '2 × Cheese'].every((x) => paid.bill[0].options.includes(x)));
});

test('breadcake sizes are grouped, and only a plain breadcake comes in large', async (t) => {
  const s = await shop(); t.after(s.close);
  const items = (await s.call('menu')).categories.flatMap((c) => c.items);
  const sizes = (name) => items.find((i) => i.name === name).groups.find((g) => /type of bread/.test(g.name)).options.filter((o) => o.size).map((o) => [o.name, o.size.name, o.size.note]);
  assert.deepEqual(sizes('Bacon Sandwich'), [['Regular Breadcake', 'Regular', null], ['Large Breadcake (Extra meat)', 'Large', 'Extra meat']]);
  assert.deepEqual(sizes('Cheese Sandwich').map((x) => x[1]), ['Regular', 'Large', 'Massive']);
  assert.ok(items.flatMap((i) => i.groups).filter((g) => !/type of bread/.test(g.name)).every((g) => g.options.every((o) => !o.size)));
});

test('a web order reaches the till and kitchen only once it is paid', async (t) => {
  const s = await shop(); t.after(s.close);
  const r = await s.call('orders', order(s.db));
  assert.equal(r.status, 201); assert.equal(r.pay_url, 'pretend');
  assert.equal(listOrders(s.db, { day: DAY }).length, 0);
  assert.equal(kdsOrders(s.db).length, 0);
  assert.equal(s.events.length, 0);
  const waiting = await s.call(`orders/${r.token}`);
  assert.equal(waiting.stage, 'paying'); assert.equal(waiting.number, null);
  const paid = await s.call(`orders/${r.token}/pretend`, { ok: true });
  assert.equal(paid.stage, 'placed'); assert.equal(paid.payment, 'paid'); assert.equal(paid.number, 1);
  assert.equal(kdsOrders(s.db)[0].source, 'online');
  assert.deepEqual(s.events.map((e) => e[0]), ['order.created']);
  await s.call(`orders/${r.token}`); // asking again changes nothing
  assert.equal(s.events.length, 1);
  assert.equal(dayReport(s.db, DAY).takings_pence.card, 200);
});

test('the same request never makes two orders', async (t) => {
  const s = await shop(); t.after(s.close);
  const o = order(s.db);
  const [a, b] = await Promise.all([s.call('orders', o), s.call('orders', o)]);
  assert.equal(a.token, b.token);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
});

test('prices, choices, quantities and custom lines from the page are not trusted', async (t) => {
  const s = await shop(); t.after(s.close);
  const bad = async (extra, re) => { const r = await s.call('orders', order(s.db, extra)); assert.equal(r.status, 400); assert.match(r.error, re); };
  await bad({ expected_total_pence: 1 }, /prices have just changed.*£2\.00/);
  await bad({ items: [{ item_id: item(s.db, 'Bacon Sandwich').id, quantity: 1, modifier_ids: [] }] }, /choose at least 1/);
  await bad({ items: [{ custom_name: 'Free tea', custom_price_pence: 0, quantity: 1 }] }, /Unknown item/);
  await bad({ items: [{ item_id: item(s.db, 'Hash Brown').id, quantity: -1 }] }, /up to 20/);
  await bad({ items: [{ item_id: item(s.db, 'Glass Of Tap Water').id }], expected_total_pence: 0 }, /empty/);
  await bad({ phone: '123' }, /UK phone/);
  await bad({ pay: 'collection' }, /paying for online/);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('stock is held while they pay and put back if they never do', async (t) => {
  const s = await shop(); t.after(s.close);
  const id = item(s.db, 'Hash Brown').id;
  setItemStock(s.db, id, { mode: 'count', count: 2 });
  const r = await s.call('orders', order(s.db));
  assert.equal(item(s.db, 'Hash Brown').stock_count, 0);
  const second = await s.call('orders', order(s.db));
  assert.equal(second.status, 400);
  const gone = await s.call(`orders/${r.token}/cancel`, {});
  assert.equal(gone.stage, 'cancelled'); assert.equal(gone.payment, 'expired');
  assert.equal(item(s.db, 'Hash Brown').stock_count, 2);
  // Never an order, so not on the till, the reports or the management site
  assert.equal(listOrders(s.db, { day: DAY }).length, 0);
  assert.equal(listRangeOrders(s.db, { from: DAY, to: DAY }).total, 0);
  assert.equal(dayReport(s.db, DAY).voids.count, 0);
});

test('a declined card can be tried again on the same order', async (t) => {
  const s = await shop(); t.after(s.close);
  const r = await s.call('orders', order(s.db));
  assert.equal((await s.call(`orders/${r.token}/pretend`, { ok: false })).payment, 'failed');
  assert.equal((await s.call(`orders/${r.token}/pay`, {})).pay_url, 'pretend');
  assert.equal((await s.call(`orders/${r.token}/pretend`, { ok: true })).payment, 'paid');
  assert.equal(listOrders(s.db, { day: DAY }).length, 1);
});

// A stand-in for SumUp's Checkouts API
function fakeSumup() {
  const all = new Map(); const calls = [];
  const fetchImpl = async (url, { method, body }) => {
    const path = new URL(url).pathname; const id = path.split('/').at(-1); const b = body ? JSON.parse(body) : null; calls.push([method, path, b]);
    const reply = (status, json) => new Response(JSON.stringify(json), { status });
    if (method === 'POST' && path === '/v0.1/checkouts') { const c = { id: `chk-${all.size + 1}`, status: 'PENDING', transactions: [], ...b, hosted_checkout_url: `https://checkout.sumup.com/pay/${all.size + 1}` }; all.set(c.id, c); return reply(201, c); }
    if (method === 'GET') return all.has(id) ? reply(200, all.get(id)) : reply(404, {});
    if (method === 'DELETE') { const c = all.get(id); if (c.status !== 'PENDING') return reply(409, { message: 'processed' }); c.status = 'EXPIRED'; return reply(200, c); }
    return reply(200, {});
  };
  const pay = (id, amount) => { const c = all.get(id); c.status = 'PAID'; c.transactions = [{ id: 'txn-1', status: 'SUCCESSFUL', amount: amount ?? c.amount }]; };
  return { payments: sumupOnline({ apiKey: 'k', merchantCode: 'MC', fetchImpl }), pay, calls, all };
}

test('SumUp: hosted page, and the till notices a payment by itself', async (t) => {
  const su = fakeSumup();
  const s = await shop({ payments: su.payments }); t.after(s.close);
  const r = await s.call('orders', order(s.db));
  assert.equal(r.pay_url, 'https://checkout.sumup.com/pay/1');
  const sent = su.calls[0][2];
  assert.equal(sent.amount, 2); assert.equal(sent.currency, 'GBP');
  assert.equal(sent.redirect_url, `https://scran.cafe/order/?o=${r.token}`);
  assert.equal(sent.return_url, 'https://scran.cafe/order/api/payment-update');
  // A forged message changes nothing: SumUp is asked
  await s.call('payment-update', { id: 'chk-1', event_type: 'CHECKOUT_STATUS_CHANGED' });
  assert.equal(listOrders(s.db, { day: DAY }).length, 0);
  su.pay('chk-1');
  await s.call('payment-update', { id: 'chk-1' });
  await new Promise((d) => setTimeout(d, 20));
  const [o] = listOrders(s.db, { day: DAY });
  assert.equal(o.status, 'new'); assert.equal(o.payments[0].card_payment_id, 'txn-1');
});

test('SumUp: paying at the last second wins over the order being let go', async (t) => {
  const su = fakeSumup();
  const s = await shop({ payments: su.payments }); t.after(s.close);
  const r = await s.call('orders', order(s.db));
  su.pay('chk-1');
  assert.equal((await s.call(`orders/${r.token}/cancel`, {})).stage, 'placed');
});

test('SumUp: a wrong amount is not released, and a payment for a cancelled order goes back', async (t) => {
  const su = fakeSumup();
  const s = await shop({ payments: su.payments }); t.after(s.close);
  const a = await s.call('orders', order(s.db));
  su.pay('chk-1', 0.5);
  assert.equal((await s.call(`orders/${a.token}`)).stage, 'paying');
  const b = await s.call('orders', order(s.db));
  setOrderStatus(s.db, Number(b.token.split('-')[0]), 'cancelled');
  su.pay('chk-2');
  assert.equal((await s.call(`orders/${b.token}`)).payment, 'refunded');
  assert.ok(su.calls.some(([m, p, body]) => m === 'POST' && p.endsWith('/payments/txn-1/refunds') && body.amount === 200));
});

test('opening hours: right away only if it is ready before closing, else pick a time', async (t) => {
  const s = await shop({ at: '13:55' }); t.after(s.close);
  assert.equal((await s.call('shop')).collection.asap, false); // the site's 9am to 2pm until the till has its own
  assert.match((await s.call('orders', order(s.db))).error, /Pick a time/);
  const { days } = await s.call('times?type=collection');
  assert.equal(days[0].date, '2026-12-10');
  assert.equal(days[0].times[0], '09:15'); assert.equal(days[0].times.at(-1), '13:45');
  assert.match((await s.call('orders', order(s.db, { when: '2026-12-10 03:00' }))).error, /time has gone/);
  const r = await s.call('orders', order(s.db, { when: '2026-12-10 10:00' }));
  const v = await s.call(`orders/${r.token}/pretend`, { ok: true });
  assert.equal(v.stage, 'scheduled'); assert.equal(v.scheduled_for, '2026-12-10T10:00:00.000Z');
  assert.equal(kdsOrders(s.db).length, 0);
  updateSettings(s.db, { special_hours: { '2026-12-10': '' } });
  assert.equal(onlineSlots(s.db, 'collection', s.clock.now)[0].date, '2026-12-11');
});

test('delivery: needs an area on the till, charges for it, and gives the kitchen nothing extra to tick', async (t) => {
  const s = await shop({ settings: { delivery_charge_pence: 250, delivery_min_spend_pence: 500 } }); t.after(s.close);
  assert.equal((await s.call('shop')).delivery.enabled, false);
  updateSettings(s.db, { delivery_postcodes: 'S65' });
  assert.equal((await s.call('shop')).delivery.enabled, true);
  const d = { order_type: 'delivery', address: '1 High St', postcode: 's652nw', items: [{ item_id: item(s.db, 'Hash Brown').id, quantity: 5 }], expected_total_pence: 750 };
  assert.match((await s.call('orders', order(s.db, { ...d, postcode: 'SW1A 1AA' }))).error, /outside/);
  assert.match((await s.call('orders', order(s.db, { ...d, items: [{ item_id: item(s.db, 'Hash Brown').id, quantity: 1 }] }))).error, /starts at £5/);
  const r = await s.call('orders', order(s.db, d));
  const v = await s.call(`orders/${r.token}/pretend`, { ok: true });
  assert.equal(v.stage, 'placed'); assert.equal(v.total_pence, 750); assert.equal(v.items_total, 1); assert.equal(v.delivery_address, '1 High St, S65 2NW');
  const k = kdsOrders(s.db)[0];
  assert.deepEqual(k.lines.map((l) => [l.name, l.done]), [['Hash Brown', false], ['Delivery', true]]);
});

test('switched off, pay on collection, loyalty', async (t) => {
  const s = await shop({ payments: null }); t.after(s.close);
  assert.equal((await s.call('shop')).taking_orders, false); // no way to pay
  updateSettings(s.db, { online_pay_on_collection: true });
  const twenty = { items: [{ item_id: item(s.db, 'Hash Brown').id, quantity: 20 }], expected_total_pence: 2000 };
  const r = await s.call('orders', order(s.db, { ...twenty, pay: 'collection', loyalty: true }));
  assert.equal(r.pay_url, null);
  const [o] = listOrders(s.db, { day: DAY });
  assert.equal(o.remaining_pence, 2000); assert.ok(o.customer_id);
  const v = await s.call(`orders/${r.token}`);
  assert.equal(v.member, undefined); // never someone else's balance
  // Voided by staff: that was a real order, so it stays on the till
  voidOrder(s.db, o.id, { reason: 'No show' });
  assert.equal(listOrders(s.db, { day: DAY }).length, 1);
  updateSettings(s.db, { online_orders_enabled: false });
  assert.match((await s.call('orders', order(s.db))).error, /switched off/);
  assert.ok(getOrder(s.db, o.id));
});

test('other orders can’t be read through the web page, and it is rate limited', async (t) => {
  const s = await shop({ limit: 2 }); t.after(s.close);
  assert.equal((await s.call('orders/1-aaaaaaaaaaaa')).status, 404);
  await s.call('orders', order(s.db)); await s.call('orders', order(s.db));
  assert.equal((await s.call('orders', order(s.db))).status, 429);
});
