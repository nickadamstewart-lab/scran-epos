// SQLite storage for menu and orders. Prices are always stored in pence (GBP).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// pending_payment: waiting on the card reader; the kitchen never sees these
// scheduled: booked for a later time (scheduled_for); held off the kitchen screens until SCHEDULE_LEAD before it's due
export const ORDER_STATUSES = ['pending_payment', 'scheduled', 'new', 'preparing', 'ready', 'collected', 'cancelled'];
export const ORDER_TYPES = ['eat_in', 'takeaway', 'collection', 'delivery'];
// card/cash: paid in full at the till. split: several payments (see order_payments).
// comp: given free (manager's call, reason recorded). unpaid: pay later.
export const PAYMENT_METHODS = ['card', 'cash', 'split', 'comp', 'unpaid'];
export const DISCOUNT_KINDS = ['percent', 'amount'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  colour TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  name TEXT NOT NULL,
  description TEXT,
  price_pence INTEGER NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  -- which kitchen station should see this item on the KDS (kitchen, drinks, counter...)
  station TEXT,
  sold_out INTEGER NOT NULL DEFAULT 0
);

-- A group of choices, e.g. "Size" (pick exactly 1) or "Extras" (pick 0..5)
CREATE TABLE IF NOT EXISTS modifier_groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  min_select INTEGER NOT NULL DEFAULT 0,
  max_select INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS modifiers (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES modifier_groups(id),
  name TEXT NOT NULL,
  price_pence INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS item_modifier_groups (
  item_id INTEGER NOT NULL REFERENCES items(id),
  group_id INTEGER NOT NULL REFERENCES modifier_groups(id),
  sort INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, group_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,            -- ticket number shown to customer, resets daily
  business_day TEXT NOT NULL,         -- YYYY-MM-DD (Europe/London)
  order_type TEXT NOT NULL,           -- eat_in | takeaway | collection | delivery
  customer_name TEXT,
  customer_phone TEXT,
  delivery_address TEXT,
  table_ref TEXT,                     -- floor plan table label, e.g. "4"
  group_id INTEGER,                   -- linked orders share this (id of the group's first order)
  taken_by TEXT,                      -- staff id (KDS team list) of who took the order on the till
  discount_kind TEXT,                 -- percent | amount | comp
  discount_value INTEGER,             -- percent (1-100) or pence
  discount_pence INTEGER NOT NULL DEFAULT 0,
  discount_reason TEXT,
  void_reason TEXT,
  voided_by TEXT,
  voided_at TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'new', -- new | preparing | ready | collected | cancelled
  payment_method TEXT NOT NULL,       -- card | cash | unpaid
  subtotal_pence INTEGER NOT NULL,
  total_pence INTEGER NOT NULL,
  cash_tendered_pence INTEGER,
  card_checkout_id TEXT,              -- Square Terminal checkout
  card_payment_id TEXT,               -- Square payment id once approved
  paid_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (business_day, number)
);

-- Lines snapshot the name and price at time of sale so menu edits never change old orders
CREATE TABLE IF NOT EXISTS order_lines (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  item_id INTEGER REFERENCES items(id),
  name TEXT NOT NULL,
  station TEXT,
  quantity INTEGER NOT NULL,
  unit_price_pence INTEGER NOT NULL,  -- item price + modifiers, per unit
  line_total_pence INTEGER NOT NULL,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS order_line_modifiers (
  id INTEGER PRIMARY KEY,
  line_id INTEGER NOT NULL REFERENCES order_lines(id),
  modifier_id INTEGER REFERENCES modifiers(id),
  group_name TEXT NOT NULL,
  name TEXT NOT NULL,
  price_pence INTEGER NOT NULL
);

-- Every payment taken against an order. A split bill has several.
CREATE TABLE IF NOT EXISTS order_payments (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  method TEXT NOT NULL,               -- card | cash
  amount_pence INTEGER NOT NULL,
  cash_tendered_pence INTEGER,
  card_payment_id TEXT,
  card_fingerprint TEXT,              -- provider's id for the card (same card = same fingerprint); never the card number
  card_brand TEXT,
  card_last4 TEXT,
  taken_by TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_order ON order_payments(order_id);

-- Money given back. Each refund is against one payment; card refunds go back through Square where we can.
CREATE TABLE IF NOT EXISTS order_refunds (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  payment_id INTEGER NOT NULL REFERENCES order_payments(id),
  method TEXT NOT NULL,               -- cash | card
  amount_pence INTEGER NOT NULL,
  reason TEXT NOT NULL,
  refunded_by TEXT,                   -- staff id
  how TEXT NOT NULL,                  -- square | sumup (sent back to the card by the provider) | cash (from the till) | card_machine (staff did it on the card machine / Square app)
  square_refund_id TEXT,
  square_status TEXT,
  line_ids TEXT,                      -- JSON list of order line ids, when refunding items
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_order ON order_refunds(order_id);

-- Changes front of house made after the order went to the kitchen. changes = JSON list for the KDS banner.
CREATE TABLE IF NOT EXISTS order_amendments (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  at TEXT NOT NULL,
  amended_by TEXT,
  changes TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_amend_order ON order_amendments(order_id);

-- Status history: lets the KDS work out prep times later
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  status TEXT NOT NULL,
  at TEXT NOT NULL
);

-- Cafe floor plan. Coordinates are on a 1000 x 600 plan.
CREATE TABLE IF NOT EXISTS floor_tables (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,
  x INTEGER NOT NULL, y INTEGER NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL,
  shape TEXT NOT NULL DEFAULT 'rect', -- rect | round
  seats INTEGER NOT NULL DEFAULT 2,
  sort INTEGER NOT NULL DEFAULT 0
);

-- Simple key/value settings, e.g. deliveries_enabled
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Loyalty members: 1 sausage per full £10 in one order, 5 sausages = £5 off. Balances are worked out from orders.
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,          -- digits only, UK format starting 0
  email TEXT,
  marketing_ok INTEGER NOT NULL DEFAULT 0, -- agreed to emails from Scran
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_day ON orders(business_day);
`;

// Each migration runs once, in order, inside a transaction, and the database remembers how far it has got
// in PRAGMA user_version. Add new ones to the end; never edit or reorder one that has shipped.
// The starting subcategories for Cold Drinks (migration 7, and data/menu.seed.json for a new database)
const COLD_DRINK_GROUPS = {
  'Fizzy drinks': ['Coke', 'Diet Coke', 'Can of Sprite', 'Can of Fanta Orange', 'Can of Pepsi Max'],
  'Juices': ['Orange Juice', 'Oasis - Citrus Punch', 'Oasis - Summer Fruits', 'Fruit Shoot'],
  'Energy & sports': ['Red Bull', 'Lucozade Sport - Orange'],
};
const MIGRATIONS = [
  // 1: bring databases made before migrations were numbered up to the baseline (columns were added one by one then)
  { up(db) {
    const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    if (!cols('items').includes('sold_out')) db.exec('ALTER TABLE items ADD COLUMN sold_out INTEGER NOT NULL DEFAULT 0');
    const orderCols = cols('orders');
    for (const [col, type] of [['card_checkout_id', 'TEXT'], ['card_payment_id', 'TEXT'], ['paid_at', 'TEXT'], ['customer_phone', 'TEXT'], ['delivery_address', 'TEXT'], ['group_id', 'INTEGER'], ['taken_by', 'TEXT'], ['discount_kind', 'TEXT'], ['discount_value', 'INTEGER'],
      ['discount_pence', 'INTEGER NOT NULL DEFAULT 0'], ['discount_reason', 'TEXT'], ['void_reason', 'TEXT'], ['voided_by', 'TEXT'], ['voided_at', 'TEXT'],
      ['refunded_pence', 'INTEGER NOT NULL DEFAULT 0'], ['customer_id', 'INTEGER'], ['loyalty_reward_pence', 'INTEGER NOT NULL DEFAULT 0'], ['loyalty_sausages_used', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!orderCols.includes(col)) db.exec(`ALTER TABLE orders ADD COLUMN ${col} ${type}`);
    }
    if (!cols('order_lines').includes('removed_at')) db.exec('ALTER TABLE order_lines ADD COLUMN removed_at TEXT'); // removed by an amendment; kept for the KDS
    const payCols = cols('order_payments');
    for (const col of ['card_fingerprint', 'card_brand', 'card_last4']) if (!payCols.includes(col)) db.exec(`ALTER TABLE order_payments ADD COLUMN ${col} TEXT`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
      CREATE INDEX IF NOT EXISTS idx_payments_card ON order_payments(card_fingerprint);`);
  } },
  // 2: indexes on the columns that join tables together. SQLite doesn't index foreign keys by itself,
  // so without these every order read the whole order_lines and order_line_modifiers tables.
  { up(db) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_lines_order ON order_lines(order_id);
      CREATE INDEX IF NOT EXISTS idx_line_mods_line ON order_line_modifiers(line_id);
      CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id);
      CREATE INDEX IF NOT EXISTS idx_payments_at ON order_payments(at);
      CREATE INDEX IF NOT EXISTS idx_refunds_at ON order_refunds(at);
      CREATE INDEX IF NOT EXISTS idx_refunds_payment ON order_refunds(payment_id);
      CREATE INDEX IF NOT EXISTS idx_items_category ON items(category_id);
      CREATE INDEX IF NOT EXISTS idx_modifiers_group ON modifiers(group_id);
      CREATE INDEX IF NOT EXISTS idx_item_groups_group ON item_modifier_groups(group_id);`);
  } },
  // 3: VAT. Each item has a rate for eating in and one for takeaway (in basis points: 2000 = 20%), and every
  // order line keeps the rate it was sold at, like its price, so a later change never alters old sales.
  { up(db) {
    db.exec(`ALTER TABLE items ADD COLUMN vat_rate_bp INTEGER NOT NULL DEFAULT 2000;
      ALTER TABLE items ADD COLUMN takeaway_vat_rate_bp INTEGER NOT NULL DEFAULT 2000;
      ALTER TABLE order_lines ADD COLUMN vat_rate_bp INTEGER NOT NULL DEFAULT 2000;`);
    // The menu already loaded: cold food and milk drinks are zero-rated to take away (same as data/menu.seed.json)
    db.exec(`UPDATE items SET takeaway_vat_rate_bp = 0 WHERE category_id IN
        (SELECT id FROM categories WHERE name IN ('Desserts', 'Cookies', 'Milkshakes', 'Cold Sandwiches'));
      UPDATE items SET takeaway_vat_rate_bp = 0 WHERE name IN ('Iced Latte', 'Glass Of Milk');
      UPDATE items SET takeaway_vat_rate_bp = 2000 WHERE name = 'Caramel Shortbread';
      UPDATE order_lines SET vat_rate_bp = (SELECT i.takeaway_vat_rate_bp FROM items i WHERE i.id = order_lines.item_id)
        WHERE item_id IS NOT NULL AND order_id IN (SELECT id FROM orders WHERE order_type != 'eat_in');`);
  } },
  // 4: real foreign keys on orders.customer_id and orders.group_id. SQLite can't add a foreign key to an existing
  // column, so the orders table is rebuilt (SQLite's documented 12-step way) with the same columns and rows.
  { foreignKeysOff: true, up(db) {
    db.exec(`UPDATE orders SET customer_id = NULL WHERE customer_id IS NOT NULL AND customer_id NOT IN (SELECT id FROM customers);
      UPDATE orders SET group_id = NULL WHERE group_id IS NOT NULL AND group_id NOT IN (SELECT id FROM orders);
      CREATE TABLE orders_new (
        id INTEGER PRIMARY KEY,
        number INTEGER NOT NULL,
        business_day TEXT NOT NULL,
        order_type TEXT NOT NULL,
        customer_name TEXT,
        customer_phone TEXT,
        delivery_address TEXT,
        table_ref TEXT,
        group_id INTEGER REFERENCES orders(id),
        taken_by TEXT,
        discount_kind TEXT,
        discount_value INTEGER,
        discount_pence INTEGER NOT NULL DEFAULT 0,
        discount_reason TEXT,
        void_reason TEXT,
        voided_by TEXT,
        voided_at TEXT,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        payment_method TEXT NOT NULL,
        subtotal_pence INTEGER NOT NULL,
        total_pence INTEGER NOT NULL,
        cash_tendered_pence INTEGER,
        card_checkout_id TEXT,
        card_payment_id TEXT,
        paid_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        refunded_pence INTEGER NOT NULL DEFAULT 0,
        customer_id INTEGER REFERENCES customers(id),
        loyalty_reward_pence INTEGER NOT NULL DEFAULT 0,
        loyalty_sausages_used INTEGER NOT NULL DEFAULT 0,
        UNIQUE (business_day, number)
      );`);
    const cols = db.prepare('PRAGMA table_info(orders_new)').all().map((c) => c.name).join(', ');
    db.exec(`INSERT INTO orders_new (${cols}) SELECT ${cols} FROM orders;
      DROP TABLE orders;
      ALTER TABLE orders_new RENAME TO orders;
      CREATE INDEX idx_orders_status ON orders(status);
      CREATE INDEX idx_orders_day ON orders(business_day);
      CREATE INDEX idx_orders_customer ON orders(customer_id);
      CREATE INDEX idx_orders_group ON orders(group_id);
      CREATE INDEX idx_orders_created ON orders(created_at);`);
  } },
  // 5: cash up. One cash session per drawer count (its id is the Z number): float, paid in / out, the count,
  // over/short and the float left for tomorrow. See server/cashup.js.
  { up(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS cash_sessions (
      id INTEGER PRIMARY KEY,                  -- also the Z number
      opened_at TEXT NOT NULL,
      opened_by TEXT,                          -- staff id; null when the till opened itself on the first cash sale
      float_pence INTEGER NOT NULL,            -- what's in the drawer at the start
      float_carried_pence INTEGER NOT NULL,    -- what the last cash up said it left in the drawer
      float_confirmed INTEGER NOT NULL DEFAULT 0, -- 1 once someone has counted the float in the morning
      float_counts TEXT,                       -- JSON coin by coin, when the morning count was done that way
      closed_at TEXT,
      closed_by TEXT,
      counts TEXT,                             -- JSON { "2000": 3, "100": 7, ... } pence value => how many
      counted_pence INTEGER,
      expected_pence INTEGER,
      variance_pence INTEGER,                  -- counted - expected: positive is over, negative is short
      card_machine_pence INTEGER,              -- the card machine's own end-of-day total, if typed in
      next_float_pence INTEGER,                -- left in the drawer for tomorrow
      next_float_counts TEXT,                  -- JSON coin by coin of what was left
      banked_pence INTEGER,                    -- taken out to the safe / bank
      notes TEXT,
      summary TEXT                             -- JSON snapshot of the Z report at close, for reprints
    );
    CREATE INDEX IF NOT EXISTS idx_cash_sessions_closed ON cash_sessions(closed_at);
    
    CREATE TABLE IF NOT EXISTS cash_movements (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES cash_sessions(id),
      kind TEXT NOT NULL CHECK (kind IN ('paid_in', 'paid_out')),
      amount_pence INTEGER NOT NULL CHECK (amount_pence > 0),
      reason TEXT NOT NULL,
      by TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cash_movements_session ON cash_movements(session_id);`);
  } },
  // 6: menu fixes asked for by Nick. The BEST Sandwich gets "How would you like your bacon cooked?", and The Scranwich
  // gets bacon cooked, "Do you want to add anything?" and its own copy of the sauce question with Scran Sauce ticked.
  // A new database gets the same from data/menu.seed.json, so this only changes a menu that's already loaded.
  { up(db) {
    const item = (name) => db.prepare('SELECT id FROM items WHERE name = ? AND active = 1 ORDER BY id DESC LIMIT 1').get(name)?.id;
    // The group of that name that a live item already uses (a re-imported menu leaves old copies behind)
    const group = (name) => db.prepare(`SELECT g.id FROM modifier_groups g JOIN item_modifier_groups l ON l.group_id = g.id
      JOIN items i ON i.id = l.item_id WHERE i.active = 1 AND g.name = ? ORDER BY g.id DESC LIMIT 1`).get(name)?.id;
    const setGroups = (itemId, groupIds) => {
      db.prepare('DELETE FROM item_modifier_groups WHERE item_id = ?').run(itemId);
      const ins = db.prepare('INSERT INTO item_modifier_groups (item_id, group_id, sort) VALUES (?, ?, ?)');
      groupIds.forEach((g, i) => ins.run(itemId, g, i));
    };
    const best = item('BEST Sandwich'), scranwich = item('The Scranwich');
    const bacon = group('How would you like your bacon cooked?'), add = group('Do you want to add anything?'), sauce = group('Would you like any sauce?');
    if (best && bacon) {
      const now = db.prepare('SELECT l.group_id, g.name FROM item_modifier_groups l JOIN modifier_groups g ON g.id = l.group_id WHERE l.item_id = ? ORDER BY l.sort').all(best);
      if (!now.some((r) => r.group_id === bacon)) {
        const ids = now.map((r) => r.group_id);
        const after = now.findIndex((r) => r.name === 'Would you like Lurpack butter?');
        ids.splice(after >= 0 ? after + 1 : ids.length, 0, bacon);
        setGroups(best, ids);
      }
    }
    if (scranwich && bacon && add && sauce) {
      const g = db.prepare('SELECT * FROM modifier_groups WHERE id = ?').get(sauce);
      const copy = Number(db.prepare('INSERT INTO modifier_groups (name, min_select, max_select) VALUES (?, ?, ?)').run(g.name, g.min_select, g.max_select).lastInsertRowid);
      const opts = db.prepare('SELECT * FROM modifiers WHERE group_id = ? AND active = 1 ORDER BY sort').all(sauce);
      const insMod = db.prepare('INSERT INTO modifiers (group_id, name, price_pence, sort, is_default) VALUES (?, ?, ?, ?, ?)');
      for (const o of opts) insMod.run(copy, o.name, o.price_pence, o.sort, o.name === 'Scran Sauce' ? 1 : 0);
      setGroups(scranwich, [bacon, add, copy]);
    }
  } },
  // 7: subcategories inside a category, e.g. Cold Drinks → Fizzy drinks / Juices / Energy & sports. The till shows each
  // as a folder tile that opens on a tap. Items with no subcategory show as normal. Sets up Cold Drinks to start with.
  { up(db) {
    if (!db.prepare('PRAGMA table_info(items)').all().some((c) => c.name === 'subgroup')) db.exec('ALTER TABLE items ADD COLUMN subgroup TEXT');
    const cat = db.prepare("SELECT id FROM categories WHERE name = 'Cold Drinks' AND active = 1 ORDER BY id DESC LIMIT 1").get()?.id;
    if (!cat) return;
    const put = db.prepare('UPDATE items SET subgroup = ? WHERE category_id = ? AND active = 1 AND name = ?');
    for (const [group, names] of Object.entries(COLD_DRINK_GROUPS)) for (const n of names) put.run(group, cat, n);
  } },
  // 8: loyalty moved over from Square. Sausage balances still come from orders, plus loyalty_adjustments: sausages
  // added (or taken away) by hand or by an import, e.g. "4 sausages, imported from Square". Each import row has a
  // source_ref (the Square loyalty account id) so running the import twice adds nothing twice.
  // Members also keep a summary of their Square history for the "Welcome back" card.
  { up(db) {
    const cols = db.prepare('PRAGMA table_info(customers)').all().map((c) => c.name);
    for (const [col, type] of [['square_customer_id', 'TEXT'], ['square_since', 'TEXT'], // when they joined Square Loyalty
      ['square_sausages_earned', 'INTEGER'], // lifetime, on Square
      ['square_visits', 'INTEGER'], // visits that earned sausages on Square
      ['square_last_visit', 'TEXT']]) if (!cols.includes(col)) db.exec(`ALTER TABLE customers ADD COLUMN ${col} ${type}`);
    db.exec(`CREATE TABLE IF NOT EXISTS loyalty_adjustments (
        id INTEGER PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        sausages INTEGER NOT NULL,           -- added (positive) or taken away (negative)
        at TEXT NOT NULL,                    -- added sausages expire LOYALTY.expiry_months after this
        reason TEXT NOT NULL,
        source_ref TEXT UNIQUE               -- e.g. square:<loyalty account id>
      );
      CREATE INDEX IF NOT EXISTS idx_adjustments_customer ON loyalty_adjustments(customer_id);`);
  } },
  // 9: stock counts, e.g. 9 cheesecakes. NULL = not counted (just in stock or sold out, as before). A count goes down
  // as orders are taken, back up when they're voided or amended down, and the item is sold out at 0.
  { up(db) {
    if (!db.prepare('PRAGMA table_info(items)').all().some((c) => c.name === 'stock_count')) db.exec('ALTER TABLE items ADD COLUMN stock_count INTEGER');
  } },
  // 10: where an order came from: NULL = the till, 'ai_telephone' = the AI phone agent, 'online' = scran.cafe/order (for reports)
  { up(db) {
    if (!db.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'source')) db.exec('ALTER TABLE orders ADD COLUMN source TEXT');
  } },
  // 11: scheduled orders. scheduled_for = when the customer wants it (ISO time); released_at = when it went to the
  // kitchen screens (the lead time before it's due, or straight away if that's already passed)
  { up(db) {
    const cols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
    if (!cols.includes('scheduled_for')) db.exec('ALTER TABLE orders ADD COLUMN scheduled_for TEXT');
    if (!cols.includes('released_at')) db.exec('ALTER TABLE orders ADD COLUMN released_at TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)');
  } },
  // 12: menu fixes asked for by Nick (Dec 2026). The only milks are Whole Milk, Skimmed and Oat: the others are switched
  // off, not deleted, so old orders still read right. Bacon is Lightly done, Regular (ticked to start with) or Well done.
  // Fried White Sliced Bread and Eggy Breadcake are off the bread choices.
  // Chopped Tomato Juice is for sandwiches, so breakfasts and things on toast get their own copy of the extras without it.
  // The only swaps are beans for tomatoes or tomatoes for beans, one or the other.
  // Nothing is sold in twos on Extras & Sides, as you just add another: one sausage, rasher or slice of fried bread each.
  // A rasher of bacon is £1, as a side or as an extra. Things on toast come on white or brown, so they get their own bread question.
  // A new database gets the same from data/menu.seed.json.
  { up(db) {
    const live = `active = 1 AND group_id IN (SELECT id FROM modifier_groups WHERE name = 'Milk Choice')`;
    db.exec(`UPDATE modifiers SET name = 'Whole Milk' WHERE ${live} AND name = 'Whole';
      UPDATE modifiers SET active = 0 WHERE ${live} AND name NOT IN ('Whole Milk', 'Skimmed', 'Oat');`);
    db.exec(`UPDATE modifiers SET active = 0 WHERE active = 1 AND name IN ('Fried White Sliced Bread', 'Eggy Breadcake')
      AND group_id IN (SELECT id FROM modifier_groups WHERE name = 'What type of bread would you like?')`);
    const inCat = (cat) => `active = 1 AND category_id IN (SELECT id FROM categories WHERE active = 1 AND name = '${cat}')`;
    const bacon2 = db.prepare(`SELECT id FROM items WHERE ${inCat('Extras & Sides')} AND name = '2 Rashers of Bacon'`).get()?.id;
    const bacon1 = db.prepare(`SELECT id FROM items WHERE ${inCat('Extras & Sides')} AND name = '1 Rasher of Bacon'`).get()?.id;
    if (bacon1 && bacon2) db.prepare('INSERT OR IGNORE INTO item_modifier_groups (item_id, group_id, sort) SELECT ?, group_id, sort FROM item_modifier_groups WHERE item_id = ?').run(bacon1, bacon2);
    db.exec(`UPDATE items SET active = 0 WHERE ${inCat('Extras & Sides')} AND name IN ('2 Scran Sausages', '2 Rashers of Bacon');
      UPDATE items SET active = 0 WHERE ${inCat('Toast & Light Bites')} AND name = 'Fried Bread - 2 Slices';
      UPDATE items SET name = 'Slice of Fried Bread', price_pence = price_pence / 2 WHERE ${inCat('Extras & Sides')} AND name = 'Fried Bread - 2 Slices';
      UPDATE items SET name = 'Scran Sausage' WHERE ${inCat('Extras & Sides')} AND name = '1 Scran Sausage';
      UPDATE items SET name = 'Rasher of Bacon' WHERE ${inCat('Extras & Sides')} AND name = '1 Rasher of Bacon';
      UPDATE items SET name = 'Slice of Spam' WHERE ${inCat('Extras & Sides')} AND name = '1 Slice of Spam';`);
    const swaps = "SELECT id FROM modifier_groups WHERE name = 'Do you want to swap anything?'";
    db.exec(`UPDATE modifiers SET active = 0 WHERE group_id IN (${swaps}) AND name NOT IN ('Beans for Chopped Tomatoes', 'Chopped Tomatoes for Beans');
      UPDATE modifier_groups SET max_select = 1 WHERE id IN (${swaps});`);
    const put = db.prepare('INSERT INTO modifiers (group_id, name, price_pence, sort, is_default) VALUES (?, ?, 0, 1, 1)');
    for (const { id } of db.prepare("SELECT id FROM modifier_groups WHERE name = 'How would you like your bacon cooked?'").all()) {
      const now = db.prepare('SELECT name FROM modifiers WHERE group_id = ? AND active = 1').all(id).map((m) => m.name);
      if (!now.includes('Lightly done') || now.includes('Regular')) continue; // an old copy, or already done by hand on the till
      db.prepare("UPDATE modifiers SET is_default = 0, sort = CASE name WHEN 'Lightly done' THEN 0 ELSE sort + 2 END WHERE group_id = ?").run(id);
      put.run(id, 'Regular');
    }
    // Give some of a question's items their own copy of it, with only the choices that fit them
    const splitOff = (question, has, whichItems, whichChoices) => {
      const groups = db.prepare(`SELECT * FROM modifier_groups WHERE name = ? AND id IN (SELECT group_id FROM modifiers WHERE name = ? AND active = 1)`).all(question, has);
      for (const g of groups) {
        const items = db.prepare(`SELECT i.id FROM items i JOIN item_modifier_groups l ON l.item_id = i.id WHERE l.group_id = ? AND i.active = 1 AND (${whichItems})`).all(g.id);
        if (!items.length) continue;
        const copy = Number(db.prepare('INSERT INTO modifier_groups (name, min_select, max_select) VALUES (?, ?, ?)').run(g.name, g.min_select, g.max_select).lastInsertRowid);
        db.prepare(`INSERT INTO modifiers (group_id, name, price_pence, sort, is_default) SELECT ?, name, price_pence, sort, is_default FROM modifiers
          WHERE group_id = ? AND active = 1 AND (${whichChoices}) ORDER BY sort, id`).run(copy, g.id);
        for (const i of items) db.prepare('UPDATE item_modifier_groups SET group_id = ? WHERE item_id = ? AND group_id = ?').run(copy, i.id, g.id);
      }
    };
    splitOff('Do you want to add anything?', 'Chopped Tomato Juice', "i.name LIKE '%Breakfast' OR i.name LIKE '% on Toast'", "name <> 'Chopped Tomato Juice'");
    splitOff('What type of bread would you like?', 'White Sliced Bread', "i.name LIKE '% on Toast' OR i.name = 'Toast - 2 Slices'", "name IN ('White Sliced Bread', 'Brown Sliced Bread')");
    db.exec(`UPDATE items SET price_pence = 100 WHERE ${inCat('Extras & Sides')} AND name = 'Rasher of Bacon';
      UPDATE modifiers SET price_pence = 100 WHERE active = 1 AND name = '1 Bacon' AND group_id IN (SELECT id FROM modifier_groups WHERE name = 'Do you want to add anything?');`);
  } },
];
export const SCHEMA_VERSION = MIGRATIONS.length;

