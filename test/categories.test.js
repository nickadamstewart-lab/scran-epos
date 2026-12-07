import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, setCategoryOrder } from '../server/db.js';
import { createApp } from '../server/app.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const fresh = () => { const db = openDb(':memory:'); importMenu(db, seed); return db; };
const names = (menu) => menu.categories.map((c) => c.name);

test('categories can be put in any order, and the order sticks', () => {
  const db = fresh();
  const ids = getMenu(db).categories.map((c) => c.id);
  const moved = [ids[3], ...ids.filter((id) => id !== ids[3])];
  const menu = setCategoryOrder(db, moved);
  assert.deepEqual(menu.categories.map((c) => c.id), moved);
  assert.deepEqual(names(getMenu(db)), names(menu));
  assert.throws(() => setCategoryOrder(db, moved.slice(1)), /Reload the till/);
  assert.throws(() => setCategoryOrder(db, [...moved.slice(1), moved[1]]), /Reload the till/);
  assert.throws(() => setCategoryOrder(db, [...moved.slice(1), 9999]), /Reload the till/);
});

test('reordering over the API tells every till', async () => {
  const db = fresh(); const events = [];
  const server = createServer(createApp(db, (type) => events.push(type))).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/categories/order`;
  try {
    const ids = getMenu(db).categories.map((c) => c.id).reverse();
    let r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).categories.map((c) => c.id), ids);
    assert.ok(events.includes('menu.updated'));
    r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [1] }) });
    assert.equal(r.status, 400);
  } finally { server.close(); }
});

test('a custom item can be saved into a category and ordered like any other', async () => {
  const { addMenuItem, createOrder } = await import('../server/db.js');
  const db = fresh();
  const drinks = getMenu(db).categories.find((c) => c.name === 'Cold Drinks');
  const { item, menu } = addMenuItem(db, { category_id: drinks.id, name: '  Dandelion   & Burdock ', price_pence: 165 });
  assert.equal(item.name, 'Dandelion & Burdock');
  const cat = menu.categories.find((c) => c.id === drinks.id);
  assert.equal(cat.items.at(-1).id, item.id); // goes at the end of its category
  assert.equal(item.station, drinks.items[0].station);
  assert.equal(item.vat_rate_bp, 2000);
  assert.throws(() => addMenuItem(db, { category_id: drinks.id, name: 'dandelion & burdock', price_pence: 100 }), /already in Cold Drinks at £1.65/);
  assert.throws(() => addMenuItem(db, { category_id: 9999, name: 'x', price_pence: 100 }), /Choose a category/);
  assert.throws(() => addMenuItem(db, { category_id: drinks.id, name: ' ', price_pence: 100 }), /name/);
  assert.throws(() => addMenuItem(db, { category_id: drinks.id, name: 'y', price_pence: -1 }), /price/);
  const o = createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: item.id, quantity: 2 }] });
  assert.equal(o.total_pence, 330);
  // Cold sandwiches are 0% to take away; a new one picks that up from its category
  const cold = getMenu(db).categories.find((c) => c.name === 'Cold Sandwiches');
  assert.equal(addMenuItem(db, { category_id: cold.id, name: 'Egg Mayo', price_pence: 350 }).item.takeaway_vat_rate_bp, 0);
});

test('items in a category can be put in any order, over the API too', async () => {
  const { setItemOrder } = await import('../server/db.js');
  const db = fresh();
  const cat = getMenu(db).categories.find((c) => c.name === 'Cold Drinks');
  const ids = cat.items.map((i) => i.id);
  const moved = [ids.at(-1), ...ids.slice(0, -1)];
  const menu = setItemOrder(db, cat.id, moved);
  assert.deepEqual(menu.categories.find((c) => c.id === cat.id).items.map((i) => i.id), moved);
  assert.throws(() => setItemOrder(db, cat.id, moved.slice(1)), /Reload the till/);
  assert.throws(() => setItemOrder(db, cat.id, [...moved.slice(1), getMenu(db).categories[0].items[0].id]), /Reload the till/);
  const events = [];
  const server = createServer(createApp(db, (type) => events.push(type))).listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/categories/${cat.id}/items/order`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).categories.find((c) => c.id === cat.id).items.map((i) => i.id), ids);
    assert.ok(events.includes('menu.updated'));
  } finally { server.close(); }
});

test('subcategories: Cold Drinks starts grouped, and items can be put in, moved between and taken out of one', async () => {
  const { addMenuItem } = await import('../server/db.js');
  const { updateMenuItem } = await import('../server/menu-edit.js');
  const db = fresh();
  const cold = () => getMenu(db).categories.find((c) => c.name === 'Cold Drinks');
  const sub = (n) => cold().items.find((i) => i.name === n).subgroup;
  assert.equal(sub('Coke'), 'Fizzy drinks');
  assert.equal(sub('Orange Juice'), 'Juices');
  assert.equal(sub('Bottled Water'), null);
  const { item } = addMenuItem(db, { category_id: cold().id, name: 'Monster', price_pence: 220, subgroup: '  Energy   & sports ' });
  assert.equal(item.subgroup, 'Energy & sports');
  updateMenuItem(db, item.id, { subgroup: 'Fizzy drinks' });
  assert.equal(sub('Monster'), 'Fizzy drinks');
  updateMenuItem(db, item.id, { name: 'Monster Energy' }); // not given: kept
  assert.equal(sub('Monster Energy'), 'Fizzy drinks');
  updateMenuItem(db, item.id, { subgroup: '' });
  assert.equal(sub('Monster Energy'), null);
  const hot = getMenu(db).categories.find((c) => c.name === 'Hot Drinks');
  updateMenuItem(db, cold().items.find((i) => i.name === 'Coke').id, { category_id: hot.id });
  assert.equal(getMenu(db).categories.find((c) => c.id === hot.id).items.find((i) => i.name === 'Coke').subgroup, null, 'moving category leaves the subcategory behind');
});

test('migration 7 groups the cold drinks on a menu that is already loaded', async () => {
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'scran-')), 'm7.db');
  let db = openDb(file); importMenu(db, seed);
  db.exec('ALTER TABLE items DROP COLUMN subgroup'); db.exec('PRAGMA user_version = 6'); db.close();
  db = openDb(file);
  const cold = getMenu(db).categories.find((c) => c.name === 'Cold Drinks');
  assert.equal(cold.items.find((i) => i.name === 'Can of Sprite').subgroup, 'Fizzy drinks');
  assert.equal(cold.items.find((i) => i.name === 'Red Bull').subgroup, 'Energy & sports');
  assert.equal(cold.items.find((i) => i.name === 'Glass Of Tap Water').subgroup, null);
  db.close();
});

test('dragging an item onto a subcategory moves it in, or back out to the loose items', async () => {
  const { setItemOrder } = await import('../server/db.js');
  const db = fresh();
  const cold = () => getMenu(db).categories.find((c) => c.name === 'Cold Drinks');
  const water = cold().items.find((i) => i.name === 'Bottled Water');
  const ids = cold().items.map((i) => i.id);
  setItemOrder(db, cold().id, ids, { [water.id]: 'Fizzy drinks' });
  assert.equal(cold().items.find((i) => i.id === water.id).subgroup, 'Fizzy drinks');
  setItemOrder(db, cold().id, ids, { [water.id]: null });
  assert.equal(cold().items.find((i) => i.id === water.id).subgroup, null);
  const other = getMenu(db).categories.find((c) => c.name === 'Hot Drinks').items[0].id;
  assert.throws(() => setItemOrder(db, cold().id, ids, { [other]: 'Fizzy drinks' }), /Reload the till/);
});
