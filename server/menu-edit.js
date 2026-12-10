// Editing an item's choices from the till ("How would you like your bacon cooked?", "Chocolate powder?" ...),
// behind a manager passcode.
//
// The passcode is never stored in plain text: this file keeps a salted scrypt hash. Set MENU_PASSCODE on the server
// to use a different code without a code change.

import { scryptSync, timingSafeEqual } from 'node:crypto';
import { getMenu, OrderError, cleanSubgroup, resetPopular } from './db.js';

const SALT = '45aeece64d4fe95eddc94921105b3299';
const HASH = '61058f8a5ba583358e582b70826f3a5ba6ca89b3f38e71c9a7588b050d8fa13d';

// Wrong codes are slowed down: 5 tries a minute per till server
const tries = [];
export function checkPasscode(code, now = Date.now()) {
  while (tries.length && tries[0] < now - 60_000) tries.shift();
  if (tries.length >= 5) throw Object.assign(new OrderError('Too many wrong passcodes. Wait a minute and try again.'), { status: 429 });
  const given = String(code ?? '').trim();
  const ok = process.env.MENU_PASSCODE
    ? given === process.env.MENU_PASSCODE
    : timingSafeEqual(scryptSync(given, SALT, 32), Buffer.from(HASH, 'hex'));
  if (!ok) { tries.push(now); throw Object.assign(new OrderError('That passcode is wrong'), { status: 403 }); }
}
export function resetPasscodeTries() { tries.length = 0; }

function fail(msg) { throw new OrderError(msg); }

function cleanGroup(g, i) {
  const name = String(g?.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (!name) fail(`Question ${i + 1} needs some words, e.g. "Chocolate powder?"`);
  const options = (Array.isArray(g.options) ? g.options : []).map((o, j) => {
    const oname = String(o?.name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!oname) fail(`"${name}" choice ${j + 1} needs a name`);
    const price = Number(o.price_pence ?? 0);
    if (!Number.isInteger(price) || price < 0 || price > 10000) fail(`"${oname}" needs a price of £0 to £100`);
    return { id: o.id == null ? null : Number(o.id), name: oname, price_pence: price, is_default: !!o.is_default };
  });
  if (!options.length) fail(`"${name}" needs at least one choice`);
  if (new Set(options.map((o) => o.name.toLowerCase())).size !== options.length) fail(`"${name}" has the same choice twice`);
  const min = Number(g.min_select ?? 0), max = Number(g.max_select ?? 1);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 1 || min > max) fail(`"${name}" has a bad number of picks`);
  if (min > options.length) fail(`"${name}" asks for ${min} picks but only has ${options.length} choices`);
  const defaults = options.filter((o) => o.is_default).length;
  if (defaults > max) fail(`"${name}" can only have ${max} ticked to start with`);
  return { id: g.id == null ? null : Number(g.id), name, min_select: min, max_select: Math.min(max, options.length), options };
}

