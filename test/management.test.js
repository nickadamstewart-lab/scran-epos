import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, planRefund, recordRefunds, voidOrder } from '../server/db.js';
import { initKds } from '../server/kds.js';
import { createApp } from '../server/app.js';
import { hashPassword, checkPassword, makeSession, validSession, salesSummary, listRangeOrders, ordersCsv, parseRange } from '../server/management.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); initKds(db); importMenu(db, seed); return db; }
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const order = (db, at, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: item(db, 'Coke').id, quantity: 2 }], ...extra }, new Date(at));

test('passwords are checked against the stored hash, and sessions expire', () => {
  const h = hashPassword('correct horse battery');
  assert.match(h, /^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.ok(checkPassword('correct horse battery', h));
  assert.ok(!checkPassword('wrong', h));
  assert.ok(!checkPassword('anything', ''));
  const now = Date.parse('2026-12-03T12:00:00Z');
  const s = makeSession(h, now);
  assert.ok(validSession(s, h, now + 1000));
  assert.ok(!validSession(s, h, now + 31 * 86400000), 'expired');
  assert.ok(!validSession(s, hashPassword('a new password'), now), 'a new password signs everyone out');
  assert.ok(!validSession(s.replace(/.$/, (c) => (c === '0' ? '1' : '0')), h, now), 'tampered');
});

test('summary: sales, refunds, voids, payment methods, items, staff and days', () => {
  const db = fresh();
  const coke = item(db, 'Coke'); // £1.50
  order(db, '2026-12-01T09:30:00Z', { taken_by: 'nick' }); // £3 cash
  order(db, '2026-12-01T13:10:00Z', { payment_method: 'card', taken_by: 'eden', order_type: 'eat_in' }); // £3 card
  const v = order(db, '2026-12-02T10:00:00Z', { taken_by: 'nick' });
  voidOrder(db, v.id, { reason: 'Test', by: 'nick' }, new Date('2026-12-02T10:05:00Z'));
  const r = order(db, '2026-12-02T11:00:00Z', { lines: [{ item_id: coke.id, quantity: 4 }] }); // £6
  const { plan } = planRefund(db, r.id, { amount_pence: 150, reason: 'Flat' });
  recordRefunds(db, r.id, plan.map((s) => ({ ...s, how: 'cash' })), { reason: 'Flat', by: 'eden' }, new Date('2026-12-02T11:30:00Z'));
  order(db, '2026-11-20T11:00:00Z'); // outside the range, in the comparison

  const s = salesSummary(db, { from: '2026-12-01', to: '2026-12-03' });
  assert.equal(s.totals.orders, 3);
  assert.equal(s.totals.sales_pence, 1200);
  assert.equal(s.totals.refunds_pence, 150);
  assert.equal(s.totals.net_pence, 1050);
  assert.equal(s.totals.average_pence, 400);
  assert.deepEqual(s.totals.voids, { count: 1, pence: 300 });
  assert.deepEqual(s.days.map((d) => [d.day, d.orders, d.sales_pence, d.refunds_pence]), [['2026-12-01', 2, 600, 0], ['2026-12-02', 1, 600, 150], ['2026-12-03', 0, 0, 0]]);
  const cash = s.payment_methods.find((m) => m.method === 'cash');
  assert.deepEqual([cash.pence, cash.count, cash.refunded_pence], [900, 2, 150], 'voided bills are not takings');
  assert.equal(s.payment_methods.find((m) => m.method === 'card').pence, 300);
  assert.deepEqual(s.items.map((i) => [i.name, i.quantity, i.sales_pence]), [['Coke', 8, 1200]]);
  assert.equal(s.categories.length, 1);
  assert.deepEqual(s.hours.map((h) => [h.hour, h.orders]), [[9, 1], [11, 1], [13, 1]], 'London hours');
  const nick = s.staff.find((p) => p.id === 'nick');
  assert.deepEqual([nick.name, nick.orders, nick.sales_pence, nick.voids], ['Nick', 1, 300, 1]);
  assert.equal(s.staff.find((p) => p.id === 'eden').refunds_pence, 150);
  assert.equal(s.staff.find((p) => p.id === null).name, 'Not recorded');
  assert.equal(s.refunds[0].by, 'Eden');
  assert.equal(s.voids[0].reason, 'Test');
  assert.deepEqual([s.previous.from, s.previous.to, s.previous.orders], ['2026-11-28', '2026-11-30', 0]);
  const vsWeekBefore = salesSummary(db, { from: '2026-11-27', to: '2026-11-27' }, { from: '2026-11-20', to: '2026-11-20' });
  assert.equal(vsWeekBefore.previous.sales_pence, 300);
});

test('orders list searches and the CSV is safe for spreadsheets', () => {
  const db = fresh();
  order(db, '2026-12-01T09:30:00Z', { customer_name: '=HYPERLINK("x")' });
  order(db, '2026-12-01T10:30:00Z', { customer_name: 'Jo, "the regular"' });
  const range = { from: '2026-12-01', to: '2026-12-01' };
  assert.equal(listRangeOrders(db, range).total, 2);
  assert.equal(listRangeOrders(db, { ...range, q: 'jo' }).orders[0].customer_name, 'Jo, "the regular"');
  assert.equal(listRangeOrders(db, { ...range, q: '#1' }).total, 1);
  const csv = ordersCsv(db, range);
  assert.match(csv, /'=HYPERLINK\(""x""\)/);
  assert.match(csv, /"Jo, ""the regular"""/);
  assert.throws(() => parseRange({ from: '2026-12-02', to: '2026-12-01' }), /before/);
  assert.throws(() => parseRange({ from: '2024-01-01', to: '2026-12-01' }), /400/);
});

test('the API needs a manager sign-in, and limits wrong guesses', async () => {
  const db = fresh();
  order(db, new Date().toISOString());
  const passHash = hashPassword('beans and toast 42');
  const server = createServer(createApp(db, () => {}, { mode: 'manual' }, { management: { passHash } }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}/management`;
  try {
    assert.equal((await fetch(`${base}/`)).status, 200, 'the page itself loads');
    assert.equal((await fetch(`${base}/brand/scran-mark.png`)).status, 200, 'and its logo');
    assert.deepEqual(await (await fetch(`${base}/api/session`)).json(), { set_up: true, signed_in: false, test_mode: process.env.TEST_MODE === '1' });
    assert.equal((await fetch(`${base}/api/summary`)).status, 401);
    assert.equal((await fetch(`${base}/api/orders.csv`)).status, 401);
    const login = (password, ip = '1.1.1.1') => fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ password }) });
    assert.equal((await login('nope')).status, 401);
    const ok = await login('beans and toast 42');
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie');
    assert.match(cookie, /scran_mgr=.*HttpOnly; SameSite=Strict/);
    const headers = { Cookie: cookie.split(';')[0] };
    const sum = await (await fetch(`${base}/api/summary`, { headers })).json();
    assert.equal(sum.totals.orders, 1);
    const list = await (await fetch(`${base}/api/orders`, { headers })).json();
    const one = await (await fetch(`${base}/api/orders/${list.orders[0].id}`, { headers })).json();
    assert.equal(one.lines[0].name, 'Coke');
    assert.ok(one.payments.every((p) => !('card_fingerprint' in p)));
    assert.match(await (await fetch(`${base}/api/orders.csv`, { headers })).text(), /Coke|Sam/);
    // 8 wrong tries from one address, then it waits, even with the right password
    for (let i = 0; i < 8; i++) await login('wrong', '2.2.2.2');
    assert.equal((await login('beans and toast 42', '2.2.2.2')).status, 429);
    assert.equal((await login('beans and toast 42', '3.3.3.3')).status, 200);
  } finally { server.close(); }
});

test('without a password set up, nobody can sign in', async () => {
  const server = createServer(createApp(fresh(), () => {}, { mode: 'manual' }, { management: { passHash: '' } }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}/management/api`;
  try {
    assert.equal((await (await fetch(`${base}/session`)).json()).set_up, false);
    assert.equal((await fetch(`${base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":""}' })).status, 503);
    assert.equal((await fetch(`${base}/summary`)).status, 401);
  } finally { server.close(); }
});
