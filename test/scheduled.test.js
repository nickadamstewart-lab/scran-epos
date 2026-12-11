import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, getOrder, listOrders, recordPayment, releaseDueOrders, releaseOrder, rescheduleOrder,
  updateSettings, londonTime, amendOrder } from '../server/db.js';
import { kdsOrders, boardOrders, initKds } from '../server/kds.js';
import { trackStage } from '../server/tracker.js';
import { initPhone } from '../server/phone.js';
import { initPhoneAgent, runPhoneFunction } from '../server/phone-agent.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); initKds(db); return db; }
const find = (menu, name) => menu.categories.flatMap((c) => c.items).find((i) => i.name === name);
const opt = (item, g, o) => item.modifier_groups.find((x) => x.name === g).modifiers.find((m) => m.name === o);
function bacon(db) {
  const it = find(getMenu(db), 'Bacon Sandwich');
  return { item_id: it.id, modifier_ids: [opt(it, 'What type of bread would you like?', 'Regular Breadcake').id, opt(it, 'Would you like Lurpack butter?', 'Butter').id] };
}
// Wednesday 9 Dec 2026, 11:00 in London (GMT)
const NOW = new Date('2026-12-09T11:00:00Z');
const at = (min) => new Date(NOW.getTime() + min * 60000);
const take = (db, extra = {}) => createOrder(db, { order_type: 'collection', customer_name: 'Sam', payment_method: 'cash', cash_tendered_pence: 2000, lines: [bacon(db)], ...extra }, NOW);

test('a scheduled order waits off the kitchen screens until 30 minutes before it is due', () => {
  const db = fresh();
  const o = take(db, { scheduled_for: at(120).toISOString() }); // for 13:00
  assert.equal(o.status, 'scheduled');
  assert.equal(o.scheduled_for, '2026-12-09T13:00:00.000Z');
  assert.equal(o.released_at, null);
  assert.equal(o.remaining_pence, 0); // paid in cash up front
  assert.equal(trackStage(o), 'scheduled');
  // On the till's orders, not the kitchen's or the board's
  assert.ok(listOrders(db, { day: '2026-12-09' }).some((x) => x.id === o.id));
  assert.equal(kdsOrders(db).length, 0);
  assert.equal(boardOrders(db).length, 0);

  assert.deepEqual(releaseDueOrders(db, at(89)), []); // 12:29: not yet
  const [r] = releaseDueOrders(db, at(90)); // 12:30
  assert.equal(r.id, o.id);
  assert.equal(r.status, 'new');
  assert.equal(r.released_at, at(90).toISOString());
  assert.equal(kdsOrders(db).length, 1);
  assert.equal(boardOrders(db).length, 1);
  assert.deepEqual(releaseDueOrders(db, at(91)), []);
});

test('a time less than 30 minutes away goes to the kitchen straight away but keeps its time', () => {
  const db = fresh();
  const o = take(db, { order_type: 'eat_in', scheduled_for: at(20).toISOString() });
  assert.equal(o.status, 'new');
  assert.equal(o.scheduled_for, at(20).toISOString());
  assert.equal(o.released_at, NOW.toISOString());
});

test('times in the past or too far ahead are refused; later days get that day\'s ticket number', () => {
  const db = fresh();
  assert.throws(() => take(db, { scheduled_for: at(-30).toISOString() }), /already gone/);
  assert.throws(() => take(db, { scheduled_for: at(8 * 24 * 60).toISOString() }), /up to 7 days/);
  take(db); take(db);
  const tomorrow = take(db, { scheduled_for: londonTime('2026-12-10', '10:00').toISOString() });
  assert.equal(tomorrow.business_day, '2026-12-10');
  assert.equal(tomorrow.number, 1);
  // The till sees it today, alongside today's orders
  assert.equal(listOrders(db, { day: '2026-12-09' }).length, 2);
  assert.equal(listOrders(db, { day: '2026-12-09', upcoming: true }).length, 3);
});

test('pay later, then pay when they collect; send now; change the time', () => {
  const db = fresh();
  const o = take(db, { payment_method: 'unpaid', cash_tendered_pence: undefined, scheduled_for: at(180).toISOString() });
  assert.equal(o.status, 'scheduled');
  assert.ok(o.remaining_pence > 0);
  // Paying early leaves it waiting for its time
  const { order: paid } = recordPayment(db, o.id, { method: 'card' }, at(10));
  assert.equal(paid.status, 'scheduled');
  assert.equal(paid.remaining_pence, 0);
  // Amending a scheduled order is allowed
  assert.equal(amendOrder(db, o.id, { add: [bacon(db)] }, at(11)).status, 'scheduled');
  // Change the time: to tomorrow, then back to soon (straight to the kitchen)
  const moved = rescheduleOrder(db, o.id, londonTime('2026-12-10', '09:00').toISOString(), at(12));
  assert.equal(moved.business_day, '2026-12-10');
  assert.equal(moved.status, 'scheduled');
  const soon = rescheduleOrder(db, o.id, at(40).toISOString(), at(15));
  assert.equal(soon.business_day, '2026-12-09');
  assert.equal(soon.status, 'new');
  assert.throws(() => releaseOrder(db, o.id, at(16)), /not waiting/);
  const other = take(db, { scheduled_for: at(300).toISOString() });
  assert.equal(releaseOrder(db, other.id, at(20)).status, 'new');
});

test('card reader and split bills wait for payment, then are held for their time', () => {
  const db = fresh();
  const o = createOrder(db, { order_type: 'delivery', customer_name: 'Sam', customer_phone: '07700900123', delivery_address: '1 Road', payment_method: 'card',
    lines: [bacon(db)], scheduled_for: at(240).toISOString() }, NOW, { awaitCard: true });
  assert.equal(o.status, 'pending_payment');
  const { order } = recordPayment(db, o.id, { method: 'card' }, at(1));
  assert.equal(order.status, 'scheduled');
  assert.equal(getOrder(db, o.id).released_at, null);
});

