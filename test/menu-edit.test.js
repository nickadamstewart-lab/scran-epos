import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, getOrder } from '../server/db.js';
import { setItemChoices, checkPasscode, resetPasscodeTries, updateMenuItem, deleteMenuItem } from '../server/menu-edit.js';
import { createApp } from '../server/app.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const fresh = () => { const db = openDb(':memory:'); importMenu(db, seed); return db; };
const find = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const asInput = (item) => item.modifier_groups.map((g) => ({ id: g.id, name: g.name, min_select: g.min_select, max_select: g.max_select,
  options: g.modifiers.map((m) => ({ id: m.id, name: m.name, price_pence: m.price_pence, is_default: m.is_default })) }));
// The real passcode is not in this public repo. Tests use a stand-in through MENU_PASSCODE.
const CODE = '135790';
process.env.MENU_PASSCODE = CODE;
beforeEach(() => resetPasscodeTries());

test('the passcode is checked, and wrong guesses are slowed down', () => {
  checkPasscode(CODE);
  assert.throws(() => checkPasscode('123456'), /wrong/);
  for (let i = 0; i < 4; i++) assert.throws(() => checkPasscode('000000'), /wrong/);
  assert.throws(() => checkPasscode(CODE), /Too many/);
  resetPasscodeTries();
  assert.doesNotThrow(() => checkPasscode(` ${CODE} `));
});

test('add a yes/no question to the cappuccino', () => {
  const db = fresh();
  const cap = find(db, 'Cappuccino');
  const before = cap.modifier_groups.length;
  setItemChoices(db, cap.id, [...asInput(cap), { name: 'Chocolate powder?', min_select: 1, max_select: 1, options: [{ name: 'Yes', is_default: true }, { name: 'No' }] }]);
  const after = find(db, 'Cappuccino');
  assert.equal(after.modifier_groups.length, before + 1);
  const choc = after.modifier_groups.at(-1);
  assert.deepEqual([choc.name, choc.min_select, choc.max_select, choc.modifiers.map((m) => m.name), choc.modifiers.map((m) => m.is_default)], ['Chocolate powder?', 1, 1, ['Yes', 'No'], [true, false]]);
  // It can be ordered
  const o = createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: cap.id, quantity: 1, modifier_ids: [choc.modifiers[0].id] }] });
  assert.ok(o.lines[0].modifiers.some((m) => m.name === 'Yes'));
});

test('editing a shared question changes it everywhere; dropped choices keep old orders intact', () => {
  const db = fresh();
  const bacon = find(db, 'Bacon Sandwich');
  const sauce = bacon.modifier_groups.find((g) => g.name === 'Would you like any sauce?');
  const old = createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash',
    lines: [{ item_id: bacon.id, quantity: 1, modifier_ids: [bacon.modifier_groups[0].modifiers[0].id, bacon.modifier_groups[1].modifiers[0].id, sauce.modifiers.find((m) => m.name === 'HP Brown').id] }] });
  const input = asInput(bacon);
  const s = input.find((g) => g.id === sauce.id);
  s.options = s.options.filter((o) => o.name !== 'HP Brown');
  s.options.push({ name: 'Sweet Chilli', price_pence: 20 });
  setItemChoices(db, bacon.id, input);
  for (const name of ['Bacon Sandwich', 'Sausage Sandwich']) {
    const g = find(db, name).modifier_groups.find((x) => x.id === sauce.id);
    assert.ok(!g.modifiers.some((m) => m.name === 'HP Brown'), name);
    assert.equal(g.modifiers.at(-1).name, 'Sweet Chilli');
  }
  assert.ok(getOrder(db, old.id).lines[0].modifiers.some((m) => m.name === 'HP Brown'));
});

test('removing a question from one item leaves the others alone, and bad input is refused', () => {
  const db = fresh();
  const bacon = find(db, 'Bacon Sandwich');
  setItemChoices(db, bacon.id, asInput(bacon).filter((g) => g.name !== 'Would you like any sauce?'));
  assert.ok(!find(db, 'Bacon Sandwich').modifier_groups.some((g) => g.name === 'Would you like any sauce?'));
  assert.ok(find(db, 'Sausage Sandwich').modifier_groups.some((g) => g.name === 'Would you like any sauce?'));
  const latte = find(db, 'Latte');
  assert.throws(() => setItemChoices(db, latte.id, [{ name: '', options: [{ name: 'x' }] }]), /needs some words/);
  assert.throws(() => setItemChoices(db, latte.id, [{ name: 'Q?', options: [] }]), /at least one choice/);
  assert.throws(() => setItemChoices(db, latte.id, [{ name: 'Q?', options: [{ name: 'Yes' }, { name: 'yes' }] }]), /same choice twice/);
  assert.throws(() => setItemChoices(db, latte.id, [{ name: 'Q?', min_select: 2, max_select: 2, options: [{ name: 'Yes' }] }]), /only has 1/);
  assert.throws(() => setItemChoices(db, latte.id, [{ name: 'Q?', min_select: 0, max_select: 1, options: [{ name: 'A', is_default: true }, { name: 'B', is_default: true }] }]), /only have 1 ticked/);
  assert.deepEqual(find(db, 'Latte').modifier_groups.map((g) => g.id), latte.modifier_groups.map((g) => g.id)); // nothing half-saved
});

