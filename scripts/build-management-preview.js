// Builds one self-contained HTML file of the management site with made-up sales, for a demo.
// The quick periods (Today ... Last 30 days) work; the clock is frozen at build time.
// Usage: node scripts/demo-sales.js /tmp/demo.db && node scripts/build-management-preview.js /tmp/demo.db dist/management-preview.html
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDb, londonDay } from '../server/db.js';
import { initKds } from '../server/kds.js';
import { salesSummary, listRangeOrders, orderDetail } from '../server/management.js';

const [dbFile, out = 'dist/management-preview.html'] = process.argv.slice(2);
const db = openDb(dbFile); initKds(db);
const now = new Date();
const t = londonDay(now);
const parse = (d) => new Date(d + 'T12:00:00Z');
const addDays = (d, n) => new Date(parse(d).getTime() + n * 86400000).toISOString().slice(0, 10);
const monday = (d) => addDays(d, -((parse(d).getUTCDay() + 6) % 7));
const monthStart = (d) => d.slice(0, 8) + '01';
const monthEnd = (d) => { const x = parse(monthStart(d)); x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(0); return x.toISOString().slice(0, 10); };
const addMonths = (d, n) => { const x = parse(monthStart(d)); x.setUTCMonth(x.getUTCMonth() + n); return x.toISOString().slice(0, 10); };
const span = (a, b) => Math.round((parse(b) - parse(a)) / 86400000) + 1;
const min = (a, b) => (a < b ? a : b);
// Same periods and comparisons as public/management/manage.js
const lm = addMonths(t, -1);
const periods = [
  ['day', t, t], ['day', addDays(t, -1), addDays(t, -1)], ['week', monday(t), t], ['week', addDays(monday(t), -7), addDays(monday(t), -1)],
  ['month', monthStart(t), t], ['month', lm, monthEnd(lm)], ['span', addDays(t, -29), t],
];
const compare = (unit, from, to) => {
  if (unit === 'day' || unit === 'week') return { from: addDays(from, -7), to: addDays(to, -7) };
  if (unit === 'month') { const f = addMonths(from, -1); return { from: f, to: min(addDays(f, span(from, to) - 1), monthEnd(f)) }; }
  const n = span(from, to); return { from: addDays(from, -n), to: addDays(from, -1) };
};
const responses = {};
const details = {};
for (const [unit, from, to] of periods) {
  const c = compare(unit, from, to);
  responses[`summary?from=${from}&to=${to}&cfrom=${c.from}&cto=${c.to}`] = salesSummary(db, { from, to }, c);
  const list = listRangeOrders(db, { from, to, limit: 60 });
  responses[`orders?from=${from}&to=${to}&q=`] = list;
  for (const o of list.orders) details[o.id] ??= orderDetail(db, o.id);
  for (const r of responses[`summary?from=${from}&to=${to}&cfrom=${c.from}&cto=${c.to}`].refunds) details[r.order_id] ??= orderDetail(db, r.order_id);
}

const shim = `<script>
(() => {
  const FROZEN = ${now.getTime()};
  const RealDate = Date;
  window.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [FROZEN])); } static now() { return FROZEN; } };
  const R = ${JSON.stringify(responses)};
  const D = ${JSON.stringify(details)};
  let signedIn = false;
  const json = (b, s = 200) => Promise.resolve(new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } }));
  window.fetch = (url, opts = {}) => {
    const p = String(url).replace(/^api\\//, '');
    if (p === 'session') return json({ set_up: true, signed_in: signedIn, test_mode: true });
    if (p === 'login') { signedIn = true; return json({ signed_in: true }); }
    if (p === 'logout') { signedIn = false; return json({ signed_in: false }); }
    const m = p.match(/^orders\\/(\\d+)$/);
    if (m) return D[m[1]] ? json(D[m[1]]) : json({ error: 'Not in the preview' }, 404);
    if (p.startsWith('orders?')) {
      const q = new URLSearchParams(p.slice(7)); const base = R['orders?from=' + q.get('from') + '&to=' + q.get('to') + '&q='];
      if (!base) return json({ error: 'In this preview only the quick periods (Today to Last 30 days) have data' }, 400);
      const text = (q.get('q') || '').toLowerCase().replace(/^#/, '');
      const hits = text ? base.orders.filter((o) => String(o.number) === text || (o.customer_name || '').toLowerCase().includes(text)) : base.orders;
      return json({ total: text ? hits.length : base.total, orders: hits });
    }
    if (R[p]) return json(R[p]);
    return json({ error: 'In this preview only the quick periods (Today to Last 30 days) have data' }, 400);
  };
})();
</script>`;

const dir = new URL('../public/', import.meta.url);
const read = (f) => readFileSync(new URL(f, dir));
const img = (f) => `data:image/png;base64,${read(f).toString('base64')}`;
let html = read('management/index.html').toString()
  .replace('<link rel="stylesheet" href="manage.css">', `<style>${read('management/manage.css')}</style>`)
  .replace('<script src="manage.js"></script>', `${shim}<script>${read('management/manage.js').toString().replace(/<\/script/g, '<\\/script')}</script>`)
  .replaceAll('brand/scran-mark.png', img('brand/scran-mark.png'))
  .replaceAll('brand/scran-wordmark.png', img('brand/scran-wordmark.png'))
  .replace('<h1>Management</h1>', '<h1>Management</h1><p class="muted" style="font-size:14px">Preview with made-up sales. Any password works.</p>');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(`Wrote ${out} (${Math.round(html.length / 1024)} KB)`);
