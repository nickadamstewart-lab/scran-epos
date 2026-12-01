import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, voidOrder, popularItems } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const NOW = new Date('2026-12-01T12:00:00Z');
const order = (db, lines, at = NOW, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash',
  lines: lines.map(([name, quantity]) => ({ item_id: item(db, name).id, quantity })), ...extra }, at);

test('popular items are ranked by how many were ordered', () => {
  const db = fresh();
  order(db, [['Coke', 1], ['Glass Of Milk', 2]]);
  order(db, [['Glass Of Milk', 3]]);
  order(db, [['Hash Brown', 1], ['Coke', 1]]);
  const names = popularItems(db, { now: NOW }).map((p) => [getMenu(db).categories.flatMap((c) => c.items).find((i) => i.id === p.item_id).name, p.count]);
  assert.deepEqual(names, [['Glass Of Milk', 5], ['Coke', 2], ['Hash Brown', 1]]);
});

test('voided, unpaid, custom and old orders do not count', () => {
  const db = fresh();
  order(db, [['Coke', 1]]);
  const v = order(db, [['Glass Of Milk', 9]]); voidOrder(db, v.id, { reason: 'Wrong order' });
  createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'split', lines: [{ item_id: item(db, 'Hash Brown').id, quantity: 9 }] }, NOW);
  createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ custom_name: 'Cake', custom_price_pence: 300, quantity: 9 }] }, NOW);
  order(db, [['Red Bull', 9]], new Date('2026-10-01T12:00:00Z'));
  assert.deepEqual(popularItems(db, { now: NOW }).map((p) => p.count), [1]);
  assert.equal(popularItems(db, { now: NOW, days: 90 })[0].count, 9);
});
