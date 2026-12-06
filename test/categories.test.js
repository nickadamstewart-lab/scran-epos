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
