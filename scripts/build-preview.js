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
  let pid = 0;
  const refresh = (o) => { o.paid_pence = o.payments.reduce((s, p) => s + p.amount_pence, 0); o.remaining_pence = o.status === 'pending_payment' ? Math.max(0, o.total_pence - o.paid_pence) : 0; return o; };
  // Takes one payment (cash or card); the order goes to the kitchen once it is fully paid
  const pay = (o, method, amount, extra = {}) => {
    if (o.status !== 'pending_payment') throw new Error('Order is not waiting for payment');
    const amt = amount == null ? o.remaining_pence : Number(amount);
    if (!(amt > 0)) throw new Error('Enter an amount to pay');
    if (amt > o.remaining_pence) throw new Error('Only ' + (o.remaining_pence / 100).toFixed(2) + ' is left to pay');
    o.payments.push({ id: ++pid, method, amount_pence: amt, cash_tendered_pence: extra.cash ?? null, taken_by: extra.by ?? null, at: new Date().toISOString() });
    refresh(o);
    if (o.remaining_pence > 0) { setTimeout(() => emit('order.updated', o)); return false; }
    const methods = new Set(o.payments.map(p => p.method));
    o.payment_method = o.payment_method !== 'split' && methods.size === 1 ? method : 'split';
    o.status = 'new'; refresh(o); setTimeout(() => emit('order.created', o)); return true;
  };
  const cardState = (o) => {
    const c = checkouts.get(o.card_checkout_id);
    if (c.cancelled) return { id: c.id, status: 'cancelled', reason: 'SELLER_CANCELED' };
    const done = Date.now() - c.at >= 4000;
    if (done && !c.paid && o.status === 'pending_payment') { c.paid = true; pay(o, 'card', c.amount); }
    return { id: c.id, status: done ? 'completed' : 'in_progress', payment_id: done ? 'demo' : null, amount_pence: c.amount };
  };
  const dayReport = () => {
    const live = orders.filter(o => o.status !== 'cancelled' && o.status !== 'pending_payment');
    const voids = orders.filter(o => o.status === 'cancelled' && o.voided_at);
    const sum = (l, f) => l.reduce((t, o) => t + (f(o) || 0), 0);
    const takings = {}, refunds = {}, byType = {};
    for (const o of orders) for (const p of o.payments) { const t = o.status === 'cancelled' ? refunds : takings; t[p.method] = (t[p.method] || 0) + p.amount_pence; }
    for (const o of live) { byType[o.order_type] ??= { orders: 0, total_pence: 0 }; byType[o.order_type].orders++; byType[o.order_type].total_pence += o.total_pence; }
    const comps = live.filter(o => o.discount_kind === 'comp'), disc = live.filter(o => o.discount_kind && o.discount_kind !== 'comp');
    return { day: new Date().toISOString().slice(0, 10), orders: live.length, gross_pence: sum(live, o => o.subtotal_pence),
      discounts: { count: disc.length, pence: sum(disc, o => o.discount_pence) }, comps: { count: comps.length, pence: sum(comps, o => o.discount_pence) },
      net_pence: sum(live, o => o.total_pence), takings_pence: takings, unpaid_pence: sum(live.filter(o => o.payment_method === 'unpaid'), o => o.total_pence),
      voids: { count: voids.length, pence: sum(voids, o => o.total_pence), refunded_pence: refunds }, by_type: byType,
      average_pence: live.length ? Math.round(sum(live, o => o.total_pence) / live.length) : 0 };
  };
  window.fetch = async (url, opts = {}) => {
    try { return route(url, opts); } catch (e) { return json({ error: e.message }, 400); }
  };
  const route = (url, opts) => {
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
    if (url.startsWith('/api/reports/day')) return json(dayReport());
    if (url.startsWith('/api/popular')) {
      const counts = new Map();
      for (const o of orders) if (o.status !== 'cancelled' && o.status !== 'pending_payment') for (const l of o.lines) if (l.item_id) counts.set(l.item_id, (counts.get(l.item_id) || 0) + l.quantity);
      return json([...counts].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([item_id, count]) => ({ item_id, count })));
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/(payments|comp|void)$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (m[2] === 'payments') { pay(o, body.method, body.amount_pence, { cash: body.cash_tendered_pence, by: body.taken_by }); return json(o); }
      if (!String(body.reason || '').trim()) throw new Error(m[2] === 'comp' ? 'Say why the bill is comped' : 'Say why the bill is voided');
      if (m[2] === 'comp') {
        if (o.status !== 'pending_payment' || o.paid_pence > 0) throw new Error('Only unpaid bills can be comped. Void a paid bill instead.');
        Object.assign(o, { discount_kind: 'comp', discount_value: 100, discount_pence: o.subtotal_pence, discount_reason: body.reason, total_pence: 0, payment_method: 'comp', status: 'new' });
        refresh(o); setTimeout(() => emit('order.created', o)); return json(o);
      }
      if (o.status === 'cancelled') throw new Error('Order is already void');
      Object.assign(o, { status: 'cancelled', void_reason: body.reason, voided_by: body.by || null, voided_at: new Date().toISOString() }); refresh(o);
      setTimeout(() => emit('order.updated', o));
      return json({ ...o, refund_due_pence: o.paid_pence, refund_by_method: o.payments.reduce((r, p) => ({ ...r, [p.method]: (r[p.method] || 0) + p.amount_pence }), {}) });
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/(card|card\\/cancel|cash)$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (m[2] === 'card' && method === 'POST') { const id = 'sim' + Math.random(); checkouts.set(id, { id, at: Date.now(), amount: body?.amount_pence ?? o.remaining_pence }); o.card_checkout_id = id; return json({ checkout: cardState(o), order: o }); }
      if (m[2] === 'card') return json({ checkout: cardState(o), order: o });
      if (m[2] === 'card/cancel') { const c = checkouts.get(o.card_checkout_id); if (Date.now() - c.at < 4000) c.cancelled = true; return json({ checkout: cardState(o), order: o }); }
      if (m[2] === 'cash') { pay(o, 'cash', null, { cash: body.cash_tendered_pence }); return json(o); }
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)$/)) && method === 'PATCH') {
      const o = orders.find(x => x.id === Number(m[1])); o.status = body.status; refresh(o); setTimeout(() => emit('order.updated', o)); return json(o);
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)$/)) && method === 'GET') return json(orders.find(x => x.id === Number(m[1])));
    if (url.startsWith('/api/orders') && method === 'GET') return json(orders);
    if (url === '/api/orders' && method === 'POST') {
      if (body.order_type === 'collection' && !(body.customer_name || '').trim()) return json({ error: 'Collection orders need a customer name' }, 400);
      if (body.order_type === 'delivery' && !settings.deliveries_enabled) return json({ error: 'Deliveries are switched off' }, 400);
      const lines = body.lines.map((l, i) => {
        if (l.custom_name != null) {
          const unit = Number(l.custom_price_pence);
          if (!String(l.custom_name).trim() || !(unit >= 0 && unit <= 50000)) throw new Error('Custom items need a name and a price up to £500');
          return { id: i, item_id: null, name: String(l.custom_name).trim(), station: 'kitchen', quantity: l.quantity, unit_price_pence: unit, line_total_pence: unit * l.quantity, notes: l.notes || null, modifiers: [] };
        }
        const it = items.get(l.item_id);
        const mods = it.modifier_groups.flatMap(g => g.modifiers.filter(m => l.modifier_ids.includes(m.id)).map(m => ({ ...m, group_name: g.name })));
        const unit = it.price_pence + mods.reduce((s, m) => s + m.price_pence, 0);
        return { id: i, item_id: it.id, name: it.name, station: it.station, quantity: l.quantity, unit_price_pence: unit, line_total_pence: unit * l.quantity, notes: l.notes || null, modifiers: mods };
      });
      const subtotal = lines.reduce((s, l) => s + l.line_total_pence, 0);
      let disc = { kind: null, value: null, pence: 0, reason: null };
      if (body.payment_method === 'comp') {
        const reason = String(body.discount?.reason ?? body.comp_reason ?? '').trim();
        if (!reason) throw new Error('Say why the bill is comped');
        disc = { kind: 'comp', value: 100, pence: subtotal, reason };
      } else if (body.discount) {
        const d = body.discount, v = Number(d.value), reason = String(d.reason || '').trim();
        if (!reason) throw new Error('Say why the discount is given');
        if (d.kind === 'percent') { if (!(v >= 1 && v <= 100)) throw new Error('Percentage must be 1 to 100'); disc = { kind: 'percent', value: v, pence: Math.round(subtotal * v / 100), reason }; }
        else { if (!(v > 0) || v > subtotal) throw new Error('Discount is more than the bill'); disc = { kind: 'amount', value: v, pence: v, reason }; }
      }
      const total = subtotal - disc.pence;
      const now = new Date().toISOString();
      const card = body.payment_method === 'card' || body.payment_method === 'split';
      const o = { id: orders.length + 1, number: orders.length + 1, order_type: body.order_type, taken_by: body.taken_by || null, table_ref: body.table_ref || null, group_id: null, customer_name: body.customer_name || null, customer_phone: body.customer_phone || null, delivery_address: body.delivery_address || null,
        status: card ? 'pending_payment' : 'new', payment_method: body.payment_method, subtotal_pence: subtotal, total_pence: total,
        discount_kind: disc.kind, discount_value: disc.value, discount_pence: disc.pence, discount_reason: disc.reason, payments: [],
        cash_tendered_pence: body.payment_method === 'cash' ? body.cash_tendered_pence : null, created_at: now, updated_at: now, lines };
      if (body.payment_method === 'cash' && total > 0) o.payments.push({ id: ++pid, method: 'cash', amount_pence: total, cash_tendered_pence: body.cash_tendered_pence ?? null, at: now });
      refresh(o);
      orders.unshift(o);
      if (body.link_to_order_id) group(o, orders.find(x => x.id === body.link_to_order_id));
      setTimeout(() => emit(o.status === 'pending_payment' ? 'order.updated' : 'order.created', o)); return json(o, 201);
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
