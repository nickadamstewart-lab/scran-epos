import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, getTables, setTables, linkOrders, unlinkOrder, setOrderStatus, getOrder } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const coke = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke');
const order = (db, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: 'eat_in', payment_method: 'cash', lines: [{ item_id: coke(db).id }], ...extra });

test('a default floor plan exists and can be replaced', () => {
  const db = fresh();
  assert.equal(getTables(db).length, 5);
  const t = setTables(db, [{ label: ' 12 ', x: 5000, y: -3, w: 90, h: 90, shape: 'round', seats: 4 }]);
  assert.deepEqual(t, [{ label: '12', x: 1000, y: 0, w: 90, h: 90, shape: 'round', seats: 4 }]);
  assert.throws(() => setTables(db, [{ label: 'A' }, { label: 'A' }]), /Two tables/);
  assert.throws(() => setTables(db, [{ label: '' }]), /needs a name/);
});

test('eat-in orders record the table, unknown tables are refused', () => {
  const db = fresh();
  assert.equal(order(db, { table_ref: '4' }).table_ref, '4');
  assert.throws(() => order(db, { table_ref: '99' }), /No table called 99/);
});

test('linking at checkout and afterwards, then unlinking', () => {
  const db = fresh();
  const a = order(db, { table_ref: '4' });
  const b = order(db, { table_ref: '4', link_to_order_id: a.id });
  assert.equal(b.group_id, a.id);
  assert.equal(getOrder(db, a.id).group_id, a.id);
  const c = order(db);
  const changed = linkOrders(db, c.id, b.id);
  assert.deepEqual(changed.map((o) => o.group_id), [a.id]);
  // Removing the order the group is named after re-keys the rest
  unlinkOrder(db, a.id);
  assert.equal(getOrder(db, a.id).group_id, null);
  assert.equal(getOrder(db, b.id).group_id, b.id);
  assert.equal(getOrder(db, c.id).group_id, b.id);
  // Last pair: unlinking one leaves none linked
  unlinkOrder(db, c.id);
  assert.equal(getOrder(db, b.id).group_id, null);
});

test('merging two groups, and refusing finished orders', () => {
  const db = fresh();
  const [a, b, c, d] = [order(db), order(db), order(db), order(db)];
  linkOrders(db, b.id, a.id); linkOrders(db, d.id, c.id);
  linkOrders(db, c.id, a.id);
  assert.deepEqual([a, b, c, d].map((o) => getOrder(db, o.id).group_id), [a.id, a.id, a.id, a.id]);
  setOrderStatus(db, a.id, 'collected');
  const e = order(db);
  assert.throws(() => linkOrders(db, e.id, a.id), /already collected/);
  assert.throws(() => linkOrders(db, e.id, e.id), /itself/);
});