test('over the API the passcode is required', async () => {
  const db = fresh(); const events = [];
  const server = createServer(createApp(db, (t) => events.push(t))).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const cap = find(db, 'Cappuccino');
  const put = (code) => fetch(`${base}/api/items/${cap.id}/choices`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...(code ? { 'X-Menu-Passcode': code } : {}) },
    body: JSON.stringify({ groups: [{ name: 'Chocolate powder?', min_select: 1, max_select: 1, options: [{ name: 'Yes' }, { name: 'No' }] }] }) });
  try {
    assert.equal((await put()).status, 403);
    assert.equal((await put('111111')).status, 403);
    assert.equal((await fetch(`${base}/api/menu/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode: CODE }) })).status, 200);
    const r = await put(CODE);
    assert.equal(r.status, 200);
    assert.ok(events.includes('menu.updated'));
    assert.deepEqual(find(db, 'Cappuccino').modifier_groups.map((g) => g.name), ['Chocolate powder?']);
  } finally { server.close(); }
});

test('rename, reprice, move and delete an item', () => {
  const db = fresh();
  const cap = find(db, 'Cappuccino');
  const cats = getMenu(db).categories;
  const other = cats.find((c) => !c.items.some((i) => i.id === cap.id));
  updateMenuItem(db, cap.id, { name: '  Big   Cappuccino ', price_pence: 395 });
  const big = find(db, 'Big Cappuccino');
  assert.equal(big.price_pence, 395);
  assert.ok(big.modifier_groups.length > 0, 'choices are kept');
  updateMenuItem(db, cap.id, { category_id: other.id });
  assert.ok(getMenu(db).categories.find((c) => c.id === other.id).items.some((i) => i.id === cap.id));
  assert.throws(() => updateMenuItem(db, cap.id, { name: '' }), /name/);
  assert.throws(() => updateMenuItem(db, cap.id, { price_pence: -1 }), /price/);
  const twin = other.items[0];
  assert.throws(() => updateMenuItem(db, cap.id, { name: twin.name.toUpperCase() }), /already/);
  const o = createOrder(db, { customer_name: 'Sam', order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: cap.id, quantity: 1 }] });
  deleteMenuItem(db, cap.id);
  assert.equal(find(db, 'Big Cappuccino'), undefined);
  assert.equal(getOrder(db, o.id).lines[0].name, 'Big Cappuccino', 'old orders keep the item');
  assert.throws(() => deleteMenuItem(db, cap.id), /no longer/);
});

test('editing and deleting items over the API needs the passcode', async () => {
  const db = fresh();
  const server = createServer(createApp(db, () => {})).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const cap = find(db, 'Cappuccino');
  const call = (method, code, body) => fetch(`${base}/api/items/${cap.id}`, { method, headers: { 'Content-Type': 'application/json', ...(code ? { 'X-Menu-Passcode': code } : {}) }, body: body && JSON.stringify(body) });
  try {
    assert.equal((await call('PUT', null, { name: 'X' })).status, 403);
    assert.equal((await call('DELETE', '999999')).status, 403);
    assert.equal((await call('PUT', CODE, { name: 'Flat Cap', price_pence: 300 })).status, 200);
    assert.equal(find(db, 'Flat Cap').price_pence, 300);
    assert.equal((await call('DELETE', CODE)).status, 200);
    assert.equal(find(db, 'Flat Cap'), undefined);
  } finally { server.close(); }
});

test('without MENU_PASSCODE the stored hash is used and refuses a wrong code', () => {
  const saved = process.env.MENU_PASSCODE; delete process.env.MENU_PASSCODE;
  try { assert.throws(() => checkPasscode('000000'), /wrong/); assert.throws(() => checkPasscode(CODE), /wrong/); }
  finally { process.env.MENU_PASSCODE = saved; }
});

test('resetting popular items needs the passcode and tells the tills', async () => {
  const db = fresh(); const events = [];
  const server = createServer(createApp(db, (t) => events.push(t))).listen(0);
  const base = `http://localhost:${server.address().port}`;
  const reset = (code) => fetch(`${base}/api/popular/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(code ? { 'X-Menu-Passcode': code } : {}) } });
  try {
    assert.equal((await reset()).status, 403);
    assert.equal((await reset('000000')).status, 403);
    const res = await reset(CODE);
    assert.equal(res.status, 200);
    assert.ok((await res.json()).at);
    assert.ok(events.includes('popular.reset'));
  } finally { server.close(); }
});
