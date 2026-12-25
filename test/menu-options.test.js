import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, importMenu, getMenu, SCHEMA_VERSION } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const find = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const groups = (item) => item.modifier_groups.map((g) => g.name);
const defaults = (g) => g.modifiers.filter((m) => m.is_default).map((m) => m.name);

function check(db) {
  const best = find(db, 'BEST Sandwich');
  assert.deepEqual(groups(best), ['What type of bread would you like?', 'Would you like Lurpack butter?', 'How would you like your bacon cooked?',
    'Do you want to add anything?', 'Would you like any sauce?', 'Egg cooked']);
  const sw = find(db, 'The Scranwich');
  assert.deepEqual(groups(sw), ['How would you like your bacon cooked?', 'Do you want to add anything?', 'Would you like any sauce?']);
  assert.deepEqual(defaults(sw.modifier_groups[2]), ['Scran Sauce']);
  assert.equal(sw.modifier_groups[1].modifiers.length, find(db, 'Sausage Sandwich').modifier_groups.find((g) => g.name === 'Do you want to add anything?').modifiers.length);
  // Other sandwiches keep the sauce question with nothing ticked
  assert.deepEqual(defaults(find(db, 'Bacon Sandwich').modifier_groups.find((g) => g.name === 'Would you like any sauce?')), []);
}

test('a new till gets the BEST Sandwich and Scranwich options from the seed menu', () => {
  const db = openDb(':memory:'); importMenu(db, seed); check(db);
});

