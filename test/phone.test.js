import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, setOrderStatus, updateSettings, londonDay, setItemSoldOut } from '../server/db.js';
import { createApp } from '../server/app.js';
import { storeStatus, openNow, londonClock, phoneMenu, checkDelivery, quoteOrder, orderWait, placePhoneOrder, phoneOrderStatus, transferToStaff, initPhone } from '../server/phone.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const KEY = 'test-phone-key';

// An item with no required choices, so an order is just { item_id }
function simpleItem(db) {
  return getMenu(db).categories.flatMap((c) => c.items).find((i) => i.modifier_groups.every((g) => !g.min_select && !g.required));
}
function order(db, at) {
  return createOrder(db, { order_type: 'collection', customer_name: 'Sam', payment_method: 'unpaid', lines: [{ item_id: simpleItem(db).id, qty: 1 }] }, at);
}

// Wednesday 9 Dec 2026, 11:00 in London (GMT)
const WED_11 = new Date('2026-12-09T11:00:00Z');

async function call(app, path, { key, method = 'GET' } = {}) {
  const server = app.listen(0);
  try {
    const headers = key ? { authorization: `Bearer ${key}` } : {};
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers });
    return { status: r.status, body: await r.json() };
  } finally { server.close(); }
}

test('London clock and opening hours', () => {
  assert.deepEqual(londonClock(WED_11), { day: 'wed', time: '11:00' });
  assert.deepEqual(londonClock(new Date('2026-07-01T07:30:00Z')), { day: 'wed', time: '08:30' }); // BST
  assert.equal(openNow({}, WED_11).is_open, true);
  assert.equal(openNow({}, WED_11).hours_set, false);
  const hours = { mon: '08:00-15:00', tue: '08:00-15:00', wed: '08:00-11:00', sun: '' };
  assert.equal(openNow(hours, WED_11).is_open, false, 'closes at 11:00 exactly');
  assert.equal(openNow({ ...hours, wed: '08:00-15:00' }, WED_11).is_open, true);
  assert.equal(openNow({ mon: '08:00-15:00' }, WED_11).today, 'closed', 'a day left out is closed');
});

test('opening hours and minute settings are checked', () => {
  const db = fresh();
  assert.throws(() => updateSettings(db, { opening_hours: { wed: '8am-3pm' } }), /08:00-15:00/);
  assert.throws(() => updateSettings(db, { opening_hours: { wed: '15:00-08:00' } }), /close after/);
  assert.throws(() => updateSettings(db, { opening_hours: { funday: '08:00-15:00' } }), /Unknown day/);
  assert.throws(() => updateSettings(db, { kitchen_delay_minutes: -5 }), /whole number/);
  assert.throws(() => updateSettings(db, { kitchen_delay_minutes: 2.5 }), /whole number/);
  assert.deepEqual(updateSettings(db, { opening_hours: { wed: ' 08:00-15:00 ', sun: '' } }).opening_hours, { wed: '08:00-15:00', sun: '' });
});

test('phone orders are off until switched on', () => {
  const s = storeStatus(fresh(), WED_11);
  assert.equal(s.telephone_orders_enabled, false);
  assert.equal(s.estimated_collection_minutes, null);
  assert.match(s.temporary_restrictions.join(' '), /switched off/);
});