test('London time conversion copes with summer time', () => {
  assert.equal(londonTime('2026-12-10', '12:30').toISOString(), '2026-12-10T12:30:00.000Z');
  assert.equal(londonTime('2026-07-10', '12:30').toISOString(), '2026-07-10T11:30:00.000Z');
});

// ---------- The phone ----------
function phoneDb({ hours = true } = {}) {
  const db = fresh(); initPhone(db); initPhoneAgent(db);
  updateSettings(db, { phone_orders_enabled: true, phone_sandbox: false, ignore_opening_hours: !hours,
    opening_hours: { mon: '08:00-15:00', tue: '08:00-15:00', wed: '08:00-15:00', thu: '08:00-15:00', fri: '08:00-15:00', sat: '08:00-14:00', sun: '' } });
  return db;
}
const run = (db, name, args, now = NOW) => runPhoneFunction(db, name, args, { callId: 'call_s', callerPhone: '+447700900123', now, broadcast: () => {} });
function phoneBasket(db, now = NOW) {
  const b = find(getMenu(db), 'Bacon Sandwich');
  const id = (g, m) => String(opt(b, g, m).id);
  return run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [{ product_id: String(b.id), variation_id: null, quantity: 1, special_instructions: null,
    modifiers: [{ modifier_id: id('What type of bread would you like?', 'Regular Breadcake'), quantity: 1 }, { modifier_id: id('Would you like Lurpack butter?', 'Butter'), quantity: 1 }] }] }, now);
}
const slots = (db, date, time, now) => run(db, 'get_available_time_slots', { order_type: 'collection', requested_date: date, requested_time: time, basket_reference: null, postcode: null }, now);

test('phone: time slots follow the opening hours and are at least 30 minutes away', () => {
  const db = phoneDb();
  const today = slots(db, '2026-12-09', null);
  assert.equal(today.scheduled_orders_enabled, true);
  assert.equal(today.first_time, '11:30');
  assert.equal(today.last_time, '14:45');
  const want = slots(db, '2026-12-09', '13:20');
  assert.equal(want.requested_time_available, true);
  assert.equal(want.requested_slot.spoken, 'today at 1:20pm');
  const late = slots(db, '2026-12-09', '16:00');
  assert.equal(late.requested_time_available, false);
  assert.deepEqual(late.available_slots.map((s) => s.time), ['14:00', '14:15', '14:30', '14:45']);
  assert.equal(slots(db, '2026-12-13', '10:00').service_available, false); // Sunday: closed
  const tomorrow = slots(db, '2026-12-10', '08:00');
  assert.equal(tomorrow.requested_time_available, false); // the kitchen opens at 8, so 8:30 is the first
  assert.equal(tomorrow.available_slots[0].time, '08:30');
});

test('phone: a scheduled order is placed for its slot and goes to the kitchen 30 minutes before', () => {
  const db = phoneDb();
  const basket = phoneBasket(db);
  const slot = slots(db, '2026-12-10', '12:30').requested_slot;
  const r = run(db, 'create_order', { basket_reference: basket.basket_reference, customer_name: 'John', customer_phone: null, order_type: 'collection', delivery_address: null,
    scheduled_slot_id: slot.slot_id, confirmed_total_pence: basket.total_pence, order_notes: null, customer_confirmed: true });
  assert.equal(r.success, true);
  assert.equal(r.scheduled_for, '2026-12-10T12:30:00.000Z');
  assert.equal(r.scheduled_for_spoken, 'tomorrow at 12:30pm');
  assert.equal(r.estimated_wait_min_minutes, null);
  const o = getOrder(db, Number(r.order_id.replace('ord_', '')));
  assert.equal(o.status, 'scheduled');
  assert.match(o.notes, /for tomorrow at 12:30pm/);
  // A made-up or stale slot is refused
  const bad = run(db, 'create_order', { basket_reference: phoneBasket(db).basket_reference, customer_name: 'John', customer_phone: null, order_type: 'collection', delivery_address: null,
    scheduled_slot_id: 'slot_collection_2026-12-13_1000', confirmed_total_pence: basket.total_pence, order_notes: null, customer_confirmed: true });
  assert.equal(bad.error, 'slot_unavailable');
  // The caller can ask how it's doing
  const st = run(db, 'get_order_status', { order_number: String(o.number), customer_name: 'John', customer_phone: null });
  assert.equal(st.order_status, 'scheduled');
  assert.equal(st.scheduled_for_spoken, 'tomorrow at 12:30pm');
});

test('phone: closed right now, but an order for when we open can still be booked', () => {
  const db = phoneDb();
  const evening = new Date('2026-12-09T19:00:00Z');
  const basket = phoneBasket(db, evening);
  const asap = run(db, 'create_order', { basket_reference: basket.basket_reference, customer_name: 'Jo', customer_phone: null, order_type: 'collection', delivery_address: null,
    scheduled_slot_id: null, confirmed_total_pence: basket.total_pence, order_notes: null, customer_confirmed: true }, evening);
  assert.equal(asap.error, 'ordering_unavailable');
  const slot = slots(db, '2026-12-10', '09:00', evening).requested_slot;
  const later = run(db, 'create_order', { basket_reference: basket.basket_reference, customer_name: 'Jo', customer_phone: null, order_type: 'collection', delivery_address: null,
    scheduled_slot_id: slot.slot_id, confirmed_total_pence: basket.total_pence, order_notes: null, customer_confirmed: true }, evening);
  assert.equal(later.success, true);
});
