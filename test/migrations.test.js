import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA_VERSION } from '../server/db.js';

const indexes = (db, table) => db.prepare(`PRAGMA index_list(${table})`).all().map((i) => i.name);

test('a new database is created at the latest version with indexes and foreign keys', () => {
  const db = openDb(':memory:');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.ok(indexes(db, 'order_lines').includes('idx_lines_order'));
  assert.ok(indexes(db, 'order_line_modifiers').includes('idx_line_mods_line'));
  assert.ok(indexes(db, 'orders').includes('idx_orders_group'));
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM order_lines WHERE order_id = 1').all().map((r) => r.detail).join();
  assert.match(plan, /USING INDEX idx_lines_order/);
  const fks = db.prepare('PRAGMA foreign_key_list(orders)').all().map((f) => `${f.from}->${f.table}`).sort();
  assert.deepEqual(fks, ['customer_id->customers', 'group_id->orders']);
  const now = new Date().toISOString();
  assert.throws(() => db.prepare(`INSERT INTO orders (number, business_day, order_type, payment_method, subtotal_pence, total_pence, created_at, updated_at, customer_id)
    VALUES (1, '2026-12-01', 'eat_in', 'cash', 0, 0, ?, ?, 999)`).run(now, now), /FOREIGN KEY/);
});

test('opening again runs nothing twice, and a database from newer code is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scran-mig-'));
  try {
    const file = join(dir, 'scran.db');
    openDb(file).close();
    const db = openDb(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    assert.throws(() => openDb(file), /Deploy newer code/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a database made before migrations were numbered is brought up to date with its orders kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scran-mig-'));
  try {
    const file = join(dir, 'scran.db');
    // The oldest shape: orders without the later columns, lines without removed_at or VAT
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, colour TEXT, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE items (id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id), name TEXT NOT NULL, description TEXT,
        price_pence INTEGER NOT NULL, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, station TEXT);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, number INTEGER NOT NULL, business_day TEXT NOT NULL, order_type TEXT NOT NULL, customer_name TEXT,
        table_ref TEXT, notes TEXT, status TEXT NOT NULL DEFAULT 'new', payment_method TEXT NOT NULL, subtotal_pence INTEGER NOT NULL,
        total_pence INTEGER NOT NULL, cash_tendered_pence INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (business_day, number));
      CREATE TABLE order_lines (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), item_id INTEGER REFERENCES items(id),
        name TEXT NOT NULL, station TEXT, quantity INTEGER NOT NULL, unit_price_pence INTEGER NOT NULL, line_total_pence INTEGER NOT NULL, notes TEXT);
      CREATE TABLE order_payments (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), method TEXT NOT NULL, amount_pence INTEGER NOT NULL,
        cash_tendered_pence INTEGER, card_payment_id TEXT, taken_by TEXT, at TEXT NOT NULL);
      INSERT INTO categories (id, name) VALUES (1, 'Cold Sandwiches'), (2, 'Hot Drinks');
      INSERT INTO items (id, category_id, name, price_pence) VALUES (1, 1, 'Cheese Sandwich', 395), (2, 2, 'Tea', 225);
      INSERT INTO orders VALUES (1, 1, '2026-12-01', 'takeaway', 'Sam', NULL, NULL, 'collected', 'cash', 620, 620, NULL, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z');
      INSERT INTO order_lines VALUES (1, 1, 1, 'Cheese Sandwich', 'counter', 1, 395, 395, NULL), (2, 1, 2, 'Tea', 'drinks', 1, 225, 225, NULL);`);
    old.close();
    const db = openDb(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const o = db.prepare('SELECT * FROM orders WHERE id = 1').get();
    assert.deepEqual([o.customer_name, o.total_pence, o.refunded_pence, o.customer_id], ['Sam', 620, 0, null]);
    // Takeaway lines were given the item's takeaway rate
    assert.deepEqual(db.prepare('SELECT vat_rate_bp FROM order_lines ORDER BY id').all().map((r) => r.vat_rate_bp), [0, 2000]);
    assert.ok(db.prepare('PRAGMA table_info(order_lines)').all().some((c) => c.name === 'removed_at'));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