function migrate(db) {
  let version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > MIGRATIONS.length) throw new Error(`The database is version ${version} but this code only knows up to ${MIGRATIONS.length}. Deploy newer code.`);
  for (; version < MIGRATIONS.length; version++) {
    const m = MIGRATIONS[version];
    if (m.foreignKeysOff) db.exec('PRAGMA foreign_keys = OFF'); // can't be changed inside a transaction
    try {
      tx(db, () => {
        m.up(db);
        const bad = db.prepare('PRAGMA foreign_key_check').all();
        if (bad.length) throw new Error(`Migration ${version + 1} left ${bad.length} broken references, e.g. ${JSON.stringify(bad[0])}`);
        db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    } finally {
      if (m.foreignKeysOff) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // busy_timeout: a script opening the same file while the app runs waits for its turn instead of failing
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  // The baseline tables (version 0); migrations take it from there
  if (db.prepare('PRAGMA user_version').get().user_version === 0) db.exec(SCHEMA);
  migrate(db);
  if (db.prepare('SELECT COUNT(*) AS n FROM floor_tables').get().n === 0) setTables(db, DEFAULT_TABLES);
  return db;
}

export function londonDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}
/** The UK clock time of a moment, as HH:MM. */
export const londonHHMM = (date) => date.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** The moment it's HH:MM on a date in the UK ('2026-12-10', '12:30'). */
export function londonTime(date, hhmm) {
  const guess = Date.parse(`${date}T${hhmm}:00Z`);
  // The UK is on GMT or BST (an hour ahead): keep whichever reads back as the wanted clock time
  for (const off of [0, 60]) {
    const d = new Date(guess - off * 60000);
    if (londonDay(d) === date && londonHHMM(d) === hhmm) return d;
  }
  return new Date(guess - 60 * 60000); // the hour skipped when the clocks go forward
}

function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------- Menu ----------

export function getMenu(db) {
  const categories = db.prepare('SELECT * FROM categories WHERE active = 1 ORDER BY sort, id').all();
  const items = db.prepare('SELECT * FROM items WHERE active = 1 ORDER BY sort, id').all();
  const groups = db.prepare('SELECT * FROM modifier_groups ORDER BY id').all();
  const mods = db.prepare('SELECT * FROM modifiers WHERE active = 1 ORDER BY sort, id').all();
  const links = db.prepare('SELECT * FROM item_modifier_groups ORDER BY sort').all();

  const groupMap = new Map(groups.map((g) => [g.id, { ...g, modifiers: [] }]));
  for (const m of mods) groupMap.get(m.group_id)?.modifiers.push({
    id: m.id, name: m.name, price_pence: m.price_pence, is_default: !!m.is_default,
  });

  const itemGroups = new Map();
  for (const l of links) {
    if (!itemGroups.has(l.item_id)) itemGroups.set(l.item_id, []);
    itemGroups.get(l.item_id).push(l.group_id);
  }

  return {
    categories: categories.map((c) => ({
      id: c.id, name: c.name, colour: c.colour,
      items: items.filter((i) => i.category_id === c.id).map((i) => ({
        id: i.id, name: i.name, description: i.description, subgroup: i.subgroup || null,
        price_pence: i.price_pence, station: i.station, sold_out: !!i.sold_out, stock_count: i.stock_count ?? null, vat_rate_bp: i.vat_rate_bp, takeaway_vat_rate_bp: i.takeaway_vat_rate_bp,
        modifier_groups: (itemGroups.get(i.id) || []).map((gid) => groupMap.get(gid)).filter(Boolean),
      })),
    })),
  };
}

// Replace the whole menu from a JSON document (see data/menu.seed.json for the shape)
export function importMenu(db, menu) {
  return tx(db, () => {
    // Soft-delete the old menu so past order lines keep valid item ids; links are rebuilt.
    db.exec('UPDATE categories SET active = 0; UPDATE items SET active = 0; UPDATE modifiers SET active = 0;');
    db.exec('DELETE FROM item_modifier_groups');

    const groupIds = new Map();
    const insGroup = db.prepare('INSERT INTO modifier_groups (name, min_select, max_select) VALUES (?, ?, ?)');
    const insMod = db.prepare('INSERT INTO modifiers (group_id, name, price_pence, sort, is_default) VALUES (?, ?, ?, ?, ?)');
    for (const [key, g] of Object.entries(menu.modifier_groups || {})) {
      const { lastInsertRowid: gid } = insGroup.run(g.name, g.min ?? 0, g.max ?? 1);
      groupIds.set(key, Number(gid));
      (g.options || []).forEach((o, i) => insMod.run(gid, o.name, toPence(o.price ?? 0), i, o.default ? 1 : 0));
    }

    const insCat = db.prepare('INSERT INTO categories (name, colour, sort) VALUES (?, ?, ?)');
    const insItem = db.prepare(`INSERT INTO items (category_id, name, description, price_pence, sort, station, sold_out, vat_rate_bp, takeaway_vat_rate_bp, subgroup)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insLink = db.prepare('INSERT INTO item_modifier_groups (item_id, group_id, sort) VALUES (?, ?, ?)');
    (menu.categories || []).forEach((c, ci) => {
      const { lastInsertRowid: cid } = insCat.run(c.name, c.colour ?? null, ci);
      (c.items || []).forEach((it, ii) => {
        // VAT in percent, on the item or its category. Eating in is always standard rate in UK catering;
        // takeaway can differ (cold food is usually zero-rated), so it has its own rate that defaults to the eat-in one.
        const vat = vatBp(it.vat ?? c.vat ?? 20, it.name);
        const takeaway = vatBp(it.takeaway_vat ?? c.takeaway_vat ?? (it.vat ?? c.vat ?? 20), it.name);
        const { lastInsertRowid: iid } = insItem.run(cid, it.name, it.description ?? null, toPence(it.price), ii, it.station ?? c.station ?? null, it.sold_out ? 1 : 0, vat, takeaway, cleanSubgroup(it.subgroup));
        (it.modifiers || []).forEach((key, gi) => {
          const gid = groupIds.get(key);
          if (!gid) throw new Error(`Item "${it.name}" uses unknown modifier group "${key}"`);
          insLink.run(iid, gid, gi);
        });
      });
    });
  });
}

// "  fizzy   drinks " → "fizzy drinks"; blank → null (no subcategory)
export function cleanSubgroup(v) {
  const t = String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  return t || null;
}

function toPence(pounds) {
  return Math.round(Number(pounds) * 100);
}

// UK VAT rates: standard 20%, reduced 5%, zero 0%. Stored in basis points (2000 = 20%).
export const VAT_RATES_BP = [2000, 500, 0];
function vatBp(percent, what) {
  const bp = Math.round(Number(percent) * 100);
  if (!VAT_RATES_BP.includes(bp)) throw new OrderError(`${what}: VAT must be 20, 5 or 0 (got ${percent})`);
  return bp;
}

export function setItemSoldOut(db, id, soldOut) {
  const res = db.prepare('UPDATE items SET sold_out = ?, stock_count = NULL WHERE id = ? AND active = 1').run(soldOut ? 1 : 0, id);
  return res.changes > 0;
}

// Stock for one item: 'in' (in stock, not counted), 'out' (sold out) or 'count' with a number (sold out at 0)
export function setItemStock(db, id, { mode, count } = {}) {
  const item = db.prepare('SELECT * FROM items WHERE id = ? AND active = 1').get(Number(id));
  if (!item) throw Object.assign(new OrderError('That item is no longer on the menu'), { status: 404 });
  if (mode === 'in') db.prepare('UPDATE items SET sold_out = 0, stock_count = NULL WHERE id = ?').run(item.id);
  else if (mode === 'out') db.prepare('UPDATE items SET sold_out = 1, stock_count = NULL WHERE id = ?').run(item.id);
  else if (mode === 'count') {
    const n = Number(count);
    if (!Number.isInteger(n) || n < 0 || n > 9999) throw new OrderError('Enter how many there are, e.g. 9');
    db.prepare('UPDATE items SET sold_out = ?, stock_count = ? WHERE id = ?').run(n === 0 ? 1 : 0, n, item.id);
  } else throw new OrderError('Choose in stock, out of stock or a number');
  return getMenu(db);
}

// needs: Map(item_id → how many more this change uses; negative gives some back). Throws if a counted item would go below 0.
export function checkStock(db, needs) {
  const get = db.prepare('SELECT name, stock_count FROM items WHERE id = ?');
  for (const [itemId, n] of needs) {
    if (n <= 0) continue;
    const it = get.get(itemId);
    if (it && it.stock_count != null && n > it.stock_count) {
      throw new OrderError(it.stock_count === 0 ? `${it.name} is sold out` : `Only ${it.stock_count} ${it.name} left`);
    }
  }
}
function applyStock(db, needs) {
  const up = db.prepare(`UPDATE items SET stock_count = MAX(stock_count - ?, 0), sold_out = CASE WHEN stock_count - ? <= 0 THEN 1 ELSE 0 END
    WHERE id = ? AND stock_count IS NOT NULL`);
  for (const [itemId, n] of needs) if (n) up.run(n, n, itemId);
}
const addNeed = (needs, itemId, n) => { if (itemId != null && n) needs.set(itemId, (needs.get(itemId) || 0) + n); return needs; };
// What a cancelled order gives back
function returnStock(db, o) {
  const needs = new Map();
  for (const l of o.lines) if (!l.removed_at) addNeed(needs, l.item_id, -l.quantity);
  applyStock(db, needs);
}
// A fingerprint of every counted item, so the server can tell tills when an order changed the counts
export function stockSignature(db) {
  return db.prepare('SELECT group_concat(id || \':\' || stock_count || \':\' || sold_out) AS s FROM items WHERE stock_count IS NOT NULL').get().s || '';
}

// A custom item from the till, saved into a category so it can be picked next time. It goes to the end of the
// category, the kitchen station and VAT rates most used by that category's items.
export function addMenuItem(db, { category_id, name, price_pence, subgroup } = {}) {
  const cat = db.prepare('SELECT * FROM categories WHERE id = ? AND active = 1').get(Number(category_id));
  if (!cat) throw new OrderError('Choose a category for the item');
  const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!clean) throw new OrderError('Give the item a name');
  const price = Number(price_pence);
  if (!Number.isInteger(price) || price < 0 || price > 100000) throw new OrderError('Enter a price, e.g. 2.50');
  const dup = db.prepare('SELECT * FROM items WHERE category_id = ? AND active = 1 AND lower(name) = lower(?)').get(cat.id, clean);
  if (dup) throw new OrderError(`${dup.name} is already in ${cat.name} at £${(dup.price_pence / 100).toFixed(2)}`);
  const usual = (col) => db.prepare(`SELECT ${col} AS v FROM items WHERE category_id = ? AND active = 1 GROUP BY ${col} ORDER BY COUNT(*) DESC LIMIT 1`).get(cat.id)?.v;
  const vat = usual('vat_rate_bp') ?? 2000, takeaway = usual('takeaway_vat_rate_bp') ?? vat;
  const sort = (db.prepare('SELECT MAX(sort) AS m FROM items WHERE category_id = ?').get(cat.id).m ?? -1) + 1;
  const { lastInsertRowid } = db.prepare(`INSERT INTO items (category_id, name, price_pence, sort, station, vat_rate_bp, takeaway_vat_rate_bp, subgroup)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(cat.id, clean, price, sort, usual('station') ?? null, vat, takeaway, cleanSubgroup(subgroup));
  const menu = getMenu(db);
  return { menu, item: menu.categories.flatMap((c) => c.items).find((i) => i.id === Number(lastInsertRowid)) };
}

// The till's category list, top to bottom. ids must be exactly the live categories, in the new order.
export function setCategoryOrder(db, ids) {
  const live = db.prepare('SELECT id FROM categories WHERE active = 1').all().map((r) => r.id);
  const want = (Array.isArray(ids) ? ids : []).map(Number);
  if (want.length !== live.length || new Set(want).size !== want.length || !want.every((id) => live.includes(id))) {
    throw new OrderError('The category list has changed. Reload the till and try again.');
  }
  tx(db, () => { const up = db.prepare('UPDATE categories SET sort = ? WHERE id = ?'); want.forEach((id, i) => up.run(i, id)); });
  return getMenu(db);
}

// Puts a category's items in the order given (every live item in it, each once)
// subgroups (optional): { itemId: 'Fizzy drinks' | null } moves items into or out of a subcategory at the same time
export function setItemOrder(db, categoryId, ids, subgroups = null) {
  const live = db.prepare('SELECT id FROM items WHERE category_id = ? AND active = 1').all(Number(categoryId)).map((r) => r.id);
  const want = (Array.isArray(ids) ? ids : []).map(Number);
  if (!live.length || want.length !== live.length || new Set(want).size !== want.length || !want.every((id) => live.includes(id))) {
    throw new OrderError('The items have changed. Reload the till and try again.');
  }
  const moves = Object.entries(subgroups && typeof subgroups === 'object' ? subgroups : {}).map(([id, g]) => [Number(id), cleanSubgroup(g)]);
  if (moves.some(([id]) => !live.includes(id))) throw new OrderError('The items have changed. Reload the till and try again.');
  tx(db, () => {
    const up = db.prepare('UPDATE items SET sort = ? WHERE id = ?'); want.forEach((id, i) => up.run(i, id));
    const sub = db.prepare('UPDATE items SET subgroup = ? WHERE id = ?'); for (const [id, g] of moves) sub.run(g, id);
  });
  return getMenu(db);
}

// ---------- Orders ----------

export class OrderError extends Error {
  constructor(msg) { super(msg); this.status = 400; }
}

// Eat in pays the item's eat-in VAT rate; takeaway, collection and delivery pay its takeaway rate
const lineVatBp = (item, orderType) => (orderType === 'eat_in' ? item.vat_rate_bp : item.takeaway_vat_rate_bp) ?? 2000;

function insertLine(db, orderId, l, orderType) {
  const { lastInsertRowid } = db.prepare(`INSERT INTO order_lines
    (order_id, item_id, name, station, quantity, unit_price_pence, line_total_pence, notes, vat_rate_bp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(orderId, l.item.id ?? null, l.item.name, l.item.station, l.qty, l.unit, l.total, l.notes, lineVatBp(l.item, orderType));
  const insMod = db.prepare(`INSERT INTO order_line_modifiers (line_id, modifier_id, group_name, name, price_pence) VALUES (?, ?, ?, ?, ?)`);
  for (const m of l.mods) insMod.run(Number(lastInsertRowid), m.id, m.group_name, m.name, m.price_pence);
  return Number(lastInsertRowid);
}

/** Prices one order line from the menu (or a custom open-price line). Throws OrderError if it isn't valid. */
export function priceLine(db, line, { allowSoldOut = false } = {}) {
  const getItem = db.prepare('SELECT * FROM items WHERE id = ? AND active = 1');
  const getLinks = db.prepare(`SELECT g.* FROM item_modifier_groups l JOIN modifier_groups g ON g.id = l.group_id WHERE l.item_id = ?`);
  const getMod = db.prepare('SELECT m.*, g.name AS group_name FROM modifiers m JOIN modifier_groups g ON g.id = m.group_id WHERE m.id = ? AND m.active = 1');
  {
    // Open-price item for anything not on the menu
    if (line.item_id == null && line.custom_name != null) {
      const name = String(line.custom_name).trim().slice(0, 60);
      const price = Number(line.custom_price_pence);
      const qty = Number(line.quantity ?? 1);
      if (!name) throw new OrderError('Custom item needs a name');
      if (!Number.isInteger(price) || price < 0 || price > 50000) throw new OrderError(`Bad price for ${name}`);
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new OrderError(`Bad quantity for ${name}`);
      // Custom items are standard rated unless the till says otherwise (e.g. 0 for a cold takeaway item)
      const vat = line.custom_vat_rate_bp == null ? 2000 : Number(line.custom_vat_rate_bp);
      if (!VAT_RATES_BP.includes(vat)) throw new OrderError(`Bad VAT rate for ${name}`);
      return { item: { id: null, name, station: line.station || 'kitchen', vat_rate_bp: vat, takeaway_vat_rate_bp: vat }, qty, mods: [], unit: price, total: price * qty, notes: line.notes?.trim() || null };
    }
    const item = getItem.get(line.item_id);
    if (!item) throw new OrderError(`Unknown item ${line.item_id}`);
    if (item.sold_out && !allowSoldOut) throw new OrderError(`${item.name} is sold out`);
    const qty = Number(line.quantity ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new OrderError(`Bad quantity for ${item.name}`);

    const groups = getLinks.all(item.id);
    const allowed = new Set(groups.map((g) => g.id));
    const mods = (line.modifier_ids || []).map((id) => {
      const m = getMod.get(id);
      if (!m || !allowed.has(m.group_id)) throw new OrderError(`Option ${id} is not available on ${item.name}`);
      return m;
    });
    for (const g of groups) {
      const n = mods.filter((m) => m.group_id === g.id).length;
      if (n < g.min_select) throw new OrderError(`${item.name}: choose at least ${g.min_select} from ${g.name}`);
      if (n > g.max_select) throw new OrderError(`${item.name}: choose at most ${g.max_select} from ${g.name}`);
    }
    const unit = item.price_pence + mods.reduce((s, m) => s + m.price_pence, 0);
    return { item, qty, mods, unit, total: unit * qty, notes: line.notes?.trim() || null };
  }
}

// ---------- Scheduled orders ----------
// The customer picks a time (collection, delivery or eat-in). The order shows on the till's Orders straight away,
// and goes to the kitchen and front-of-house screens scheduled_lead_minutes (30) before it's due.

/** When a scheduled order goes to the kitchen screens. */
export const releaseTime = (db, scheduledFor) => new Date(Date.parse(scheduledFor) - getSettings(db).scheduled_lead_minutes * 60000);
const heldBack = (db, scheduledFor, now) => !!scheduledFor && releaseTime(db, scheduledFor) > now;

/** Check a requested time (ISO). Returns it as ISO, or null for "as soon as possible". */
export function checkScheduledFor(db, value, now = new Date()) {
  if (value == null || value === '') return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw new OrderError('Pick a time for the scheduled order');
  if (t < now.getTime() - 60000) throw new OrderError('That time has already gone. Pick a later time.');
  const days = getSettings(db).scheduled_days_ahead;
  if (londonDay(new Date(t)) > londonDay(new Date(now.getTime() + days * 86400000))) throw new OrderError(`Orders can only be scheduled up to ${days} days ahead`);
  return new Date(t).toISOString();
}

/** Send a scheduled order to the kitchen screens now. */
export function releaseOrder(db, id, now = new Date()) {
  const o = db.prepare('SELECT status FROM orders WHERE id = ?').get(id);
  if (!o) return null;
  if (o.status !== 'scheduled') throw new OrderError('That order is not waiting for its time');
  const ts = now.toISOString();
  db.prepare("UPDATE orders SET status = 'new', released_at = ?, updated_at = ? WHERE id = ?").run(ts, ts, id);
  db.prepare("INSERT INTO order_events (order_id, status, at) VALUES (?, 'new', ?)").run(id, ts);
  return getOrder(db, id);
}

/** Scheduled orders whose time to go to the kitchen has come. Returns the orders released. */
export function releaseDueOrders(db, now = new Date()) {
  const cutoff = new Date(now.getTime() + getSettings(db).scheduled_lead_minutes * 60000).toISOString();
  return db.prepare("SELECT id FROM orders WHERE status = 'scheduled' AND scheduled_for <= ? ORDER BY scheduled_for, id").all(cutoff)
    .map((r) => releaseOrder(db, r.id, now));
}

/**
 * Change when a scheduled order is wanted (or schedule an order not yet started for later).
 * It's held back or sent to the kitchen to suit the new time. A new day gets that day's next ticket number.
 */
export function rescheduleOrder(db, id, when, now = new Date()) {
  const o = getOrder(db, id);
  if (!o) return null;
  if (!['scheduled', 'pending_payment', 'new'].includes(o.status)) throw new OrderError('The kitchen has started this order, so its time can’t be changed');
  const at = checkScheduledFor(db, when, now);
  if (!at) throw new OrderError('Pick a time for the scheduled order');
  const ts = now.toISOString();
  return tx(db, () => {
    const day = londonDay(new Date(at));
    let number = o.number;
    if (day !== o.business_day) number = db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM orders WHERE business_day = ?').get(day).n;
    const held = heldBack(db, at, now);
    const status = o.status === 'pending_payment' ? o.status : held ? 'scheduled' : 'new';
    const released = status === 'new' ? (o.status === 'new' ? o.released_at || ts : ts) : null;
    db.prepare('UPDATE orders SET scheduled_for = ?, business_day = ?, number = ?, status = ?, released_at = ?, updated_at = ? WHERE id = ?')
      .run(at, day, number, status, released, ts, id);
    if (status !== o.status) db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(id, status, ts);
    return getOrder(db, id);
  });
}

/**
 * Create an order. Prices are always recalculated server-side from the menu;
 * the client only sends ids, quantities and notes.
 * input: { order_type, customer_name?, table_ref?, notes?, payment_method, cash_tendered_pence?,
 *          lines: [{ item_id, quantity, modifier_ids: [], notes? }] }
 */
export function createOrder(db, input, now = new Date(), { awaitCard = false } = {}) {
  // Split bills are paid afterwards in parts, so they wait like card-reader orders
  const awaitPayment = awaitCard || input.payment_method === 'split';
  if (!ORDER_TYPES.includes(input.order_type)) throw new OrderError('order_type must be eat_in, takeaway or collection');
  if (!String(input.customer_name ?? '').trim()) throw new OrderError('Every order needs a customer name');
  if (input.table_ref != null && String(input.table_ref).trim() !== '') {
    if (!db.prepare('SELECT 1 FROM floor_tables WHERE label = ?').get(String(input.table_ref).trim())) throw new OrderError(`No table called ${input.table_ref}`);
  }
  if (input.link_to_order_id != null) openOrderForLink(db, Number(input.link_to_order_id));
  const scheduledFor = checkScheduledFor(db, input.scheduled_for, now);
  const held = heldBack(db, scheduledFor, now);
  if (input.order_type === 'delivery') {
    if (!getSettings(db).deliveries_enabled) throw new OrderError('Deliveries are switched off');
    if (!input.customer_name?.trim() || !input.customer_phone?.trim() || !input.delivery_address?.trim()) {
      throw new OrderError('Delivery orders need a name, phone number and address');
    }
  }
  if (!PAYMENT_METHODS.includes(input.payment_method)) throw new OrderError('payment_method must be card, cash, split, comp or unpaid');
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new OrderError('Order has no items');
  const member = input.customer_id != null ? getCustomer(db, Number(input.customer_id), now) : null;
  if (input.customer_id != null && !member) throw new OrderError('Unknown loyalty member');
  if (input.use_loyalty_reward && !member) throw new OrderError('Choose the loyalty member first');
  if (input.use_loyalty_reward && input.payment_method === 'comp') throw new OrderError('A comped bill does not need the loyalty reward');
  if (input.use_loyalty_reward && member.sausages < LOYALTY.sausages_for_reward) {
    throw new OrderError(`${member.name} has ${member.sausages} of ${LOYALTY.sausages_for_reward} sausages, not enough for the reward yet`);
  }

  const priced = input.lines.map((line) => priceLine(db, line));
  const stockNeeds = new Map(); for (const l of priced) addNeed(stockNeeds, l.item.id, l.qty);
  checkStock(db, stockNeeds);

  const subtotal = priced.reduce((s, l) => s + l.total, 0);
  // UK menu prices are VAT-inclusive, so discounts come straight off the total
  const disc = priceDiscount(subtotal, input);
  const reward = input.use_loyalty_reward ? Math.min(LOYALTY.reward_pence, subtotal - disc.pence) : 0;
  const total = subtotal - disc.pence - reward;
  if (input.payment_method === 'cash' && input.cash_tendered_pence != null && input.cash_tendered_pence < total) {
    throw new OrderError('Cash tendered is less than the total');
  }

  // A scheduled order belongs to the day it's due: that day's ticket number and that day's list
  const day = londonDay(scheduledFor ? new Date(scheduledFor) : now);
  const ts = now.toISOString();
  const status = awaitPayment ? 'pending_payment' : held ? 'scheduled' : 'new';

  const id = tx(db, () => {
    const { n } = db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM orders WHERE business_day = ?').get(day);
    const { lastInsertRowid } = db.prepare(`INSERT INTO orders
      (number, business_day, order_type, taken_by, discount_kind, discount_value, discount_pence, discount_reason, customer_name, customer_phone, delivery_address, table_ref, notes, status, payment_method,
       subtotal_pence, total_pence, cash_tendered_pence, paid_at, created_at, updated_at, customer_id, loyalty_reward_pence, loyalty_sausages_used, scheduled_for, released_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      n, day, input.order_type, input.taken_by || null, disc.kind, disc.value, disc.pence, disc.reason, input.customer_name?.trim() || null,
      input.order_type === 'delivery' ? input.customer_phone.trim() : (input.customer_phone?.trim() || null),
      input.order_type === 'delivery' ? input.delivery_address.trim() : null,
      input.table_ref != null ? (String(input.table_ref).trim() || null) : null,
      input.notes?.trim() || null, status, input.payment_method, subtotal, total,
      input.payment_method === 'cash' ? (input.cash_tendered_pence ?? null) : null,
      awaitPayment || input.payment_method === 'unpaid' ? null : ts, ts, ts,
      member?.id ?? null, reward, reward ? LOYALTY.sausages_for_reward : 0,
      scheduledFor, scheduledFor && status === 'new' ? ts : null,
    );
    const orderId = Number(lastInsertRowid);
    for (const l of priced) insertLine(db, orderId, l, input.order_type);
    applyStock(db, stockNeeds);
    db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(orderId, status, ts);
    // Paid in full at the till: record it in the payments ledger too
    if (!awaitPayment && ['cash', 'card'].includes(input.payment_method) && total > 0) {
      db.prepare(`INSERT INTO order_payments (order_id, method, amount_pence, cash_tendered_pence, taken_by, at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(orderId, input.payment_method, total, input.payment_method === 'cash' ? (input.cash_tendered_pence ?? null) : null, input.taken_by || null, ts);
    }
    if (input.link_to_order_id != null) joinGroup(db, orderId, Number(input.link_to_order_id));
    return orderId;
  });
  return getOrder(db, id);
}

export function getOrder(db, id) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!o) return null;
  const lines = db.prepare('SELECT * FROM order_lines WHERE order_id = ? ORDER BY id').all(id);
  const mods = db.prepare(`SELECT m.* FROM order_line_modifiers m JOIN order_lines l ON l.id = m.line_id WHERE l.order_id = ? ORDER BY m.id`).all(id);
  // The card fingerprint stays on the server: screens only get the brand and last 4 digits
  const payments = db.prepare('SELECT * FROM order_payments WHERE order_id = ? ORDER BY id').all(id).map(({ card_fingerprint, ...p }) => ({ ...p }));
  const paid = payments.reduce((t, p) => t + p.amount_pence, 0);
  const amendments = db.prepare('SELECT * FROM order_amendments WHERE order_id = ? ORDER BY id').all(id)
    .map((a) => ({ id: a.id, at: a.at, by: a.amended_by, changes: JSON.parse(a.changes) }));
  const refunds = db.prepare('SELECT * FROM order_refunds WHERE order_id = ? ORDER BY id').all(id).map((r) => ({ ...r, line_ids: r.line_ids ? JSON.parse(r.line_ids) : null }));
  for (const p of payments) {
    p.refunded_pence = refunds.filter((r) => r.payment_id === p.id).reduce((t, r) => t + r.amount_pence, 0);
    p.refundable_pence = p.amount_pence - p.refunded_pence;
  }
  return {
    ...o,
    refunds,
    refundable_pence: paid - (o.refunded_pence || 0),
    amendments,
    last_amended_at: amendments.length ? amendments[amendments.length - 1].at : null,
    loyalty: o.customer_id != null ? orderLoyalty(db, o) : null,
    paid_pence: paid,
    vat: orderVat(lines.filter((l) => !l.removed_at), o.discount_pence + o.loyalty_reward_pence),
    // Still to pay: the whole bill while waiting for payment, or what an amendment added on
    remaining_pence: o.status === 'cancelled' || (!payments.length && ['cash', 'card'].includes(o.payment_method) && o.status !== 'pending_payment')
      ? 0 : Math.max(0, o.total_pence - paid),
    payments,
    lines: lines.map((l) => ({ ...l, modifiers: mods.filter((m) => m.line_id === l.id) })),
  };
}

export function listOrders(db, { status, day, upcoming = false } = {}) {
  // A web order isn't an order until it's paid: unpaid and abandoned ones never show on any screen (server/online.js)
  const where = ["NOT (source IS 'online' AND paid_at IS NULL AND voided_at IS NULL AND (status = 'pending_payment' OR (status = 'cancelled' AND payment_method = 'card')))"];
  const args = [];
  // upcoming: also orders scheduled for later days, so the till sees them as soon as they're taken
  if (day) { where.push(upcoming ? 'business_day >= ?' : 'business_day = ?'); args.push(day); }
  if (status) {
    const list = String(status).split(',').filter((s) => ORDER_STATUSES.includes(s));
    if (list.length) { where.push(`status IN (${list.map(() => '?').join(',')})`); args.push(...list); }
  }
  const sql = `SELECT id FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`;
  return db.prepare(sql).all(...args).map((r) => getOrder(db, r.id));
}

export function setOrderStatus(db, id, status, now = new Date()) {
  if (!ORDER_STATUSES.includes(status)) throw new OrderError(`Unknown status ${status}`);
  const ts = now.toISOString();
  const before = status === 'cancelled' ? getOrder(db, id) : null;
  const res = db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, ts, id);
  if (res.changes === 0) return null;
  if (before && before.status !== 'cancelled') returnStock(db, before);
  db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(id, status, ts);
  return getOrder(db, id);
}

// ---------- Card payments ----------

export function setCardCheckout(db, id, checkoutId) {
  db.prepare('UPDATE orders SET card_checkout_id = ?, updated_at = ? WHERE id = ?').run(checkoutId, new Date().toISOString(), id);
  return getOrder(db, id);
}

/**
 * Take one payment against an order that is waiting to be paid (card reader, split bill).
 * When the order is fully paid it is released to the kitchen. Returns { order, released }.
 */
export function recordPayment(db, id, { method, amount_pence, cash_tendered_pence, card_payment_id, taken_by, card } = {}, now = new Date()) {
  if (!['cash', 'card'].includes(method)) throw new OrderError('Payment must be cash or card');
  return tx(db, () => {
    const o = getOrder(db, id);
    if (!o) throw Object.assign(new Error('Not found'), { status: 404 });
    if (card_payment_id && o.payments.some((p) => p.card_payment_id === card_payment_id)) return { order: o, released: false };
    // Already in the kitchen but something is owed (an amendment added items, or a pay-later bill)
    const topUp = ['scheduled', 'new', 'preparing', 'ready', 'collected'].includes(o.status) && o.remaining_pence > 0;
    if (o.status !== 'pending_payment' && !topUp) throw new OrderError('Order is not waiting for payment');
    const amount = amount_pence == null ? o.remaining_pence : Number(amount_pence);
    if (!Number.isInteger(amount) || amount <= 0) throw new OrderError('Enter an amount to pay');
    if (amount > o.remaining_pence) throw new OrderError(`Only ${(o.remaining_pence / 100).toFixed(2)} is left to pay`);
    if (method === 'cash' && cash_tendered_pence != null && cash_tendered_pence < amount) throw new OrderError('Cash tendered is less than the total');
    const ts = now.toISOString();
    const fp = method === 'card' && card?.fingerprint ? String(card.fingerprint) : null;
    db.prepare(`INSERT INTO order_payments (order_id, method, amount_pence, cash_tendered_pence, card_payment_id, card_fingerprint, card_brand, card_last4, taken_by, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, method, amount, method === 'cash' ? (cash_tendered_pence ?? null) : null, card_payment_id ?? null,
        fp, method === 'card' ? (card?.brand ?? null) : null, method === 'card' ? (card?.last4 ?? null) : null, taken_by ?? null, ts);
    if (fp && o.customer_id == null) {
      // A card we've seen on a loyalty member's order before: put this order on their loyalty too
      const owners = db.prepare(`SELECT DISTINCT o.customer_id FROM order_payments p JOIN orders o ON o.id = p.order_id
        WHERE p.card_fingerprint = ? AND o.customer_id IS NOT NULL AND o.status != 'cancelled'`).all(fp);
      if (owners.length === 1) db.prepare('UPDATE orders SET customer_id = ? WHERE id = ?').run(owners[0].customer_id, id);
    }
    if (topUp) {
      const methods = new Set([...o.payments.map((p) => p.method), method]);
      const pm = methods.size === 1 && (o.payment_method === 'unpaid' || o.payment_method === method) ? method : 'split';
      db.prepare('UPDATE orders SET payment_method = ?, paid_at = COALESCE(paid_at, ?), updated_at = ? WHERE id = ?').run(pm, ts, ts, id);
      return { order: getOrder(db, id), released: false };
    }
    if (amount < o.remaining_pence) {
      db.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(ts, id);
      return { order: getOrder(db, id), released: false };
    }
    const methods = new Set([...o.payments.map((p) => p.method), method]);
    const single = o.payments.length === 0 && o.payment_method !== 'split';
    // Paid: to the kitchen, unless it's scheduled for later
    const next = heldBack(db, o.scheduled_for, now) ? 'scheduled' : 'new';
    db.prepare(`UPDATE orders SET status = ?, payment_method = ?, card_payment_id = COALESCE(?, card_payment_id),
      cash_tendered_pence = ?, paid_at = ?, released_at = ?, updated_at = ? WHERE id = ?`).run(next,
      single || methods.size === 1 && o.payment_method !== 'split' ? method : 'split',
      card_payment_id ?? null, single && method === 'cash' ? (cash_tendered_pence ?? null) : o.cash_tendered_pence, ts,
      o.scheduled_for && next === 'new' ? ts : null, ts, id);
    db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(id, next, ts);
    return { order: getOrder(db, id), released: true };
  });
}

// ---------- Amending an order ----------

/** The choices on a line as people read them: "1 White sugar" picked three times is "3 White sugar". */
export const optionNames = (mods = []) => {
  const n = new Map(); for (const m of mods) n.set(m.name, (n.get(m.name) || 0) + 1);
  return [...n].map(([name, k]) => (k === 1 ? name : /^1 /.test(name) ? `${k} ${name.slice(2)}` : `${k} × ${name}`));
};
const lineText = (l) => `${l.quantity}x ${l.name}${l.modifiers?.length ? ', ' + optionNames(l.modifiers).join(', ') : ''}${l.notes ? ` ("${l.notes}")` : ''}`;
const AMENDABLE = ['scheduled', 'new', 'preparing', 'ready'];

/**
 * Front of house changes an order that's already in the kitchen.
 * input: { add: [line inputs as for createOrder], remove: [line_id], change: [{ line_id, quantity?, modifier_ids?, notes? }], notes?, by? }
 * Removed lines are kept with removed_at set (the KDS strikes them through). Changed lines keep their id.
 * The bill is re-priced: if it went up, remaining_pence says what to take; if it went down, refundable_pence - total says what to give back.
 */
export function amendOrder(db, id, input = {}, now = new Date()) {
  const o = getOrder(db, id);
  if (!o) throw Object.assign(new Error('Not found'), { status: 404 });
  if (!AMENDABLE.includes(o.status)) throw new OrderError('Only orders in the kitchen can be amended');
  const ts = now.toISOString();
  const live = new Map(o.lines.filter((l) => !l.removed_at).map((l) => [l.id, l]));
  const removeIds = (input.remove || []).map(Number);
  for (const lid of removeIds) if (!live.has(lid)) throw new OrderError(`Line ${lid} is not on this order`);
  // Work everything out before writing anything
  const changes = [];
  const updates = [];
  for (const c of input.change || []) {
    const line = live.get(Number(c.line_id));
    if (!line || removeIds.includes(line.id)) throw new OrderError(`Line ${c.line_id} is not on this order`);
    const next = priceLine(db, line.item_id == null
      ? { custom_name: line.name, custom_price_pence: line.unit_price_pence, custom_vat_rate_bp: line.vat_rate_bp, quantity: c.quantity ?? line.quantity, notes: c.notes !== undefined ? c.notes : line.notes, station: line.station }
      : { item_id: line.item_id, quantity: c.quantity ?? line.quantity, notes: c.notes !== undefined ? c.notes : line.notes,
        modifier_ids: c.modifier_ids ?? line.modifiers.map((m) => m.modifier_id) }, { allowSoldOut: true });
    const before = lineText(line);
    const after = lineText({ quantity: next.qty, name: line.name, modifiers: next.mods, notes: next.notes });
    if (before === after) continue;
    updates.push({ line, next });
    changes.push({ kind: 'changed', line_id: line.id, name: line.name, quantity: next.qty, before, after });
  }
  const adds = (input.add || []).map((l) => priceLine(db, l));
  const newNotes = input.notes !== undefined ? (String(input.notes ?? '').trim() || null) : undefined;
  const remaining = live.size - removeIds.length + adds.length;
  if (remaining < 1) throw new OrderError('An order needs at least one item. Void it instead.');
  if (!removeIds.length && !updates.length && !adds.length && (newNotes === undefined || newNotes === (o.notes || null))) throw new OrderError('Nothing has changed');
  const stockNeeds = new Map();
  for (const lid of removeIds) addNeed(stockNeeds, live.get(lid).item_id, -live.get(lid).quantity);
  for (const { line, next } of updates) addNeed(stockNeeds, line.item_id, next.qty - line.quantity);
  for (const l of adds) addNeed(stockNeeds, l.item.id, l.qty);
  checkStock(db, stockNeeds);

  return tx(db, () => {
    applyStock(db, stockNeeds);
    for (const lid of removeIds) {
      const line = live.get(lid);
      db.prepare('UPDATE order_lines SET removed_at = ? WHERE id = ?').run(ts, lid);
      changes.push({ kind: 'removed', line_id: lid, name: line.name, quantity: line.quantity, before: lineText(line) });
    }
    for (const { line, next } of updates) {
      db.prepare('UPDATE order_lines SET quantity = ?, unit_price_pence = ?, line_total_pence = ?, notes = ? WHERE id = ?').run(next.qty, next.unit, next.total, next.notes, line.id);
      db.prepare('DELETE FROM order_line_modifiers WHERE line_id = ?').run(line.id);
      const insMod = db.prepare(`INSERT INTO order_line_modifiers (line_id, modifier_id, group_name, name, price_pence) VALUES (?, ?, ?, ?, ?)`);
      for (const m of next.mods) insMod.run(line.id, m.id, m.group_name, m.name, m.price_pence);
    }
    for (const l of adds) {
      const lid = insertLine(db, o.id, l, o.order_type);
      changes.push({ kind: 'added', line_id: lid, name: l.item.name, quantity: l.qty, after: lineText({ quantity: l.qty, name: l.item.name, modifiers: l.mods, notes: l.notes }) });
    }
    if (newNotes !== undefined && newNotes !== (o.notes || null)) {
      db.prepare('UPDATE orders SET notes = ? WHERE id = ?').run(newNotes, o.id);
      changes.push({ kind: 'note', before: o.notes || '', after: newNotes || '' });
    }
    // Re-price with the same discount and loyalty reward as before
    const { sub } = db.prepare('SELECT COALESCE(SUM(line_total_pence), 0) AS sub FROM order_lines WHERE order_id = ? AND removed_at IS NULL').get(o.id);
    const disc = o.discount_kind === 'comp' ? sub : o.discount_kind === 'percent' ? Math.round((sub * o.discount_value) / 100)
      : o.discount_kind === 'amount' ? Math.min(o.discount_value, sub) : 0;
    const reward = o.loyalty_reward_pence > 0 ? Math.min(LOYALTY.reward_pence, sub - disc) : 0;
    // More food on a ready order: back to the kitchen
    const busier = adds.length || updates.some(({ line, next }) => next.qty > line.quantity || next.mods.length !== line.modifiers.length);
    const status = o.status === 'ready' && busier ? 'preparing' : o.status;
    db.prepare(`UPDATE orders SET subtotal_pence = ?, discount_pence = ?, loyalty_reward_pence = ?, total_pence = ?, status = ?, updated_at = ? WHERE id = ?`)
      .run(sub, disc, reward, sub - disc - reward, status, ts, o.id);
    if (status !== o.status) db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(o.id, status, ts);
    db.prepare('INSERT INTO order_amendments (order_id, at, amended_by, changes) VALUES (?, ?, ?, ?)').run(o.id, ts, input.by ?? null, JSON.stringify(changes));
    const after = getOrder(db, o.id);
    // What the till should do about money: take the extra, or give some back
    return { ...after, refund_due_pence: Math.max(0, after.refundable_pence - after.total_pence) };
  });
}

/** Card approved on the reader. amount defaults to whatever is left to pay. */
export function markCardPaid(db, id, paymentId, now = new Date(), amountPence = null, card = null) {
  const o = getOrder(db, id);
  if (o && o.status !== 'pending_payment' && (o.remaining_pence <= 0 || o.payments.some((p) => p.card_payment_id === paymentId))) return { order: o, changed: false };
  const r = recordPayment(db, id, { method: 'card', amount_pence: amountPence, card_payment_id: paymentId || `card-${Date.now()}`, card }, now);
  return { order: r.order, changed: r.released };
}

/** Card failed and the customer pays the rest in cash instead. */
export function payPendingWithCash(db, id, cashTenderedPence, now = new Date()) {
  const o = getOrder(db, id);
  if (!o || o.status !== 'pending_payment') throw new OrderError('Order is not waiting for payment');
  return recordPayment(db, id, { method: 'cash', cash_tendered_pence: cashTenderedPence }, now).order;
}

// ---------- Discounts, comps and voids ----------

/** Works out an order-level discount. input.discount = { kind: 'percent'|'amount', value, reason }; comp = free. */
function priceDiscount(subtotal, input) {
  if (input.payment_method === 'comp') {
    const reason = String(input.discount?.reason ?? input.comp_reason ?? '').trim();
    if (!reason) throw new OrderError('Say why the bill is comped');
    return { kind: 'comp', value: 100, pence: subtotal, reason };
  }
  const d = input.discount;
  if (!d) return { kind: null, value: null, pence: 0, reason: null };
  if (!DISCOUNT_KINDS.includes(d.kind)) throw new OrderError('Discount must be a percentage or an amount');
  const value = Number(d.value);
  const reason = String(d.reason ?? '').trim();
  if (!reason) throw new OrderError('Say why the discount is given');
  let pence;
  if (d.kind === 'percent') {
    if (!Number.isInteger(value) || value < 1 || value > 100) throw new OrderError('Discount must be 1 to 100%');
    pence = Math.round((subtotal * value) / 100);
  } else {
    if (!Number.isInteger(value) || value < 1) throw new OrderError('Enter a discount amount');
    if (value > subtotal) throw new OrderError('Discount is more than the bill');
    pence = value;
  }
  return { kind: d.kind, value, pence, reason: reason.slice(0, 80) };
}

/** Comp an order that hasn't been paid yet: it becomes free and goes to the kitchen. */
export function compOrder(db, id, { reason, by } = {}, now = new Date()) {
  const o = getOrder(db, id);
  if (!o) return null;
  if (o.status !== 'pending_payment' || o.paid_pence > 0) throw new OrderError('Only unpaid bills can be comped. Void a paid bill instead.');
  if (!String(reason ?? '').trim()) throw new OrderError('Say why the bill is comped');
  const ts = now.toISOString();
  const next = heldBack(db, o.scheduled_for, now) ? 'scheduled' : 'new';
  db.prepare(`UPDATE orders SET discount_kind = 'comp', discount_value = 100, discount_pence = subtotal_pence, discount_reason = ?, loyalty_reward_pence = 0, loyalty_sausages_used = 0,
    total_pence = 0, payment_method = 'comp', status = ?, paid_at = ?, released_at = ?, updated_at = ?, taken_by = COALESCE(taken_by, ?) WHERE id = ?`)
    .run(String(reason).trim().slice(0, 80), next, ts, o.scheduled_for && next === 'new' ? ts : null, ts, by ?? null, id);
  db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(id, next, ts);
  return getOrder(db, id);
}

/**
 * Void a bill: it is cancelled with a reason and who did it. If money was taken, refund_due_pence says
 * how much to give back (card refunds are done on the card machine / Square for now).
 */
export function voidOrder(db, id, { reason, by } = {}, now = new Date()) {
  const o = getOrder(db, id);
  if (!o) return null;
  if (o.status === 'cancelled') throw new OrderError('Order is already void');
  if (!String(reason ?? '').trim()) throw new OrderError('Say why the bill is voided');
  const ts = now.toISOString();
  tx(db, () => {
    db.prepare(`UPDATE orders SET status = 'cancelled', void_reason = ?, voided_by = ?, voided_at = ?, updated_at = ? WHERE id = ?`)
      .run(String(reason).trim().slice(0, 80), by ?? null, ts, ts, id);
    returnStock(db, o);
  });
  db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(id, 'cancelled', ts);
  const after = getOrder(db, id);
  return { ...after, refund_due_pence: after.refundable_pence, refund_by_method: after.payments.reduce((m, p) => (p.refundable_pence ? { ...m, [p.method]: (m[p.method] || 0) + p.refundable_pence } : m), {}) };
}

// ---------- Refunds ----------

/**
 * Works out which payments a refund comes off. With payment_id, just that payment; otherwise the most recent
 * payments first. Returns [{ payment, amount_pence }]. Throws if the amount is more than is left to refund.
 */
export function planRefund(db, id, { amount_pence, payment_id, reason } = {}) {
  const o = getOrder(db, id);
  if (!o) throw Object.assign(new Error('Not found'), { status: 404 });
  if (!String(reason ?? '').trim()) throw new OrderError('Say why the money is refunded');
  const amount = amount_pence == null ? o.refundable_pence : Number(amount_pence);
  if (o.refundable_pence <= 0) throw new OrderError('Nothing left to refund on this order');
  if (!Number.isInteger(amount) || amount <= 0) throw new OrderError('Enter an amount to refund');
  const pool = payment_id != null ? o.payments.filter((p) => p.id === Number(payment_id)) : [...o.payments].reverse();
  if (payment_id != null && !pool.length) throw new OrderError('That payment is not on this order');
  const max = pool.reduce((t, p) => t + p.refundable_pence, 0);
  if (amount > max) throw new OrderError(`Only ${(max / 100).toFixed(2)} can be refunded`);
  let left = amount; const plan = [];
  for (const p of pool) {
    if (left <= 0) break;
    const take = Math.min(left, p.refundable_pence);
    if (take > 0) { plan.push({ payment: p, amount_pence: take }); left -= take; }
  }
  return { order: o, plan };
}

/** Saves refunds once any card refunds have gone through. done: [{ payment, amount_pence, how, square_refund_id?, square_status? }] */
export function recordRefunds(db, id, done, { reason, by, line_ids } = {}, now = new Date()) {
  const ts = now.toISOString();
  return tx(db, () => {
    const ins = db.prepare(`INSERT INTO order_refunds (order_id, payment_id, method, amount_pence, reason, refunded_by, how, square_refund_id, square_status, line_ids, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const d of done) {
      ins.run(id, d.payment.id, d.payment.method, d.amount_pence, String(reason).trim().slice(0, 80), by ?? null, d.how,
        d.square_refund_id ?? null, d.square_status ?? null, line_ids?.length ? JSON.stringify(line_ids.map(Number)) : null, ts);
    }
    const total = done.reduce((t, d) => t + d.amount_pence, 0);
    db.prepare('UPDATE orders SET refunded_pence = refunded_pence + ?, updated_at = ? WHERE id = ?').run(total, ts, id);
    return getOrder(db, id);
  });
}

/** Every payment and refund on a day (London time), newest first. Refunds are negative. */
export function listTransactions(db, { day = londonDay(), q } = {}) {
  const from = new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString();
  const to = new Date(Date.parse(day + 'T00:00:00Z') + 2 * 86400000).toISOString();
  const pays = db.prepare(`SELECT p.*, o.number, o.business_day, o.customer_name, o.status AS order_status FROM order_payments p JOIN orders o ON o.id = p.order_id
    WHERE p.at >= ? AND p.at <= ?`).all(from, to);
  const refs = db.prepare(`SELECT r.*, o.number, o.business_day, o.customer_name, o.status AS order_status, p.card_brand, p.card_last4 FROM order_refunds r
    JOIN orders o ON o.id = r.order_id JOIN order_payments p ON p.id = r.payment_id WHERE r.at >= ? AND r.at <= ?`).all(from, to);
  const rows = [
    ...pays.map((p) => ({ type: 'payment', id: `p${p.id}`, order_id: p.order_id, order_number: p.number, order_day: p.business_day, customer_name: p.customer_name,
      order_status: p.order_status, method: p.method, amount_pence: p.amount_pence, card_brand: p.card_brand, card_last4: p.card_last4, by: p.taken_by, at: p.at })),
    ...refs.map((r) => ({ type: 'refund', id: `r${r.id}`, order_id: r.order_id, order_number: r.number, order_day: r.business_day, customer_name: r.customer_name,
      order_status: r.order_status, method: r.method, amount_pence: -r.amount_pence, card_brand: r.card_brand, card_last4: r.card_last4, by: r.refunded_by, at: r.at,
      reason: r.reason, how: r.how })),
  ].filter((t) => londonDay(new Date(t.at)) === day);
  const text = String(q ?? '').trim().toLowerCase().replace(/^#/, '');
  const hits = text ? rows.filter((t) => String(t.order_number) === text || (t.customer_name || '').toLowerCase().includes(text) || (t.card_last4 || '') === text) : rows;
  return hits.sort((a, b) => b.at.localeCompare(a.at));
}

// ---------- Loyalty ----------

// One sausage for every full £10 in a single order (£30 = 3); spend is not carried over between orders
export const LOYALTY = { min_spend_pence: 1000, sausages_for_reward: 5, reward_pence: 500, expiry_months: 3 };

/** UK phone to digits starting 0 (07700 900123, +44 7700 900123 and 447700900123 all match). */
export function normalisePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('44')) d = '0' + d.slice(2);
  if (d.startsWith('0044')) d = '0' + d.slice(4);
  return d;
}
const COUNTS = `status NOT IN ('cancelled', 'pending_payment') AND payment_method != 'unpaid'`;

/** When a sausage earned at `at` expires: the same date, LOYALTY.expiry_months later. */
export function sausageExpiry(at) {
  const d = new Date(at);
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + LOYALTY.expiry_months, 1);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())); // 30 Nov → 28/29 Feb
  return d.toISOString();
}

/**
 * Sausage balance, worked out from the member's orders: each paid order earns sausages that expire
 * 3 months later; the reward uses up the oldest sausages first. Refunded money doesn't earn.
 */
export function sausageLedger(orders, now = new Date(), adjustments = []) {
  const per = LOYALTY.min_spend_pence;
  const counts = (o) => !['cancelled', 'pending_payment'].includes(o.status) && o.payment_method !== 'unpaid';
  const events = [];
  // Sausages added by hand or imported from Square last 3 months from when they were added, like earned ones
  for (const a of adjustments) {
    if (a.sausages > 0) events.push({ at: a.at, earn: a.sausages, expires: sausageExpiry(a.at) });
    else if (a.sausages < 0) events.push({ at: a.at, use: -a.sausages });
  }
  for (const o of orders) {
    const at = o.paid_at || o.created_at;
    const n = counts(o) ? Math.floor((o.total_pence - (o.refunded_pence || 0)) / per) : 0;
    if (n > 0) events.push({ at, earn: n, expires: sausageExpiry(at) });
    if (o.status !== 'cancelled' && o.loyalty_sausages_used > 0) events.push({ at: o.created_at, use: o.loyalty_sausages_used });
  }
  events.sort((a, b) => a.at.localeCompare(b.at) || (a.earn ? -1 : 1));
  const batches = [];
  let expired = 0;
  for (const e of events) {
    if (e.earn) { batches.push({ left: e.earn, expires: e.expires }); continue; }
    let need = e.use;
    for (const b of batches) { if (need <= 0) break; if (b.expires <= e.at || !b.left) continue; const take = Math.min(need, b.left); b.left -= take; need -= take; }
  }
  const nowIso = now.toISOString();
  const live = batches.filter((b) => b.left > 0 && b.expires > nowIso);
  for (const b of batches) if (b.left > 0 && b.expires <= nowIso) expired += b.left;
  const next = live[0] ? { count: live.filter((b) => b.expires.slice(0, 10) === live[0].expires.slice(0, 10)).reduce((t, b) => t + b.left, 0), at: live[0].expires } : null;
  return { sausages: live.reduce((t, b) => t + b.left, 0), sausages_expired: expired, next_expiry: next };
}

function balance(db, customerId, now = new Date()) {
  const orders = db.prepare(`SELECT status, payment_method, total_pence, refunded_pence, loyalty_sausages_used, paid_at, created_at FROM orders WHERE customer_id = ?`).all(customerId);
  const adjustments = db.prepare('SELECT sausages, at FROM loyalty_adjustments WHERE customer_id = ?').all(customerId);
  const spend = orders.filter((o) => !['cancelled', 'pending_payment'].includes(o.status) && o.payment_method !== 'unpaid');
  return { spend_pence: spend.reduce((t, o) => t + o.total_pence - o.refunded_pence, 0), visits: spend.length, ...sausageLedger(orders, now, adjustments) };
}

export function getCustomer(db, id, now = new Date()) {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
  if (!c) return null;
  const b = balance(db, c.id, now);
  return { ...c, marketing_ok: !!c.marketing_ok, ...b, reward_ready: b.sausages >= LOYALTY.sausages_for_reward };
}

/** Search members by phone (3+ digits), name or email. */
export function searchCustomers(db, q, limit = 8) {
  const text = String(q ?? '').trim();
  if (text.length < 2) return [];
  const digits = text.replace(/\D/g, '');
  const rows = digits.length >= 3 && digits.length >= text.replace(/\s/g, '').length - 1
    ? db.prepare('SELECT id FROM customers WHERE phone LIKE ? ORDER BY name LIMIT ?').all(`%${normalisePhone(digits).replace(/^0/, '') || digits}%`, limit)
    : db.prepare('SELECT id FROM customers WHERE name LIKE ? OR email LIKE ? ORDER BY name LIMIT ?').all(`%${text}%`, `%${text}%`, limit);
  return rows.map((r) => getCustomer(db, r.id));
}

function cleanCustomer(input, partial = false) {
  const out = {};
  if (!partial || input.name !== undefined) {
    out.name = String(input.name ?? '').trim().slice(0, 40);
    if (!out.name) throw new OrderError('Loyalty members need a name');
  }
  if (!partial || input.phone !== undefined) {
    out.phone = normalisePhone(input.phone);
    if (!/^0\d{9,10}$/.test(out.phone)) throw new OrderError('Enter a UK phone number, e.g. 07700 900123');
  }
  if (!partial || input.email !== undefined) {
    const e = String(input.email ?? '').trim().toLowerCase().slice(0, 120);
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new OrderError('That email address does not look right');
    out.email = e || null;
  }
  if (!partial || input.marketing_ok !== undefined) out.marketing_ok = input.marketing_ok ? 1 : 0;
  return out;
}

export function createCustomer(db, input, now = new Date()) {
  const c = cleanCustomer(input);
  const existing = db.prepare('SELECT id FROM customers WHERE phone = ?').get(c.phone);
  if (existing) throw new OrderError(`That phone number already belongs to ${getCustomer(db, existing.id).name}`);
  const { lastInsertRowid } = db.prepare('INSERT INTO customers (name, phone, email, marketing_ok, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(c.name, c.phone, c.email, c.marketing_ok, now.toISOString());
  return getCustomer(db, Number(lastInsertRowid));
}

export function updateCustomer(db, id, input) {
  if (!getCustomer(db, id)) return null;
  const c = cleanCustomer(input, true);
  if (c.phone) {
    const other = db.prepare('SELECT id FROM customers WHERE phone = ? AND id != ?').get(c.phone, id);
    if (other) throw new OrderError(`That phone number already belongs to ${getCustomer(db, other.id).name}`);
  }
  const keys = Object.keys(c);
  if (keys.length) db.prepare(`UPDATE customers SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => c[k]), id);
  return getCustomer(db, id);
}

/** Loyalty shown on an order: the member's balance now, and sausages this order earned. */
function orderLoyalty(db, o) {
  const c = getCustomer(db, o.customer_id);
  if (!c) return null;
  const counts = !['cancelled', 'pending_payment'].includes(o.status) && o.payment_method !== 'unpaid';
  return { customer_id: c.id, name: c.name, sausages: c.sausages, reward_ready: c.reward_ready, next_expiry: c.next_expiry,
    earned: counts ? Math.floor((o.total_pence - (o.refunded_pence || 0)) / LOYALTY.min_spend_pence) : 0, used: o.loyalty_sausages_used };
}

// ---------- Who is this customer? ----------

/**
 * Shown after payment: first visit or returning, last visit, how often, their usual.
 * Recognised by the loyalty member on the order and/or the card's fingerprint (Square gives the same
 * fingerprint every time the same card is used; we never see or store the card number).
 */
export function customerInsight(db, id) {
  const o = getOrder(db, id);
  if (!o) return null;
  const cards = db.prepare('SELECT * FROM order_payments WHERE order_id = ? AND card_fingerprint IS NOT NULL ORDER BY id').all(o.id);
  const fps = [...new Set(cards.map((p) => p.card_fingerprint))];
  const card = cards[0] ? { brand: cards[0].card_brand, last4: cards[0].card_last4 } : null;
  const member = o.customer_id != null ? getCustomer(db, o.customer_id) : null;
  if (!member && !fps.length) return { known: false, paid_by: o.payments.some((p) => p.method === 'card') ? 'card' : (o.payments[0]?.method || o.payment_method) };
  const conds = []; const args = [];
  if (member) { conds.push('o.customer_id = ?'); args.push(member.id); }
  if (fps.length) { conds.push(`o.id IN (SELECT order_id FROM order_payments WHERE card_fingerprint IN (${fps.map(() => '?').join(',')}))`); args.push(...fps); }
  const past = db.prepare(`SELECT o.id, o.created_at, o.total_pence FROM orders o
    WHERE o.id != ? AND o.created_at <= ? AND o.status NOT IN ('cancelled', 'pending_payment') AND (${conds.join(' OR ')})
    ORDER BY o.created_at DESC`).all(o.id, o.created_at, ...args);
  const ids = [o.id, ...past.map((p) => p.id)];
  const fav = db.prepare(`SELECT name, SUM(quantity) AS n FROM order_lines WHERE item_id IS NOT NULL AND removed_at IS NULL AND order_id IN (${ids.map(() => '?').join(',')})
    GROUP BY item_id ORDER BY n DESC, MAX(id) DESC LIMIT 1`).get(...ids);
  const since30 = new Date(new Date(o.created_at).getTime() - 30 * 86400000).toISOString();
  // Their history from Square Loyalty, before the new till
  const square = member?.square_since || member?.square_sausages_earned != null
    ? { since: member.square_since, sausages_earned: member.square_sausages_earned, visits: member.square_visits, last_visit_at: member.square_last_visit }
    : null;
  return {
    known: true,
    recognised_by: member && fps.length ? 'loyalty and card' : member ? 'loyalty' : 'card',
    first_visit: past.length === 0 && !square,
    square,
    visits: past.length + 1,
    visits_last_30_days: past.filter((p) => p.created_at >= since30).length + 1,
    last_visit_at: past[0]?.created_at ?? square?.last_visit_at ?? null,
    spent_pence: past.reduce((t, p) => t + p.total_pence, 0) + o.total_pence,
    usual: past.length && fav ? fav.name : null,
    card,
    member: member ? { id: member.id, name: member.name, sausages: member.sausages, reward_ready: member.reward_ready } : null,
  };
}

// ---------- Most popular ----------

/**
 * The most ordered menu items over the last `days` days, most ordered first, counted by quantity.
 * Voided and unpaid orders don't count; custom items and items no longer on the menu are left out.
 */
export function popularItems(db, { days = 28, limit = 20, now = new Date() } = {}) {
  let since = new Date(now.getTime() - days * 86400000).toISOString();
  const reset = popularResetAt(db);
  if (reset && reset > since) since = reset;
  return db.prepare(`SELECT l.item_id, SUM(l.quantity) AS count FROM order_lines l
      JOIN orders o ON o.id = l.order_id JOIN items i ON i.id = l.item_id
      WHERE l.removed_at IS NULL AND o.status NOT IN ('cancelled', 'pending_payment') AND o.created_at >= ? AND i.active = 1
      GROUP BY l.item_id ORDER BY count DESC, MAX(o.created_at) DESC LIMIT ?`)
    .all(since, Math.max(1, Math.min(60, Number(limit) || 20))).map((r) => ({ item_id: r.item_id, count: r.count }));
}

/** When Popular was last cleared from Admin (ISO time), or null. Orders before it don't count towards Popular. */
export function popularResetAt(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'popular_reset_at'").get();
  return r ? JSON.parse(r.value) : null;
}

/** Starts Popular again from now, e.g. after test orders. Orders themselves are kept. */
export function resetPopular(db, now = new Date()) {
  const at = now.toISOString();
  db.prepare("INSERT INTO settings (key, value) VALUES ('popular_reset_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(at));
  return at;
}

// ---------- VAT ----------
// Menu prices include VAT. The VAT in a VAT-inclusive amount at rate r is amount × r / (100% + r).
// A bill discount or loyalty reward lowers what was actually paid, so it is shared across the VAT rates in
// proportion to their sales before the VAT is worked out.

const vatIn = (gross, bp) => Math.round((gross * bp) / (10000 + bp));

/** Splits `total` pence across `weights` in proportion, in whole pence that add up exactly (largest remainder). */
export function shareOut(total, weights) {
  const sum = weights.reduce((t, w) => t + w, 0);
  if (!sum || !total) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((t, x) => t + x, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (left <= 0) break; out[i]++; left--; }
  return out;
}

/** Gross by VAT rate ({ rate_bp: pence }) after taking off `reduction` pence, as [{ rate_bp, gross_pence, vat_pence, net_pence }]. */
function vatRows(byRate, reduction) {
  const rates = Object.keys(byRate).map(Number).sort((a, b) => b - a);
  const cut = shareOut(Math.min(reduction, rates.reduce((t, r) => t + byRate[r], 0)), rates.map((r) => byRate[r]));
  return rates.map((r, i) => {
    const gross = byRate[r] - cut[i];
    const vat = vatIn(gross, r);
    return { rate_bp: r, gross_pence: gross, vat_pence: vat, net_pence: gross - vat };
  });
}

/** VAT on one order: its live lines, less the discount and loyalty reward. */
export function orderVat(lines, reductionPence = 0) {
  const byRate = {};
  for (const l of lines) byRate[l.vat_rate_bp] = (byRate[l.vat_rate_bp] || 0) + l.line_total_pence;
  const rates = vatRows(byRate, reductionPence);
  return { rates, vat_pence: rates.reduce((t, r) => t + r.vat_pence, 0), net_pence: rates.reduce((t, r) => t + r.net_pence, 0) };
}

/** VAT in a refund: the money given back is shared across the order's VAT rates in the same proportion as it was paid. */
export function refundVat(vat, amountPence) {
  const live = vat.rates.filter((r) => r.gross_pence > 0);
  const parts = shareOut(Math.min(amountPence, live.reduce((t, r) => t + r.gross_pence, 0)), live.map((r) => r.gross_pence));
  return live.map((r, i) => ({ rate_bp: r.rate_bp, gross_pence: parts[i], vat_pence: vatIn(parts[i], r.rate_bp) }));
}

/** Each order's VAT ({ rates }), worked out from its lines in one query. Map of order id → orderVat result. */
export function vatByOrder(db, ids) {
  const json = JSON.stringify([...new Set(ids)]);
  const byOrder = new Map();
  for (const r of db.prepare(`SELECT l.order_id, l.vat_rate_bp, SUM(l.line_total_pence) AS gross FROM order_lines l
    WHERE l.removed_at IS NULL AND l.order_id IN (SELECT value FROM json_each(?)) GROUP BY l.order_id, l.vat_rate_bp`).all(json)) {
    if (!byOrder.has(r.order_id)) byOrder.set(r.order_id, {});
    byOrder.get(r.order_id)[r.vat_rate_bp] = r.gross;
  }
  const out = new Map();
  for (const o of db.prepare('SELECT id, status, discount_pence, loyalty_reward_pence FROM orders WHERE id IN (SELECT value FROM json_each(?))').all(json)) {
    const rates = vatRows(byOrder.get(o.id) || {}, o.discount_pence + o.loyalty_reward_pence);
    out.set(o.id, { status: o.status, rates, vat_pence: rates.reduce((t, r) => t + r.vat_pence, 0) });
  }
  return out;
}

/**
 * VAT for a report: VAT on sales (orders not voided), less VAT on refunds given in the period.
 * Refunds on voided orders are left out, because those sales were never counted.
 * orders: order rows; refunds: refund rows with order_id and amount_pence.
 */
export function vatSummary(db, orders, refunds = []) {
  const vat = vatByOrder(db, [...orders.map((o) => o.id), ...refunds.map((r) => r.order_id)]);
  const out = {};
  const row = (bp) => (out[bp] ??= { rate_bp: bp, sales_pence: 0, sales_vat_pence: 0, refunds_pence: 0, refunds_vat_pence: 0 });
  for (const o of orders) for (const r of vat.get(o.id).rates) { const x = row(r.rate_bp); x.sales_pence += r.gross_pence; x.sales_vat_pence += r.vat_pence; }
  for (const f of refunds) {
    if (vat.get(f.order_id)?.status === 'cancelled') continue;
    for (const r of refundVat(vat.get(f.order_id), f.amount_pence)) { const x = row(r.rate_bp); x.refunds_pence += r.gross_pence; x.refunds_vat_pence += r.vat_pence; }
  }
  const rates = Object.values(out).sort((a, b) => b.rate_bp - a.rate_bp).map((x) => ({ ...x, vat_pence: x.sales_vat_pence - x.refunds_vat_pence }));
  const total = (k) => rates.reduce((t, x) => t + x[k], 0);
  return { rates, sales_vat_pence: total('sales_vat_pence'), refunds_vat_pence: total('refunds_vat_pence'), vat_pence: total('vat_pence') };
}

// ---------- End of day ----------

/** Takings for one day, for cashing up. */
export function dayReport(db, day = londonDay()) {
  const orders = db.prepare('SELECT * FROM orders WHERE business_day = ?').all(day);
  const live = orders.filter((o) => o.status !== 'cancelled' && o.status !== 'pending_payment');
  const voids = orders.filter((o) => o.status === 'cancelled' && o.voided_at);
  const sum = (list, f) => list.reduce((t, o) => t + (f(o) || 0), 0);
  const pays = db.prepare(`SELECT p.method, p.amount_pence, o.status FROM order_payments p JOIN orders o ON o.id = p.order_id WHERE o.business_day = ?`).all(day);
  const takings = {};
  for (const p of pays) if (p.status !== 'cancelled') takings[p.method] = (takings[p.method] || 0) + p.amount_pence;
  // Refund still due on voided orders (paid, voided, not yet given back)
  const refunds = {};
  for (const p of pays) if (p.status === 'cancelled') refunds[p.method] = (refunds[p.method] || 0) + p.amount_pence;
  const voidRefunded = db.prepare(`SELECT r.method, SUM(r.amount_pence) AS pence FROM order_refunds r JOIN orders o ON o.id = r.order_id
    WHERE o.business_day = ? AND o.status = 'cancelled' GROUP BY r.method`).all(day);
  for (const r of voidRefunded) { refunds[r.method] = (refunds[r.method] || 0) - r.pence; if (refunds[r.method] <= 0) delete refunds[r.method]; }
  // Refunds given today (whatever day the order was), by method
  const given = db.prepare(`SELECT order_id, method, amount_pence, at FROM order_refunds WHERE at >= ? AND at <= ?`)
    .all(new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString(), new Date(Date.parse(day + 'T00:00:00Z') + 2 * 86400000).toISOString())
    .filter((r) => londonDay(new Date(r.at)) === day);
  const refundedToday = {};
  for (const r of given) refundedToday[r.method] = (refundedToday[r.method] || 0) + r.amount_pence;
  const byType = {};
  for (const o of live) {
    byType[o.order_type] ??= { orders: 0, total_pence: 0 };
    byType[o.order_type].orders++; byType[o.order_type].total_pence += o.total_pence;
  }
  const comps = live.filter((o) => o.discount_kind === 'comp');
  const discounted = live.filter((o) => o.discount_kind && o.discount_kind !== 'comp');
  const rewarded = live.filter((o) => o.loyalty_reward_pence > 0);
  return {
    day,
    orders: live.length,
    gross_pence: sum(live, (o) => o.subtotal_pence),
    discounts: { count: discounted.length, pence: sum(discounted, (o) => o.discount_pence) },
    comps: { count: comps.length, pence: sum(comps, (o) => o.discount_pence) },
    loyalty_rewards: { count: rewarded.length, pence: sum(rewarded, (o) => o.loyalty_reward_pence) },
    net_pence: sum(live, (o) => o.total_pence),
    takings_pence: takings, // by payment method
    refunds: { count: given.length, pence: given.reduce((t, r) => t + r.amount_pence, 0), by_method: refundedToday },
    unpaid_pence: sum(live.filter((o) => o.payment_method === 'unpaid'), (o) => o.total_pence),
    voids: { count: voids.length, pence: sum(voids, (o) => o.total_pence), refunded_pence: refunds },
    by_type: byType,
    average_pence: live.length ? Math.round(sum(live, (o) => o.total_pence) / live.length) : 0,
    vat: vatSummary(db, live, given),
  };
}

// ---------- Settings ----------

// business_name, business_address and vat_number are printed on VAT receipts
// Phone ordering (server/phone.js): phone_orders_enabled lets the phone agent take orders; kitchen_delay_minutes is
// extra time the kitchen adds when it's slammed; phone_min_wait_minutes is the shortest wait ever quoted;
// phone_minutes_per_queued_order is added for each order still being made; delivery_extra_minutes is added for travel.
// opening_hours: { mon: '08:00-15:00', ..., sun: '' } (empty = closed that day); {} = not set, treated as open.
const SETTING_DEFAULTS = { deliveries_enabled: true, business_name: 'Scran', business_address: '', vat_number: '',
  phone_orders_enabled: false, kitchen_delay_minutes: 0, phone_min_wait_minutes: 10, phone_minutes_per_queued_order: 2,
  delivery_extra_minutes: 15, opening_hours: {},
  // Delivery area as outward codes or sectors, comma separated ('S65, S60 3'); '' = not set, staff check the address
  delivery_postcodes: '', delivery_charge_pence: 0, delivery_min_spend_pence: 0,
  // Number the phone agent hands callers to when they ask for a person, e.g. '01709 123456'
  staff_phone_number: '',
  // chef_names_on_*: say who is making an order on the customer's phone tracker / the cafe order screen.
  // ready_texts: text loyalty members when their takeaway or collection order is ready (needs an SMS provider).
  chef_names_on_tracker: true, chef_names_on_board: false, ready_texts: false,
  // Receipt printer (server/printer.js): pop the cash drawer whenever cash goes in or out; characters per line
  drawer_on_cash: true, printer_columns: 48,
  // Printed at the bottom of every receipt
  receipt_footer: 'Thanks for coming to Scran!',
  // ----- AI phone receptionist (server/phone-agent.js) -----
  // phone_agent_enabled: answer calls at all. phone_sandbox: test mode, nothing real is created.
  // ai_capabilities: switch each part off on its own (phone ordering itself is phone_orders_enabled).
  phone_agent_enabled: false, phone_sandbox: true,
  // ignore_opening_hours: while testing, the phone takes orders whatever the opening hours say
  ignore_opening_hours: true,
  // Spending caps (server/phone-limits.js), all over the last 24 hours, 0 = no limit. A call over a cap hears busy.
  // phone_cost_per_minute_pence is the estimate used for the spend cap (OpenAI voice + Twilio, per minute).
  phone_cap_calls_per_caller: 10, phone_cap_calls_per_day: 60, phone_cap_live_calls: 5, phone_cap_call_minutes: 10,
  // Phone orders over this still go through, but a callback asks staff to confirm the order is genuine (0 = never)
  phone_order_check_pence: 6000,
  // More than this many of one item on a phone order gets "Nah then, are you taking the mick?" (0 = no limit)
  phone_max_item_quantity: 10,
  // Calls from withheld numbers go straight to the staff phone instead of the AI
  phone_withheld_to_staff: true,
  // The Yorkshire voice (server/phone-bridge.js dialectGuide): words to use and words to avoid, one per line
  phone_words_use: [
    'No problem', 'Na then', 'Aye', 'Ta, or ta very much', 'Cheers', 'Reyt, as in "reyt good"', 'Summat, owt and nowt, as in "owt else for you?"',
    'While, meaning until, as in "we\'re open nine while three"', 'Breadcake', 'A brew, meaning a cup of tea', 'Grand or champion, meaning good',
  ].join('\n'),
  phone_words_avoid: [
    'Sure (say "No problem" instead)', 't\' for "the" (always say "the" in full)', 'Love or duck (don\'t call callers pet names)',
    'Awesome', 'Absolutely!', 'Perfect!', 'Amazing or fantastic', 'Have a great day or have a nice day', 'You\'re welcome', 'No worries',
    'Certainly', 'I\'d be delighted or it\'s my pleasure', 'Got it', 'Great question', 'You guys', 'Gotten',
    'Takeout (say takeaway)', 'Bread roll or bun (say breadcake)', 'Check (say bill)',
  ].join('\n'),
  // Scran's own phones (comma separated): the caps never turn these away, so testing can't lock you out
  phone_cap_exempt_numbers: '',
  phone_cap_spend_pence: 1500, phone_cost_per_minute_pence: 5,
  ai_capabilities: { bookings: true, transfers: true, callbacks: true, feedback: true, cafe_info: true, slam_info: true, payment_links: false },
  // special_hours: { '2026-12-25': '', '2026-12-24': '09:00-12:00' } overrides opening_hours on a date ('' = closed)
  special_hours: {},
  // Answers the phone agent may give, by topic. Empty = it doesn't know and offers staff.
  cafe_info: {
    location: '', parking: '', accessibility: '', facilities: '',
    table_reservations: 'Yes, you can book a table. I can check what we have free now.',
    walk_ins: "Walk-ins are welcome, but we do get very busy so we'd advise booking a table.",
    dogs: '', children: '', dietary_options: '', gift_cards: '', events: '', general: '',
  },
  slam_info: {
    booking_requirements: "No, you don't need to book for the Scran Slam, but we do get very busy, so we'd advise reserving a table.",
    price: '', challenge_contents: '', challenge_rules: '', time_limit: '', prizes: '', eligibility: '', age_restrictions: '',
    leaderboard: '', current_record: '', filming: '', championship: '', availability: '', general: '',
  },
  // Table bookings: seats that can be booked at once, biggest party, how long a booking holds its seats,
  // slot spacing, no bookings in the last N minutes before close, how far ahead.
  booking_seats: 20, booking_max_party: 10, booking_duration_minutes: 90, booking_slot_minutes: 30,
  booking_last_minutes: 60, booking_days_ahead: 60,
  // What the phone agent says first, and its two prompts ('' = the built-in ones in server/phone-bridge.js)
  phone_greeting: '{good_morning}, Scran?', phone_voice_prompt: '', phone_backend_prompt: '',
  // Online ordering (server/online.js). online_contact_phone is shown on the page for allergies and big orders;
  // online_pay_on_collection lets collection orders be paid at the counter instead of by card on the page.
  online_orders_enabled: false, online_pay_on_collection: false, online_contact_phone: '',
  // Scheduled orders: they go to the kitchen screens this many minutes before they're due, and can be taken this many days ahead
  scheduled_lead_minutes: 30, scheduled_days_ahead: 7 };
const PHONE_OBJECTS = { ai_capabilities: 'boolean', cafe_info: 'string', slam_info: 'string' };
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

// One topic map (cafe_info, slam_info, ai_capabilities) patched key by key; unknown keys are refused
function mergeTopics(k, current, patch) {
  const out = { ...current };
  for (const [key, val] of Object.entries(patch)) {
    if (!(key in SETTING_DEFAULTS[k])) throw new OrderError(`Unknown ${k} topic ${key}`);
    if (typeof val !== PHONE_OBJECTS[k]) throw new OrderError(`Bad value for ${k}.${key}`);
    out[key] = typeof val === 'string' ? val.trim().slice(0, 1000) : val;
  }
  return out;
}

function checkSpecialHours(v) {
  const out = {};
  for (const [date, span] of Object.entries(v)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new OrderError(`Special hours dates look like 2026-12-25, not ${date}`);
    out[date] = checkOpeningHours({ mon: span }).mon;
  }
  return out;
}

function checkOpeningHours(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new OrderError('Bad value for opening_hours');
  const out = {};
  for (const [day, span] of Object.entries(v)) {
    if (!WEEKDAYS.includes(day)) throw new OrderError(`Unknown day ${day} in opening_hours (use mon to sun)`);
    const t = String(span ?? '').trim();
    if (t && !/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new OrderError(`Opening hours for ${day} must look like 08:00-15:00`);
    if (t && t.slice(6) <= t.slice(0, 5)) throw new OrderError(`Opening hours for ${day} must close after they open`);
    out[day] = t;
  }
  return out;
}

export function getSettings(db) {
  const out = { ...SETTING_DEFAULTS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) {
    if (r.key in PHONE_OBJECTS) out[r.key] = { ...SETTING_DEFAULTS[r.key], ...JSON.parse(r.value) };
    else if (r.key in out) out[r.key] = JSON.parse(r.value);
  }
  return out;
}

export function updateSettings(db, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in SETTING_DEFAULTS)) throw new OrderError(`Unknown setting ${k}`);
    if (typeof v !== typeof SETTING_DEFAULTS[k]) throw new OrderError(`Bad value for ${k}`);
    if (typeof v === 'number' && k.endsWith('_pence') && !(Number.isInteger(v) && v >= 0 && v <= 100000)) throw new OrderError(`${k} must be a whole number of pence`);
    if (typeof v === 'number' && k.endsWith('_minutes') && !(Number.isInteger(v) && v >= 0 && v <= 180)) throw new OrderError(`${k} must be a whole number of minutes from 0 to 180`);
    if (typeof v === 'number' && !k.endsWith('_pence') && !k.endsWith('_minutes') && !(Number.isInteger(v) && v >= 0 && v <= 1000)) throw new OrderError(`${k} must be a whole number`);
    if (typeof v === 'object' && (v === null || Array.isArray(v))) throw new OrderError(`Bad value for ${k}`);
    const value = k === 'opening_hours' ? checkOpeningHours(v)
      : k === 'special_hours' ? checkSpecialHours(v)
      : k in PHONE_OBJECTS ? mergeTopics(k, getSettings(db)[k], v)
      : typeof v === 'string' ? v.trim().slice(0, k.endsWith('_prompt') ? 20000 : k.startsWith('phone_words_') ? 4000 : 300) : v;
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, JSON.stringify(value));
  }
  return getSettings(db);
}

// ---------- Floor plan ----------

// Scran's layout: five tables of four. Top left, top middle, middle right, bottom left, bottom middle.
export const DEFAULT_TABLES = [
  { label: '1', x: 80, y: 60, w: 170, h: 120, seats: 4 },
  { label: '2', x: 415, y: 60, w: 170, h: 120, seats: 4 },
  { label: '3', x: 750, y: 240, w: 170, h: 120, seats: 4 },
  { label: '4', x: 80, y: 420, w: 170, h: 120, seats: 4 },
  { label: '5', x: 415, y: 420, w: 170, h: 120, seats: 4 },
];

export function getTables(db) {
  return db.prepare('SELECT label, x, y, w, h, shape, seats FROM floor_tables ORDER BY sort, id').all().map((r) => ({ ...r }));
}

/** Replace the floor plan. Old orders keep their table_ref text. */
export function setTables(db, tables) {
  if (!Array.isArray(tables)) throw new OrderError('Expected a list of tables');
  const seen = new Set();
  const clean = tables.map((t) => {
    const label = String(t.label ?? '').trim().slice(0, 12);
    if (!label) throw new OrderError('Every table needs a name');
    if (seen.has(label)) throw new OrderError(`Two tables are called ${label}`);
    seen.add(label);
    const num = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v) || 0)));
    return { label, x: num(t.x, 0, 1000), y: num(t.y, 0, 600), w: num(t.w || 100, 30, 600), h: num(t.h || 80, 30, 600),
      shape: t.shape === 'round' ? 'round' : 'rect', seats: num(t.seats ?? 2, 1, 30) };
  });
  return tx(db, () => {
    db.exec('DELETE FROM floor_tables');
    const ins = db.prepare('INSERT INTO floor_tables (label, x, y, w, h, shape, seats, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    clean.forEach((t, i) => ins.run(t.label, t.x, t.y, t.w, t.h, t.shape, t.seats, i));
    return getTables(db);
  });
}

// ---------- Linked orders ----------

const LINKABLE = ['pending_payment', 'new', 'preparing', 'ready'];

function openOrderForLink(db, id) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!o) throw new OrderError(`No order ${id} to link to`);
  if (!LINKABLE.includes(o.status)) throw new OrderError(`Order ${o.number} is already ${o.status}`);
  return o;
}

