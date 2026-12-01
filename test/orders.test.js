import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, setOrderStatus, listOrders } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const find = (menu, name) => menu.categories.flatMap((c) => c.items).find((i) => i.name === name);

test('menu loads with modifier groups', () => {
  const menu = getMenu(fresh());
  assert.equal(menu.categories.length, 4);
  assert.equal(find(menu, 'Classic Smash').modifier_groups.length, 3);
});

test('order is priced server-side including modifiers', () => {
  const db = fresh(); const menu = getMenu(db);
  const burger = find(menu, 'Classic Smash');
  const bacon = burger.modifier_groups[0].modifiers.find((m) => m.name === 'Bacon');
  const o = createOrder(db, { order_type: 'takeaway', payment_method: 'card',
    lines: [{ item_id: burger.id, quantity: 2, modifier_ids: [bacon.id], notes: 'no bun' }] });
  assert.equal(o.total_pence, 2 * (850 + 150));
  assert.equal(o.number, 1);
  assert.equal(o.status, 'new');
  assert.equal(o.lines[0].modifiers[0].name, 'Bacon');
  assert.equal(o.lines[0].station, 'grill');
});

test('required choice is enforced', () => {
  const db = fresh(); const wings = find(getMenu(db), '6 Wings');
  assert.throws(() => createOrder(db, { order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: wings.id }] }), /choose at least 1/);
});

test('option from another item is rejected', () => {
  const db = fresh(); const menu = getMenu(db);
  const can = find(menu, 'Can'); const sauce = find(menu, '6 Wings').modifier_groups[0].modifiers[0];
  assert.throws(() => createOrder(db, { order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: can.id, modifier_ids: [sauce.id] }] }), /not available/);
});

test('ticket numbers count up per day and statuses flow', () => {
  const db = fresh(); const water = find(getMenu(db), 'Bottled Water');
  const day1 = new Date('2026-12-01T10:00:00Z'); const day2 = new Date('2026-12-02T10:00:00Z');
  const base = { order_type: 'takeaway', payment_method: 'cash', cash_tendered_pence: 500, lines: [{ item_id: water.id }] };
  assert.equal(createOrder(db, base, day1).number, 1);
  const second = createOrder(db, base, day1);
  assert.equal(second.number, 2);
  assert.equal(createOrder(db, base, day2).number, 1);
  setOrderStatus(db, second.id, 'ready');
  assert.deepEqual(listOrders(db, { day: '2026-12-01', status: 'ready' }).map((o) => o.id), [second.id]);
});

test('short cash is rejected', () => {
  const db = fresh(); const shake = find(getMenu(db), 'Milkshake');
  assert.throws(() => createOrder(db, { order_type: 'takeaway', payment_method: 'cash', cash_tendered_pence: 100, lines: [{ item_id: shake.id }] }), /less than/);
});

test('re-importing the menu keeps old orders intact', () => {
  const db = fresh(); const water = find(getMenu(db), 'Bottled Water');
  const o = createOrder(db, { order_type: 'takeaway', payment_method: 'card', lines: [{ item_id: water.id }] });
  importMenu(db, seed);
  assert.equal(listOrders(db, {})[0].lines[0].name, 'Bottled Water');
  assert.equal(getMenu(db).categories.length, 4);
  assert.equal(o.total_pence, 120);
});
