import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, setOrderStatus, listOrders, setItemSoldOut } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const find = (menu, name) => menu.categories.flatMap((c) => c.items).find((i) => i.name === name);
const group = (item, name) => item.modifier_groups.find((g) => g.name === name);
const opt = (item, gname, oname) => group(item, gname).modifiers.find((m) => m.name === oname);

// A valid bacon sandwich needs a bread and a butter choice
function bacon(menu, extra = []) {
  const it = find(menu, 'Bacon Sandwich');
  return { item_id: it.id, modifier_ids: [opt(it, 'What type of bread would you like?', 'Regular Breadcake').id, opt(it, 'Would you like Lurpack butter?', 'Butter').id, ...extra] };
}

test('Scran menu loads with categories and option groups', () => {
  const menu = getMenu(fresh());
  assert.equal(menu.categories.length, 11);
  assert.equal(menu.categories[0].name, 'Hot Sandwiches');
  assert.equal(find(menu, 'Bacon Sandwich').modifier_groups.length, 5);
  assert.equal(find(menu, 'Bacon Sandwich').price_pence, 395);
});

test('order is priced server-side including options', () => {
  const db = fresh(); const menu = getMenu(db); const it = find(menu, 'Bacon Sandwich');
  const large = opt(it, 'What type of bread would you like?', 'Large Breadcake (Extra meat)');
  const egg = opt(it, 'Do you want to add anything?', '1 Egg');
  const o = createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [{
    item_id: it.id, quantity: 2, notes: 'crispy', modifier_ids: [large.id, opt(it, 'Would you like Lurpack butter?', 'Butter').id, egg.id] }] });
  assert.equal(o.total_pence, 2 * (395 + 200 + 100));
  assert.equal(o.number, 1);
  assert.equal(o.status, 'new');
  assert.equal(o.lines[0].station, 'kitchen');
  assert.deepEqual(o.lines[0].modifiers.map((m) => m.name), ['Large Breadcake (Extra meat)', 'Butter', '1 Egg']);
});

test('required choices are enforced', () => {
  const db = fresh(); const it = find(getMenu(db), 'Bacon Sandwich');
  assert.throws(() => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: it.id }] }), /choose at least 1/);
});

test('single-choice groups reject two picks', () => {
  const db = fresh(); const menu = getMenu(db); const it = find(menu, 'Bacon Sandwich');
  const line = bacon(menu, [opt(it, 'What type of bread would you like?', 'White Sliced Bread').id]);
  assert.throws(() => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'card', lines: [line] }), /at most 1/);
});

test('option from another item is rejected', () => {
  const db = fresh(); const menu = getMenu(db);
  const coke = find(menu, 'Coke'); const decaf = group(find(menu, 'Latte'), 'Decaf?').modifiers[0];
  assert.throws(() => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: coke.id, modifier_ids: [decaf.id] }] }), /not available/);
});

test('sold out items cannot be ordered until back in stock', () => {
  const db = fresh(); const coke = find(getMenu(db), 'Coke');
  setItemSoldOut(db, coke.id, true);
  assert.equal(find(getMenu(db), 'Coke').sold_out, true);
  assert.throws(() => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: coke.id }] }), /sold out/);
  setItemSoldOut(db, coke.id, false);
  assert.equal(createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'card', lines: [{ item_id: coke.id }] }).total_pence, 150);
});

test('ticket numbers count up per day and statuses flow', () => {
  const db = fresh(); const coke = find(getMenu(db), 'Coke');
  const day1 = new Date('2026-12-01T10:00:00Z'); const day2 = new Date('2026-12-02T10:00:00Z');
  const base = { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', cash_tendered_pence: 500, lines: [{ item_id: coke.id }] };
  assert.equal(createOrder(db, base, day1).number, 1);
  const second = createOrder(db, base, day1);
  assert.equal(second.number, 2);
  assert.equal(createOrder(db, base, day2).number, 1);
  setOrderStatus(db, second.id, 'ready');
  assert.deepEqual(listOrders(db, { day: '2026-12-01', status: 'ready' }).map((o) => o.id), [second.id]);
});

test('short cash is rejected', () => {
  const db = fresh(); const menu = getMenu(db);
  assert.throws(() => createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', cash_tendered_pence: 100, lines: [bacon(menu)] }), /less than/);
});

test('re-importing the menu keeps old orders intact', () => {
  const db = fresh(); const menu = getMenu(db);
  createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'card', lines: [bacon(menu)] });
  importMenu(db, seed);
  assert.equal(listOrders(db, {})[0].lines[0].name, 'Bacon Sandwich');
  assert.equal(getMenu(db).categories.length, 11);
});
