// Fills a database with ~10 weeks of made-up sales, to try the management site locally.
// Usage: node scripts/demo-sales.js data/demo.db   (never point it at the real database)
import { readFileSync, existsSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, recordPayment, planRefund, recordRefunds, voidOrder, createCustomer } from '../server/db.js';
import { initKds, DEFAULT_STAFF } from '../server/kds.js';

const file = process.argv[2];
if (!file || /scran\.db$/.test(file) || existsSync(file)) { console.error('Give a new file name, e.g. data/demo.db'); process.exit(1); }
const db = openDb(file); initKds(db);
importMenu(db, JSON.parse(readFileSync('data/menu.seed.json', 'utf8')));
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const items = getMenu(db).categories.flatMap((c) => c.items.map((i) => ({ ...i, cat: c.name }))).filter((i) => !i.sold_out);
// A line with the first choice from every group that needs one
const line = (i, quantity = 1) => ({ item_id: i.id, quantity, modifier_ids: (i.modifier_groups || []).filter((g) => g.min_select > 0).flatMap((g) => g.modifiers.slice(0, g.min_select).map((m) => m.id)) });
const mains = items.filter((i) => !/drink|shake|dessert|cookie|side|extra/i.test(i.cat));
const drinks = items.filter((i) => /drink/i.test(i.cat));
const names = ['Sam', 'Jo', 'Alex', 'Priya', 'Tom', 'Mia', 'Dan', 'Leah', 'Ollie', 'Grace', 'Ben', 'Zara'];
const members = names.slice(0, 5).map((n, i) => createCustomer(db, { name: n, phone: `0770090010${i}` }, new Date('2026-09-01')));
const staff = DEFAULT_STAFF.map((s) => s.id);
const today = new Date();
let count = 0;
for (let back = 70; back >= 0; back--) {
  const day = new Date(today.getTime() - back * 86400000);
  const dow = day.getUTCDay();
  const n = Math.round((dow === 6 || dow === 0 ? 46 : dow === 1 ? 18 : 28) * (0.8 + rnd() * 0.4) * (back === 0 ? 0.55 : 1));
  for (let k = 0; k < n; k++) {
    const hour = pick([8, 9, 9, 10, 10, 11, 12, 12, 12, 13, 13, 14, 15]);
    const at = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, Math.floor(rnd() * 60)));
    if (at > today) continue;
    const lines = [line(pick(mains), rnd() < 0.3 ? 2 : 1)];
    if (rnd() < 0.7 && drinks.length) lines.push(line(pick(drinks), rnd() < 0.25 ? 2 : 1));
    const method = rnd() < 0.72 ? 'card' : 'cash';
    const input = { customer_name: pick(names), order_type: pick(['eat_in', 'eat_in', 'takeaway', 'takeaway', 'collection']), payment_method: method, taken_by: pick(staff), lines,
      ...(rnd() < 0.15 ? { customer_id: pick(members).id } : {}), ...(rnd() < 0.04 ? { discount: { kind: 'percent', value: 10, reason: 'Staff' } } : {}) };
    try {
      const o = createOrder(db, input, at);
      count++;
      if (rnd() < 0.015) voidOrder(db, o.id, { reason: pick(['Wrong order', 'Customer left', 'Test']), by: pick(staff) }, new Date(at.getTime() + 300000));
      else if (rnd() < 0.02) {
        const { plan } = planRefund(db, o.id, { amount_pence: Math.min(o.total_pence, 450), reason: pick(['Cold food', 'Missing item', 'Wrong drink']) });
        recordRefunds(db, o.id, plan.map((s) => ({ ...s, how: s.payment.method === 'cash' ? 'cash' : 'card_machine' })), { reason: 'Cold food', by: pick(staff) }, new Date(at.getTime() + 900000));
      }
    } catch (e) { if (process.env.DEBUG) console.error(e.message); }
  }
}
console.log(`Made ${count} orders in ${file}`);
