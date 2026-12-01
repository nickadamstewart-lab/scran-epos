// Builds a single self-contained HTML file that runs the till in a browser with no server,
// using an in-browser fake API. For demos only; real orders go through the server.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { openDb, importMenu, getMenu } from '../server/db.js';

const out = process.argv[2] || 'dist/preview.html';
const db = openDb(':memory:');
importMenu(db, JSON.parse(readFileSync('data/menu.seed.json', 'utf8')));
const menu = getMenu(db);

const shim = `
(() => {
  const MENU = ${JSON.stringify(menu)};
  const orders = []; const listeners = new Set();
  const items = new Map(MENU.categories.flatMap(c => c.items).map(i => [i.id, i]));
  const emit = (type, data) => listeners.forEach(ws => ws.onmessage?.({ data: JSON.stringify({ type, data }) }));
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  window.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (url === '/api/menu') return json(MENU);
    if (url.startsWith('/api/orders') && (!opts.method || opts.method === 'GET')) return json(orders);
    if (url === '/api/orders' && opts.method === 'POST') {
      const lines = body.lines.map((l, i) => {
        const it = items.get(l.item_id);
        const mods = it.modifier_groups.flatMap(g => g.modifiers.filter(m => l.modifier_ids.includes(m.id)).map(m => ({ ...m, group_name: g.name })));
        const unit = it.price_pence + mods.reduce((s, m) => s + m.price_pence, 0);
        return { id: i, name: it.name, station: it.station, quantity: l.quantity, unit_price_pence: unit, line_total_pence: unit * l.quantity, notes: l.notes || null, modifiers: mods };
      });
      const total = lines.reduce((s, l) => s + l.line_total_pence, 0);
      const now = new Date().toISOString();
      const o = { id: orders.length + 1, number: orders.length + 1, order_type: body.order_type, customer_name: body.customer_name || null,
        status: 'new', payment_method: body.payment_method, subtotal_pence: total, total_pence: total,
        cash_tendered_pence: body.payment_method === 'cash' ? body.cash_tendered_pence : null, created_at: now, updated_at: now, lines };
      orders.unshift(o); setTimeout(() => emit('order.created', o)); return json(o, 201);
    }
    const im = url.match(/^\\/api\\/items\\/(\\d+)$/);
    if (im && opts.method === 'PATCH') { items.get(Number(im[1])).sold_out = !!body.sold_out; return json(MENU); }
    const m = url.match(/^\\/api\\/orders\\/(\\d+)$/);
    if (m && opts.method === 'PATCH') {
      const o = orders.find(x => x.id === Number(m[1])); o.status = body.status; setTimeout(() => emit('order.updated', o)); return json(o);
    }
    return json({ error: 'Not found' }, 404);
  };
  window.WebSocket = class { constructor() { listeners.add(this); setTimeout(() => this.onopen?.()); } close() {} };
})();`;

const html = readFileSync('public/index.html', 'utf8')
  .replace('<link rel="stylesheet" href="till.css">', `<style>${readFileSync('public/till.css', 'utf8')}</style>`)
  .replace('<script type="module" src="till.js"></script>', `<script>${shim}</script>\n<script>(() => {${readFileSync('public/till.js', 'utf8')}})();</script>`)
  .replace('<title>Scran Till</title>', '<title>Scran Till (preview)</title>')
  .replace(/(src|href)="brand\/([\w-]+\.png)"/g, (_, attr, f) => `${attr}="data:image/png;base64,${readFileSync('public/brand/' + f).toString('base64')}"`);
mkdirSync(out.replace(/\/[^/]+$/, ''), { recursive: true });
writeFileSync(out, html);
console.log('Wrote', out);
