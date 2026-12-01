// Builds a single self-contained HTML file that runs the till in a browser with no server,
// using an in-browser fake API. For demos only; real orders go through the server.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { openDb, importMenu, getMenu, getTables } from '../server/db.js';
import { DEFAULT_STAFF } from '../server/kds.js';

const out = process.argv[2] || 'dist/preview.html';
const db = openDb(':memory:');
importMenu(db, JSON.parse(readFileSync('data/menu.seed.json', 'utf8')));
const menu = getMenu(db);
const tables = getTables(db);

const shim = `
(() => {
  const MENU = ${JSON.stringify(menu)};
  const orders = []; const listeners = new Set();
  const items = new Map(MENU.categories.flatMap(c => c.items).map(i => [i.id, i]));
  const emit = (type, data) => listeners.forEach(ws => ws.onmessage?.({ data: JSON.stringify({ type, data }) }));
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  // Fake card reader: approves 4 seconds after the amount is sent, unless cancelled first
  const checkouts = new Map();
  const settings = { deliveries_enabled: true };
  let TABLES = ${JSON.stringify(tables)};
  const group = (o, to) => {
    const g = to.group_id ?? to.id; to.group_id = g;
    const mine = o.group_id != null ? orders.filter(x => x.group_id === o.group_id) : [o];
    mine.forEach(x => { x.group_id = g; });
    orders.filter(x => x.group_id === g).forEach(x => setTimeout(() => emit('order.updated', x)));
  };
  const cardState = (o) => {
    const c = checkouts.get(o.card_checkout_id);
    if (c.cancelled) return { id: c.id, status: 'cancelled', reason: 'SELLER_CANCELED' };
    const done = Date.now() - c.at >= 4000;
    if (done && o.status === 'pending_payment') { o.status = 'new'; o.payment_method = 'card'; setTimeout(() => emit('order.created', o)); }
    return { id: c.id, status: done ? 'completed' : 'in_progress', payment_id: done ? 'demo' : null };
  };
  window.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    const method = opts.method || 'GET';
    let m;
    if (url === '/api/config') return json({ card_mode: 'simulate', ...settings });
    if (url === '/api/settings' && method === 'PATCH') { Object.assign(settings, body); setTimeout(() => emit('settings.updated', settings)); return json(settings); }
    if (url === '/api/menu') return json(MENU);
    if (url === '/api/tables' && method === 'GET') return json(TABLES);
    if (url === '/api/kds/staff') return json(${JSON.stringify(DEFAULT_STAFF)});
    if (url === '/api/tables' && method === 'PUT') { TABLES = body.map(t => ({ ...t, label: String(t.label).trim() })); setTimeout(() => emit('tables.updated', TABLES)); return json(TABLES); }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/link$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (method === 'POST') { group(o, orders.find(x => x.id === body.to_order_id)); return json([o]); }
      const g = o.group_id; o.group_id = null; setTimeout(() => emit('order.updated', o));
      const rest = orders.filter(x => x.group_id === g);
      if (rest.length && !rest.some(x => x.id === g)) rest.forEach(x => { x.group_id = rest[rest.length - 1].id; });
      if (rest.length === 1) rest[0].group_id = null;
      rest.forEach(x => setTimeout(() => emit('order.updated', x)));
      return json([o]);
    }
    if ((m = url.match(/^\\/api\\/items\\/(\\d+)$/)) && method === 'PATCH') { items.get(Number(m[1])).sold_out = !!body.sold_out; return json(MENU); }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/(card|card\\/cancel|cash)$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (m[2] === 'card' && method === 'POST') { const id = 'sim' + Math.random(); checkouts.set(id, { id, at: Date.now() }); o.card_checkout_id = id; return json({ checkout: cardState(o), order: o }); }
      if (m[2] === 'card') return json({ checkout: cardState(o), order: o });
      if (m[2] === 'card/cancel') { const c = checkouts.get(o.card_checkout_id); if (Date.now() - c.at < 4000) c.cancelled = true; return json({ checkout: cardState(o), order: o }); }
      if (m[2] === 'cash') { o.status = 'new'; o.payment_method = 'cash'; o.cash_tendered_pence = body.cash_tendered_pence; setTimeout(() => emit('order.created', o)); return json(o); }
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)$/)) && method === 'PATCH') {
      const o = orders.find(x => x.id === Number(m[1])); o.status = body.status; setTimeout(() => emit('order.updated', o)); return json(o);
    }
    if (url.startsWith('/api/orders') && method === 'GET') return json(orders);
    if (url === '/api/orders' && method === 'POST') {
      if (body.order_type === 'collection' && !(body.customer_name || '').trim()) return json({ error: 'Collection orders need a customer name' }, 400);
      if (body.order_type === 'delivery' && !settings.deliveries_enabled) return json({ error: 'Deliveries are switched off' }, 400);
      const lines = body.lines.map((l, i) => {
        const it = items.get(l.item_id);
        const mods = it.modifier_groups.flatMap(g => g.modifiers.filter(m => l.modifier_ids.includes(m.id)).map(m => ({ ...m, group_name: g.name })));
        const unit = it.price_pence + mods.reduce((s, m) => s + m.price_pence, 0);
        return { id: i, name: it.name, station: it.station, quantity: l.quantity, unit_price_pence: unit, line_total_pence: unit * l.quantity, notes: l.notes || null, modifiers: mods };
      });
      const total = lines.reduce((s, l) => s + l.line_total_pence, 0);
      const now = new Date().toISOString();
      const card = body.payment_method === 'card';
      const o = { id: orders.length + 1, number: orders.length + 1, order_type: body.order_type, taken_by: body.taken_by || null, table_ref: body.table_ref || null, group_id: null, customer_name: body.customer_name || null, customer_phone: body.customer_phone || null, delivery_address: body.delivery_address || null,
        status: card ? 'pending_payment' : 'new', payment_method: body.payment_method, subtotal_pence: total, total_pence: total,
        cash_tendered_pence: body.payment_method === 'cash' ? body.cash_tendered_pence : null, created_at: now, updated_at: now, lines };
      orders.unshift(o);
      if (body.link_to_order_id) group(o, orders.find(x => x.id === body.link_to_order_id));
      if (!card) setTimeout(() => emit('order.created', o)); return json(o, 201);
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
