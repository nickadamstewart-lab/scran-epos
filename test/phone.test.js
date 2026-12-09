import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, setOrderStatus, updateSettings, londonDay } from '../server/db.js';
import { createApp } from '../server/app.js';
import { storeStatus, openNow, londonClock } from '../server/phone.js';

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
  updateSettings(db, { phone_orders_enabled: true });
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
});

test('deliveries off and closed hours show up in the status', () => {
  const db = fresh();
  updateSettings(db, { phone_orders_enabled: true, deliveries_enabled: false });
  let s = storeStatus(db, WED_11);
  assert.equal(s.collection_enabled, true);
  assert.equal(s.delivery_enabled, false);
  assert.equal(s.estimated_delivery_minutes, null);
  assert.match(s.temporary_restrictions.join(' '), /collection only/);

  updateSettings(db, { opening_hours: { wed: '12:00-15:00' } });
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