test('an existing till gets them from migration 6', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scran-'));
  try {
    const file = join(dir, 't.db');
    // The menu as it was before: BEST without bacon cooked, Scranwich with no options
    const old = structuredClone(seed);
    delete old.modifier_groups.would_you_like_any_sauce_scran_sauce;
    for (const c of old.categories) for (const i of c.items) {
      i.modifiers = i.modifiers?.map((k) => k.replace(/_no_juice$|_toast$/, '')); // one list of extras back then
      if (i.name === 'BEST Sandwich') i.modifiers = i.modifiers.filter((k) => k !== 'how_would_you_like_your_bacon_cooked');
      if (i.name === 'The Scranwich') delete i.modifiers;
    }
    let db = openDb(file); importMenu(db, old);
    assert.equal(find(db, 'The Scranwich').modifier_groups.length, 0);
    db.exec(`PRAGMA user_version = 5`); db.close();
    db = openDb(file); check(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the milks, breads and how bacon is cooked are as Nick asked, on a new till and one already running', () => {
  const bacon = (db) => find(db, 'BEST Sandwich').modifier_groups.find((g) => /bacon cooked/.test(g.name)).modifiers.map((m) => m.name + (m.is_default ? '*' : ''));
  const breads = (db) => find(db, 'BEST Sandwich').modifier_groups[0].modifiers.map((m) => m.name);
  const bread = ['Regular Breadcake', 'Large Breadcake (Extra meat)', 'White Sliced Bread', 'Brown Sliced Bread', 'Eggy Sliced Bread'];
  // Chopped Tomato Juice is for sandwiches only; the rest of the extras are the same everywhere
  const extras = (db, name) => find(db, name).modifier_groups.find((g) => /add anything/.test(g.name)).modifiers.map((m) => `${m.name} ${m.price_pence}`);
  const checkJuice = (db) => {
    const all = extras(db, 'Bacon Sandwich'); assert.equal(all.length, 15); assert.ok(all.includes('1 Bacon 100')); assert.ok(all.includes('Chopped Tomato Juice 25'));
    for (const name of ['Large Breakfast', 'Medium Breakfast', 'Small Breakfast', 'Beans on Toast', 'Egg on Toast', 'Cheese on Toast', 'Spam on Toast']) {
      assert.deepEqual(extras(db, name), all.filter((x) => !/Juice/.test(x)), name);
    }
    for (const name of ['The Scranwich', 'Wiltshire Ham Sandwich']) assert.deepEqual(extras(db, name), all, name);
  };
  const swaps = (db) => { const g = find(db, 'Large Breakfast').modifier_groups.find((x) => /swap/.test(x.name)); return [g.max_select, ...g.modifiers.map((m) => m.name)]; };
  const swap = [1, 'Beans for Chopped Tomatoes', 'Chopped Tomatoes for Beans'];
  const sides = (db) => getMenu(db).categories.filter((c) => /Extras|Toast/.test(c.name)).map((c) => c.items.map((i) => [i.name, i.price_pence, ...groups(i)]));
  const checkToast = (db) => {
    const bread = (name) => { const g = find(db, name).modifier_groups[0]; return [g.name, g.min_select, ...g.modifiers.map((m) => m.name)]; };
    for (const name of ['Beans on Toast', 'Egg on Toast', 'Cheese on Toast', 'Spam on Toast', 'Toast - 2 Slices']) {
      assert.deepEqual(bread(name), ['What type of bread would you like?', 1, 'White Sliced Bread', 'Brown Sliced Bread'], name);
    }
    assert.equal(bread('Chip Butty').length, 7); // still has the breadcakes
  };
  const cooked = ['Lightly done', 'Regular*', 'Well done'];
  const milks = (db) => find(db, 'Tea').modifier_groups.find((g) => g.name === 'Milk Choice').modifiers.map((m) => m.name);
  const want = ['Whole Milk', 'Skimmed', 'Oat'];
  const fresh = openDb(':memory:'); importMenu(fresh, seed); assert.deepEqual(milks(fresh), want); assert.deepEqual(bacon(fresh), cooked); assert.deepEqual(breads(fresh), bread); checkJuice(fresh); checkToast(fresh); assert.deepEqual(swaps(fresh), swap);
  const dir = mkdtempSync(join(tmpdir(), 'scran-'));
  try {
    const file = join(dir, 't.db');
    const old = structuredClone(seed);
    old.modifier_groups.milk_choice.options = ['Whole', 'Skimmed', 'Oat', 'Soya', 'Almond', 'None'].map((name) => ({ name }));
    old.modifier_groups.how_would_you_like_your_bacon_cooked.options = [{ name: 'Lightly done' }, { name: 'Well done' }];
    old.modifier_groups.what_type_of_bread_would_you_like.options.push({ name: 'Fried White Sliced Bread', price: 1 }, { name: 'Eggy Breadcake', price: 1.25 });
    for (const i of old.categories.flatMap((c) => c.items)) i.modifiers = i.modifiers?.map((k) => k.replace(/_no_juice$|_toast$/, ''));
    Object.assign(old.modifier_groups.do_you_want_to_swap_anything, { max: 11, options: ['Bacon for Sausage', 'Beans for Chopped Tomatoes', 'Chopped Tomatoes for Beans', 'Egg for Hash brown'].map((name) => ({ name })) });
    const oldSides = old.categories.find((c) => c.name === 'Extras & Sides').items, oldToast = old.categories.find((c) => c.name === 'Toast & Light Bites').items;
    const was = (name, now) => Object.assign(oldSides.find((i) => i.name === now), { name });
    was('1 Scran Sausage', 'Scran Sausage'); was('1 Slice of Spam', 'Slice of Spam'); was('Fried Bread - 2 Slices', 'Slice of Fried Bread').price = 1.5;
    const rasher = was('1 Rasher of Bacon', 'Rasher of Bacon'); delete rasher.modifiers; rasher.price = 1.25;
    old.modifier_groups.do_you_want_to_add_anything.options.find((o) => o.name === '1 Bacon').price = 1.25;
    oldSides.push({ name: '2 Scran Sausages', price: 2.5 }, { name: '2 Rashers of Bacon', price: 2.5, modifiers: ['how_would_you_like_your_bacon_cooked'] });
    oldToast.push({ name: 'Fried Bread - 2 Slices', price: 1.5 });
    let db = openDb(file); importMenu(db, old); assert.ok(extras(db, 'Large Breakfast').includes('Chopped Tomato Juice 25')); assert.equal(milks(db).length, 6); assert.equal(breads(db).length, 7);
    db.exec('PRAGMA user_version = 11'); db.close();
    db = openDb(file); assert.deepEqual(milks(db), want); assert.deepEqual(bacon(db), cooked); assert.deepEqual(breads(db), bread); checkJuice(db); checkToast(db); assert.deepEqual(swaps(db), swap); assert.deepEqual(sides(db), sides(fresh));
    assert.deepEqual(groups(find(db, 'Large Breakfast')), groups(find(fresh, 'Large Breakfast'))); // questions still in the same order
    assert.ok(find(db, 'Tea').modifier_groups.some((g) => g.modifiers.some((m) => m.name === 'None'))); // sugar keeps its None
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