test('wait time: minimum wait when the kitchen is quiet, then average + queue + kitchen delay', () => {
  const db = fresh();
  updateSettings(db, { phone_orders_enabled: true, phone_sandbox: false });
  let s = storeStatus(db, WED_11);
  assert.equal(s.average_completion_minutes, null);
  assert.equal(s.estimated_collection_minutes, 10);
  assert.equal(s.estimated_collection_range, '10-15 minutes');
  assert.equal(s.estimated_delivery_minutes, 25);

  // Two finished orders today: 12 and 18 minutes from new to ready = 15 average
  const a = order(db, new Date('2026-12-09T09:00:00Z')); setOrderStatus(db, a.id, 'ready', new Date('2026-12-09T09:12:00Z'));
  const b = order(db, new Date('2026-12-09T09:30:00Z')); setOrderStatus(db, b.id, 'ready', new Date('2026-12-09T09:48:00Z'));
  // Four still in the kitchen
  for (let i = 0; i < 4; i++) order(db, new Date('2026-12-09T10:50:00Z'));
  s = storeStatus(db, WED_11);
  assert.equal(s.average_completion_minutes, 15);
  assert.equal(s.completed_orders_in_average, 2);
  assert.equal(s.outstanding_orders, 4);
  assert.equal(s.estimated_collection_minutes, 25, '15 + 4 × 2 = 23, rounded up to 25');

  updateSettings(db, { kitchen_delay_minutes: 10 });
  s = storeStatus(db, WED_11);
  assert.equal(s.estimated_collection_minutes, 35);
  assert.match(s.temporary_restrictions.join(' '), /added 10 minutes/);

  // Tickets forgotten on the screen for hours don't count, so old test orders can't make the quote silly
  const db2 = fresh(); updateSettings(db2, { phone_orders_enabled: true, phone_sandbox: false });
  const stale = order(db2, new Date('2026-12-09T03:00:00Z')); setOrderStatus(db2, stale.id, 'ready', new Date('2026-12-09T10:00:00Z'));
  for (let i = 0; i < 20; i++) order(db2, new Date('2026-12-09T05:00:00Z'));
  assert.equal(storeStatus(db2, WED_11).estimated_collection_minutes, 10);

  // In Test mode old test orders don't count: always 10-15 minutes
  updateSettings(db, { phone_sandbox: true });
  s = storeStatus(db, WED_11);
  assert.equal(s.estimated_collection_range, '10-15 minutes');
});

test('deliveries off and closed hours show up in the status', () => {
  const db = fresh();
  updateSettings(db, { phone_orders_enabled: true, deliveries_enabled: false });
  let s = storeStatus(db, WED_11);
  assert.equal(s.collection_enabled, true);
  assert.equal(s.delivery_enabled, false);
  assert.equal(s.estimated_delivery_minutes, null);
  assert.match(s.temporary_restrictions.join(' '), /collection only/);

  // While testing, opening hours are ignored (the default)
  updateSettings(db, { opening_hours: { wed: '12:00-15:00' } });
  s = storeStatus(db, WED_11);
  assert.equal(s.is_open, true);
  assert.equal(s.telephone_orders_enabled, true);

  updateSettings(db, { ignore_opening_hours: false });
  s = storeStatus(db, WED_11);
  assert.equal(s.is_open, false);
  assert.equal(s.telephone_orders_enabled, false);
  assert.equal(s.closes_at, '15:00');
});

test('only orders from today count', () => {
  const db = fresh();
  updateSettings(db, { phone_orders_enabled: true });
  order(db, new Date('2026-12-08T10:00:00Z')); // yesterday, never finished
  assert.equal(londonDay(WED_11), '2026-12-09');
  assert.equal(storeStatus(db, WED_11).outstanding_orders, 0);
});

