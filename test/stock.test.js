import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, amendOrder, voidOrder, setItemStock } from '../server/db.js';
import { createApp } from '../server/app.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const fresh = () => { const db = openDb(':memory:'); importMenu(db, seed); return db; };
const find = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const plain = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => !i.modifier_groups.some((g) => g.min_select > 0));
const sell = (db, id, quantity) => createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: id, quantity }] });

test('a count goes down as orders are taken and sells out at 0', () => {
  const db = fresh(); const it = plain(db);
  setItemStock(db, it.id, { mode: 'count', count: 9 });
  assert.deepEqual([find(db, it.name).stock_count, find(db, it.name).sold_out], [9, false]);
  sell(db, it.id, 2);
  assert.equal(find(db, it.name).stock_count, 7);
  assert.throws(() => sell(db, it.id, 8), new RegExp(`Only 7 ${it.name} left`));
  assert.equal(find(db, it.name).stock_count, 7, 'a refused order takes nothing');
  sell(db, it.id, 7);
  assert.deepEqual([find(db, it.name).stock_count, find(db, it.name).sold_out], [0, true]);
  assert.throws(() => sell(db, it.id, 1), /sold out/);
});

test('voids and amendments give stock back or take more', () => {
  const db = fresh(); const it = plain(db);
  setItemStock(db, it.id, { mode: 'count', count: 3 });
  const o = sell(db, it.id, 3);
  assert.equal(find(db, it.name).sold_out, true);
  amendOrder(db, o.id, { change: [{ line_id: o.lines[0].id, quantity: 1 }] });
  assert.deepEqual([find(db, it.name).stock_count, find(db, it.name).sold_out], [2, false]);
  assert.throws(() => amendOrder(db, o.id, { add: [{ item_id: it.id, quantity: 3 }] }), /Only 2/);
  amendOrder(db, o.id, { add: [{ item_id: it.id, quantity: 2 }] });
  assert.equal(find(db, it.name).stock_count, 0);
  voidOrder(db, o.id, { reason: 'test' });
  assert.deepEqual([find(db, it.name).stock_count, find(db, it.name).sold_out], [3, false]);
});

test('in stock / out of stock clear the count; items without a count are unaffected', () => {
  const db = fresh(); const it = plain(db);
  sell(db, it.id, 5);
  assert.equal(find(db, it.name).stock_count, null);
  setItemStock(db, it.id, { mode: 'count', count: 4 });
  setItemStock(db, it.id, { mode: 'out' });
  assert.deepEqual([find(db, it.name).stock_count, find(db, it.name).sold_out], [null, true]);
  setItemStock(db, it.id, { mode: 'in' });
  assert.deepEqual([find(db, it.name).stock_count, find(db, it.name).sold_out], [null, false]);
  assert.throws(() => setItemStock(db, it.id, { mode: 'count', count: -1 }), /how many/);
  setItemStock(db, it.id, { mode: 'count', count: 0 });
  assert.equal(find(db, it.name).sold_out, true);
});

test('over the API: set a count, and every till hears when an order changes it', async () => {
  const db = fresh(); const it = plain(db); const events = [];
  const server = createServer(createApp(db, (t) => events.push(t))).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = { 'Content-Type': 'application/json' };
  try {
    let r = await fetch(`${base}/api/items/${it.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ stock: { mode: 'count', count: 2 } }) });
    assert.equal(r.status, 200);
    events.length = 0;
    r = await fetch(`${base}/api/orders`, { method: 'POST', headers: json, body: JSON.stringify({ customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: it.id, quantity: 1 }] }) });
    assert.ok(r.ok);
    await new Promise((res) => setTimeout(res, 20));
    assert.ok(events.includes('menu.updated'));
    assert.equal(find(db, it.name).stock_count, 1);
    r = await fetch(`${base}/api/orders`, { method: 'POST', headers: json, body: JSON.stringify({ customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: it.id, quantity: 2 }] }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /Only 1/);
  } finally { server.close(); }
});
