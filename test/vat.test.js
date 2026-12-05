import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, amendOrder, voidOrder, planRefund, recordRefunds, dayReport, getOrder, shareOut, updateSettings } from '../server/db.js';
import { receiptHtml } from '../server/receipt.js';
import { getSettings } from '../server/db.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
// The first option of every group that needs a choice, so the line is valid
const line = (db, name, quantity = 1) => {
  const it = item(db, name);
  return { item_id: it.id, quantity, modifier_ids: it.modifier_groups.flatMap((g) => g.modifiers.slice(0, g.min_select).map((m) => m.id)) };
};
const DAY = new Date('2026-12-01T10:00:00Z');
const order = (db, type, lines, extra = {}) => createOrder(db, { customer_name: 'Sam', order_type: type, payment_method: 'cash', lines, ...extra }, DAY);

test('menu items carry an eat-in and a takeaway VAT rate', () => {
  const db = fresh();
  assert.deepEqual([item(db, 'Coke').vat_rate_bp, item(db, 'Coke').takeaway_vat_rate_bp], [2000, 2000]);
  assert.deepEqual([item(db, 'Cheese Sandwich').vat_rate_bp, item(db, 'Cheese Sandwich').takeaway_vat_rate_bp], [2000, 0]);
  assert.equal(item(db, 'Iced Latte').takeaway_vat_rate_bp, 0);
  assert.equal(item(db, 'Caramel Shortbread').takeaway_vat_rate_bp, 2000);
  assert.equal(item(db, 'Bacon Sandwich').takeaway_vat_rate_bp, 2000);
  assert.throws(() => importMenu(db, { categories: [{ name: 'X', items: [{ name: 'Y', price: 1, vat: 17.5 }] }] }), /VAT must be 20, 5 or 0/);
});

test('eat in is all standard rate; takeaway cold food is zero rated', () => {
  const db = fresh();
  const eatIn = order(db, 'eat_in', [line(db, 'Coke'), line(db, 'Cheese Sandwich')]);
  assert.deepEqual(eatIn.lines.map((l) => l.vat_rate_bp), [2000, 2000]);
  assert.equal(eatIn.vat.vat_pence, Math.round(eatIn.total_pence / 6));
  const away = order(db, 'takeaway', [line(db, 'Coke'), line(db, 'Cheese Sandwich')]);
  assert.deepEqual(away.lines.map((l) => l.vat_rate_bp), [2000, 0]);
  const zero = away.vat.rates.find((r) => r.rate_bp === 0);
  const std = away.vat.rates.find((r) => r.rate_bp === 2000);
  assert.deepEqual([std.gross_pence, std.vat_pence, std.net_pence], [150, 25, 125]);
  assert.equal(zero.vat_pence, 0);
  assert.equal(away.vat.vat_pence, 25);
  // Collection and delivery are takeaway too
  assert.equal(order(db, 'collection', [line(db, 'Cheese Sandwich')]).lines[0].vat_rate_bp, 0);
});

test('a discount is shared across the VAT rates before working out the VAT', () => {
  const db = fresh();
  const o = order(db, 'takeaway', [line(db, 'Coke', 2), line(db, 'Cheese Sandwich')], { discount: { kind: 'amount', value: 100, reason: 'Regular' } });
  const sub = o.subtotal_pence;
  const gross = o.vat.rates.reduce((t, r) => t + r.gross_pence, 0);
  assert.equal(gross, o.total_pence);
  const std = o.vat.rates.find((r) => r.rate_bp === 2000);
  const stdCut = 300 - std.gross_pence;
  assert.ok(Math.abs(stdCut - (100 * 300) / sub) < 1, `cut ${stdCut}`);
  assert.equal(std.vat_pence, Math.round(std.gross_pence / 6));
  // A comped bill has no VAT
  const comp = order(db, 'eat_in', [line(db, 'Coke')], { payment_method: 'comp', discount: { reason: 'Sorry' } });
  assert.equal(comp.vat.vat_pence, 0);
});