test('the endpoint needs the phone API key', async () => {
  const db = fresh();
  const off = createApp(db, undefined, undefined, { phone: { apiKey: '' } });
  assert.equal((await call(off, '/api/phone/store-status', { key: KEY })).status, 503);

  const app = createApp(db, undefined, undefined, { phone: { apiKey: KEY, now: () => WED_11 } });
  assert.equal((await call(app, '/api/phone/store-status')).status, 401);
  assert.equal((await call(app, '/api/phone/store-status', { key: 'wrong' })).status, 401);
  const ok = await call(app, '/api/phone/store-status', { key: KEY, method: 'POST' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.telephone_orders_enabled, false);
  assert.equal(ok.body.checked_at, WED_11.toISOString());
});

// ---------- The other phone functions ----------

const allItems = (db) => getMenu(db).categories.flatMap((c) => c.items);
const byName = (db, n) => allItems(db).find((i) => i.name === n);
const mod = (item, g, m) => item.modifier_groups.find((x) => x.name === g).modifiers.find((x) => x.name === m).id;
function baconLine(db) {
  const b = byName(db, 'Bacon Sandwich');
  return { item_id: b.id, quantity: 2, modifier_ids: [mod(b, 'What type of bread would you like?', 'Regular Breadcake'), mod(b, 'Would you like Lurpack butter?', 'Butter')] };
}
function phoneDb() { const db = fresh(); initPhone(db); updateSettings(db, { phone_orders_enabled: true }); return db; }

test('menu for the agent: options, sold out and search', () => {
  const db = fresh();
  const all = phoneMenu(db);
  const bacon = all.categories.flatMap((c) => c.items).find((i) => i.name === 'Bacon Sandwich');
  assert.equal(bacon.price, '£3.95');
  assert.equal(bacon.options[0].required, true);
  assert.ok(bacon.options[0].choices.some((c) => c.name === 'Large Breadcake (Extra meat)' && c.extra === '+£2.00'));
  const found = phoneMenu(db, { search: 'bacon' }).categories.flatMap((c) => c.items);
  assert.ok(found.length >= 1 && found.length < all.categories.flatMap((c) => c.items).length);
});

test('delivery address: postcode format, area, deliveries off', () => {
  const db = fresh();
  assert.equal(checkDelivery(db, { postcode: 'banana' }).valid_postcode, false);
  let r = checkDelivery(db, { postcode: 's652ab' });
  assert.equal(r.postcode, 'S65 2AB'); assert.equal(r.deliverable, true); assert.equal(r.area_checked, false);
  updateSettings(db, { delivery_postcodes: 'S65, S60 3', delivery_charge_pence: 250 });
  assert.equal(checkDelivery(db, { postcode: 'S65 2AB' }).deliverable, true);
  assert.equal(checkDelivery(db, { postcode: 'S60 3XY' }).deliverable, true);
  assert.equal(checkDelivery(db, { postcode: 'S60 1XY' }).deliverable, false);
  assert.equal(checkDelivery(db, { postcode: 'S1 2AB' }).deliverable, false);
  assert.equal(checkDelivery(db, { postcode: 'S65 2AB' }).delivery_charge, '£2.50');
  updateSettings(db, { deliveries_enabled: false });
  assert.equal(checkDelivery(db, { postcode: 'S65 2AB' }).deliverable, false);
});

test('calculate order: prices, missing choices, sold out, delivery minimum', () => {
  const db = fresh();
  const b = byName(db, 'Bacon Sandwich');
  let q = quoteOrder(db, { items: [baconLine(db)] });
  assert.equal(q.ready_to_place, true); assert.equal(q.total, '£7.90'); assert.equal(q.item_count, 2);

  q = quoteOrder(db, { items: [{ item_id: b.id }] });
  assert.equal(q.ready_to_place, false);
  assert.match(q.problems[0].problem, /Ask: What type of bread/);
  assert.ok(q.problems[0].choices.length > 1);

  setItemSoldOutByName(db, 'Bacon Sandwich');
  q = quoteOrder(db, { items: [baconLine(db)] });
  assert.match(q.problems[0].problem, /sold out/);

  const db2 = fresh();
  updateSettings(db2, { delivery_min_spend_pence: 1000, delivery_charge_pence: 200 });
  q = quoteOrder(db2, { order_type: 'delivery', items: [baconLine(db2)] });
  assert.equal(q.ready_to_place, false); assert.match(q.problems[0].problem, /at least £10.00/);
  assert.equal(q.total, '£9.90');
});

function setItemSoldOutByName(db, n) { setItemSoldOut(db, byName(db, n).id, true); }

test('wait for a big order is a bit longer', () => {
  const db = phoneDb();
  assert.equal(orderWait(db, { item_count: 2 }, WED_11).minutes, 10);
  assert.equal(orderWait(db, { item_count: 10 }, WED_11).minutes, 20);
  assert.equal(orderWait(db, { item_count: 2 }, WED_11).ready_around, '11:10 am');
  updateSettings(db, { deliveries_enabled: false });
  assert.equal(orderWait(db, { order_type: 'delivery' }, WED_11).available, false);
});

test('create order: placed once per call, unpaid, noted as a phone order', () => {
  const db = phoneDb();
  const input = { request_id: 'call-1', order_type: 'collection', customer_name: 'Sue', customer_phone: '07700 900123', items: [baconLine(db)], notes: 'Brown sauce on the side' };
  const r = placePhoneOrder(db, input, WED_11);
  assert.equal(r.placed, true); assert.equal(r.duplicate, false); assert.equal(r.order_number, 1);
  assert.equal(r.total, '£7.90'); assert.equal(r.to_pay, '£7.90');
  const again = placePhoneOrder(db, input, WED_11);
  assert.equal(again.duplicate, true); assert.equal(again.order_number, 1);
  const o = db.prepare('SELECT * FROM orders').all();
  assert.equal(o.length, 1);
  assert.equal(o[0].payment_method, 'unpaid'); assert.equal(o[0].taken_by, 'phone');
  assert.match(o[0].notes, /PHONE ORDER, not paid yet, told 10-15 minutes\. Brown sauce/);
});

test('create order refuses when phone orders are off, details are missing, or the order is not complete', () => {
  const db = phoneDb();
  const ok = { request_id: 'c', order_type: 'collection', customer_name: 'Sue', customer_phone: '07700900123', items: [baconLine(db)] };
  assert.throws(() => placePhoneOrder(db, { ...ok, request_id: '' }, WED_11), /request_id/);
  assert.throws(() => placePhoneOrder(db, { ...ok, customer_name: '' }, WED_11), /name/);
  assert.throws(() => placePhoneOrder(db, { ...ok, customer_phone: '123' }, WED_11), /phone number/);
  assert.throws(() => placePhoneOrder(db, { ...ok, items: [{ item_id: byName(db, 'Bacon Sandwich').id }] }, WED_11), /Ask: What type of bread/);
  assert.throws(() => placePhoneOrder(db, { ...ok, order_type: 'delivery' }, WED_11), /delivery address/);
  updateSettings(db, { phone_orders_enabled: false });
  assert.throws(() => placePhoneOrder(db, ok, WED_11), /Not taking phone orders/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('delivery order keeps the address and notes the delivery charge', () => {
  const db = phoneDb();
  updateSettings(db, { delivery_charge_pence: 250, delivery_postcodes: 'S65' });
  const r = placePhoneOrder(db, { request_id: 'd1', order_type: 'delivery', customer_name: 'Ann', customer_phone: '+44 7700 900123',
    delivery_address: '12 High Street', postcode: 'S65 2AB', items: [baconLine(db)] }, WED_11);
  const o = db.prepare('SELECT * FROM orders').get();
  assert.equal(o.delivery_address, '12 High Street, S65 2AB');
  assert.match(o.notes, /delivery charge £2.50, total to take £10.40/);
  assert.equal(r.wait.minutes, 25);
  assert.throws(() => placePhoneOrder(db, { request_id: 'd2', order_type: 'delivery', customer_name: 'Ann', customer_phone: '07700900123',
    delivery_address: '1 Main St', postcode: 'S1 1AA', items: [baconLine(db)] }, WED_11), /outside our delivery area/);
});

test('order status needs the matching phone number', () => {
  const db = phoneDb();
  placePhoneOrder(db, { request_id: 'c1', order_type: 'collection', customer_name: 'Sue', customer_phone: '07700 900123', items: [baconLine(db)] }, WED_11);
  assert.equal(phoneOrderStatus(db, { order_number: 1, customer_phone: '07700 900999' }, WED_11).found, false);
  assert.equal(phoneOrderStatus(db, { order_number: 2, customer_phone: '07700 900123' }, WED_11).found, false);
  const r = phoneOrderStatus(db, { order_number: 1, customer_phone: '+447700900123' }, WED_11);
  assert.equal(r.found, true); assert.equal(r.status_words, 'received, not started yet');
  assert.deepEqual(r.items, ['2 × Bacon Sandwich (Regular Breadcake, Butter)']);
  assert.ok(r.wait.available);
});

test('transfer to staff uses the number set on the till', () => {
  const db = fresh();
  assert.equal(transferToStaff(db).transfer_available, false);
  updateSettings(db, { staff_phone_number: '01709 123456' });
  assert.equal(transferToStaff(db, { reason: 'allergy' }).transfer_number, '01709 123456');
});

test('all phone routes answer over HTTP with the key, and create-order is broadcast once', async () => {
  const db = fresh(); updateSettings(db, { phone_orders_enabled: true });
  const events = [];
  const app = createApp(db, (t) => events.push(t), undefined, { phone: { apiKey: KEY, now: () => WED_11 } });
  for (const p of ['menu', 'check-delivery-address?postcode=S65%202AB', 'time-slots', 'payment-link', 'transfer-to-staff', 'wait-time']) {
    assert.equal((await call(app, `/api/phone/${p}`, { key: KEY })).status, 200, p);
  }
  const server = app.listen(0);
  try {
    const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/api/phone/${path}`, { method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const body = { request_id: 'h1', order_type: 'collection', customer_name: 'Sue', customer_phone: '07700900123', items: [baconLine(db)] };
    assert.equal((await post('calculate-order', body)).body.total, '£7.90');
    assert.equal((await post('create-order', body)).body.order_number, 1);
    assert.equal((await post('create-order', body)).body.duplicate, true);
    const bad = await post('create-order', { ...body, request_id: 'h2', items: [{ item_id: byName(db, 'Bacon Sandwich').id }] });
    assert.equal(bad.status, 400); assert.ok(bad.body.problems.length);
  } finally { server.close(); }
  assert.equal(events.filter((e) => e === 'order.created').length, 1);
});