// Put order `id` in the same group as `toId`. Returns ids of orders whose group changed.
function joinGroup(db, id, toId) {
  const target = openOrderForLink(db, toId);
  const me = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  const group = target.group_id ?? target.id;
  const changed = new Set();
  if (target.group_id == null) { db.prepare('UPDATE orders SET group_id = ? WHERE id = ?').run(group, target.id); changed.add(target.id); }
  // If I was already in a group, bring the whole group across
  const mine = me.group_id != null ? db.prepare('SELECT id FROM orders WHERE group_id = ?').all(me.group_id).map((r) => r.id) : [id];
  for (const oid of mine) { db.prepare('UPDATE orders SET group_id = ? WHERE id = ?').run(group, oid); changed.add(oid); }
  return [...changed];
}

/** Link two existing orders. Returns every order that changed. */
export function linkOrders(db, id, toId) {
  if (id === toId) throw new OrderError('Cannot link an order to itself');
  if (!db.prepare('SELECT 1 FROM orders WHERE id = ?').get(id)) return null;
  const ids = tx(db, () => joinGroup(db, id, toId));
  return ids.map((oid) => getOrder(db, oid));
}

/** Take an order out of its group. A group left with one order is dissolved. */
export function unlinkOrder(db, id) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!o) return null;
  if (o.group_id == null) return [getOrder(db, id)];
  return tx(db, () => {
    const changed = new Set([id]);
    db.prepare('UPDATE orders SET group_id = NULL WHERE id = ?').run(id);
    let rest = db.prepare('SELECT id FROM orders WHERE group_id = ? ORDER BY id').all(o.group_id).map((r) => r.id);
    if (rest.length && !rest.includes(o.group_id)) {
      // The group was named after this order: rename it after the next oldest
      db.prepare('UPDATE orders SET group_id = ? WHERE group_id = ?').run(rest[0], o.group_id);
      rest.forEach((r) => changed.add(r));
    }
    if (rest.length === 1) { db.prepare('UPDATE orders SET group_id = NULL WHERE id = ?').run(rest[0]); changed.add(rest[0]); }
    return [...changed].map((oid) => getOrder(db, oid));
  });
}