test('shareOut splits whole pence exactly', () => {
  assert.deepEqual(shareOut(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(shareOut(0, [5, 5]), [0, 0]);
  assert.deepEqual(shareOut(7, [0, 0]), [0, 0]);
  assert.equal(shareOut(55, [150, 395]).reduce((a, b) => a + b), 55);
});

test('amended lines keep their rate; added lines use the order type', () => {
  const db = fresh();
  const o = order(db, 'takeaway', [line(db, 'Coke')]);
  const after = amendOrder(db, o.id, { add: [line(db, 'Cheese Sandwich')] }, DAY);
  assert.deepEqual(after.lines.map((l) => l.vat_rate_bp), [2000, 0]);
  const custom = order(db, 'takeaway', [{ custom_name: 'Cake slice', custom_price_pence: 300, custom_vat_rate_bp: 0 }]);
  assert.equal(custom.lines[0].vat_rate_bp, 0);
  const changed = amendOrder(db, custom.id, { change: [{ line_id: custom.lines[0].id, quantity: 2 }] }, DAY);
  assert.equal(changed.lines[0].vat_rate_bp, 0);
  assert.throws(() => order(db, 'eat_in', [{ custom_name: 'X', custom_price_pence: 100, custom_vat_rate_bp: 1750 }]), /Bad VAT rate/);
});

test('end of day: VAT on sales by rate, less VAT on refunds; voids are left out', () => {
  const db = fresh();
  order(db, 'eat_in', [line(db, 'Coke', 4)]); // 600, VAT 100
  const away = order(db, 'takeaway', [line(db, 'Coke', 2), line(db, 'Cheese Sandwich')]); // VAT 50 on the cokes
  const voided = order(db, 'eat_in', [line(db, 'Coke', 2)]);
  voidOrder(db, voided.id, { reason: 'Mistake' }, DAY);
  const { plan } = planRefund(db, voided.id, { reason: 'Void' });
  recordRefunds(db, voided.id, plan.map((p) => ({ ...p, how: 'cash' })), { reason: 'Void' }, DAY);
  // Refund the cokes' worth (300) of the takeaway: shared across its rates like the bill
  const { plan: p2 } = planRefund(db, away.id, { reason: 'Spilt', amount_pence: 300 });
  recordRefunds(db, away.id, p2.map((p) => ({ ...p, how: 'cash' })), { reason: 'Spilt' }, DAY);
  const r = dayReport(db, '2026-12-01');
  const std = r.vat.rates.find((x) => x.rate_bp === 2000);
  assert.equal(std.sales_pence, 900);
  assert.equal(std.sales_vat_pence, 150);
  const awayStdShare = Math.round((300 * 300) / away.total_pence);
  assert.equal(std.refunds_pence, awayStdShare);
  assert.equal(std.refunds_vat_pence, Math.round(awayStdShare / 6));
  assert.equal(r.vat.vat_pence, 150 - Math.round(awayStdShare / 6));
});

test('receipt shows the VAT number and the VAT at each rate', () => {
  const db = fresh();
  updateSettings(db, { vat_number: 'GB 123 4567 89', business_address: '1 High St\nSheffield' });
  const o = order(db, 'takeaway', [line(db, 'Coke'), line(db, 'Cheese Sandwich')]);
  const html = receiptHtml(getOrder(db, o.id), getSettings(db));
  assert.match(html, /VAT receipt/);
  assert.match(html, /VAT reg\. no\. GB 123 4567 89/);
  assert.match(html, /<td>20%<\/td><td class="r">£1\.25<\/td><td class="r">£0\.25<\/td>/);
  assert.match(html, /<td>0%<\/td>/);
  updateSettings(db, { vat_number: '' });
  assert.doesNotMatch(receiptHtml(getOrder(db, o.id), getSettings(db)), /VAT reg/);
});