// Replace one item's questions and their choices. groups: [{ id?, name, min_select, max_select, options: [{ id?, name, price_pence, is_default }] }]
// A question with an id is edited in place, so every item that shares it (e.g. the sauce question on all the hot
// sandwiches) changes too. Choices that are dropped are switched off rather than deleted, so old orders keep them.
export function setItemChoices(db, itemId, groups) {
  const item = db.prepare('SELECT * FROM items WHERE id = ? AND active = 1').get(Number(itemId));
  if (!item) fail('That item is no longer on the menu');
  const clean = (Array.isArray(groups) ? groups : []).map(cleanGroup);
  db.exec('BEGIN');
  try {
    const ids = [];
    for (const g of clean) {
      let gid = g.id;
      if (gid != null) {
        if (!db.prepare('SELECT 1 FROM modifier_groups WHERE id = ?').get(gid)) fail('A question was removed on another till. Close this and try again.');
        db.prepare('UPDATE modifier_groups SET name = ?, min_select = ?, max_select = ? WHERE id = ?').run(g.name, g.min_select, g.max_select, gid);
      } else {
        gid = Number(db.prepare('INSERT INTO modifier_groups (name, min_select, max_select) VALUES (?, ?, ?)').run(g.name, g.min_select, g.max_select).lastInsertRowid);
      }
      const keep = new Set();
      g.options.forEach((o, sort) => {
        const own = o.id != null && db.prepare('SELECT 1 FROM modifiers WHERE id = ? AND group_id = ?').get(o.id, gid);
        if (own) {
          db.prepare('UPDATE modifiers SET name = ?, price_pence = ?, is_default = ?, sort = ?, active = 1 WHERE id = ?').run(o.name, o.price_pence, o.is_default ? 1 : 0, sort, o.id);
          keep.add(o.id);
        } else {
          keep.add(Number(db.prepare('INSERT INTO modifiers (group_id, name, price_pence, sort, is_default) VALUES (?, ?, ?, ?, ?)').run(gid, o.name, o.price_pence, sort, o.is_default ? 1 : 0).lastInsertRowid));
        }
      });
      for (const m of db.prepare('SELECT id FROM modifiers WHERE group_id = ? AND active = 1').all(gid)) {
        if (!keep.has(m.id)) db.prepare('UPDATE modifiers SET active = 0 WHERE id = ?').run(m.id);
      }
      ids.push(gid);
    }
    if (new Set(ids).size !== ids.length) fail('The same question is on this item twice');
    db.prepare('DELETE FROM item_modifier_groups WHERE item_id = ?').run(item.id);
    const link = db.prepare('INSERT INTO item_modifier_groups (item_id, group_id, sort) VALUES (?, ?, ?)');
    ids.forEach((gid, sort) => link.run(item.id, gid, sort));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return getMenu(db);
}

export function mountMenuEdit(app, db, broadcast = () => {}) {
  mountItemEdit(app, db, broadcast);
  // Lets the till check the code before showing the editor
  app.post('/api/menu/unlock', (req, res) => { checkPasscode(req.body?.passcode); res.json({ ok: true }); });
  // Admin → Reset popular items: Popular starts counting again from now (orders are kept)
  app.post('/api/popular/reset', (req, res) => {
    checkPasscode(req.get('x-menu-passcode'));
    const at = resetPopular(db);
    broadcast('popular.reset', { at });
    res.json({ at });
  });
  app.put('/api/items/:id/choices', (req, res) => {
    checkPasscode(req.get('x-menu-passcode'));
    const menu = setItemChoices(db, req.params.id, req.body?.groups);
    broadcast('menu.updated', menu);
    res.json(menu);
  });
}

// ---------- Items: edit and delete from the till (press and hold an item) ----------

export function updateMenuItem(db, id, { name, price_pence, category_id, subgroup } = {}) {
  const item = db.prepare('SELECT * FROM items WHERE id = ? AND active = 1').get(Number(id));
  if (!item) fail('That item is no longer on the menu');
  const clean = name == null ? item.name : String(name).trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!clean) fail('Give the item a name');
  const price = price_pence == null ? item.price_pence : Number(price_pence);
  if (!Number.isInteger(price) || price < 0 || price > 100000) fail('Enter a price, e.g. 2.50');
  const catId = category_id == null ? item.category_id : Number(category_id);
  const cat = db.prepare('SELECT * FROM categories WHERE id = ? AND active = 1').get(catId);
  if (!cat) fail('Choose a category');
  const dup = db.prepare('SELECT name FROM items WHERE category_id = ? AND active = 1 AND id != ? AND lower(name) = lower(?)').get(catId, item.id, clean);
  if (dup) fail(`${dup.name} is already in ${cat.name}`);
  const moved = catId !== item.category_id;
  const sort = moved ? (db.prepare('SELECT MAX(sort) AS m FROM items WHERE category_id = ?').get(catId).m ?? -1) + 1 : item.sort;
  // subgroup: undefined keeps it, '' or null takes it out of its subcategory. Moving category drops it unless a new one is given.
  const sub = subgroup !== undefined ? cleanSubgroup(subgroup) : moved ? null : item.subgroup;
  db.prepare('UPDATE items SET name = ?, price_pence = ?, category_id = ?, sort = ?, subgroup = ? WHERE id = ?').run(clean, price, catId, sort, sub, item.id);
  return getMenu(db);
}

// Taken off the menu, not deleted, so past orders and reports still show it
export function deleteMenuItem(db, id) {
  const res = db.prepare('UPDATE items SET active = 0 WHERE id = ? AND active = 1').run(Number(id));
  if (!res.changes) fail('That item is no longer on the menu');
  return getMenu(db);
}

export function mountItemEdit(app, db, broadcast = () => {}) {
  app.put('/api/items/:id', (req, res) => {
    checkPasscode(req.get('x-menu-passcode'));
    const menu = updateMenuItem(db, req.params.id, req.body || {});
    broadcast('menu.updated', menu); res.json(menu);
  });
  app.delete('/api/items/:id', (req, res) => {
    checkPasscode(req.get('x-menu-passcode'));
    const menu = deleteMenuItem(db, req.params.id);
    broadcast('menu.updated', menu); res.json(menu);
  });
}
