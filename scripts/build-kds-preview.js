// Builds a single self-contained HTML file that runs the kitchen display in a browser with no server,
// using an in-browser fake API and some demo orders. For demos only.
// Also writes the customer order board preview: node scripts/build-kds-preview.js [kds.html] [board.html]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { openDb, importMenu, getMenu } from '../server/db.js';
import { DEFAULT_SCREENS, DEFAULT_STAFF } from '../server/kds.js';

const out = process.argv[2] || 'dist/kds-preview.html';
const boardOut = process.argv[3] || out.replace(/[^/]+$/, 'board-preview.html');
const db = openDb(':memory:');
importMenu(db, JSON.parse(readFileSync('data/menu.seed.json', 'utf8')));
const menu = getMenu(db);

const shim = `
(() => {
  const MENU = ${JSON.stringify(menu)};
  const items = MENU.categories.flatMap(c => c.items.map(i => ({ ...i, category: c.name })));
  const byName = (n) => items.find(i => i.name === n);
  const listeners = new Set();
  const emit = (type, data) => listeners.forEach(ws => ws.onmessage?.({ data: JSON.stringify({ type, data }) }));
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const clone = (o) => JSON.parse(JSON.stringify(o));
  let settings = { deliveries_enabled: true };
  let screens = ${JSON.stringify(DEFAULT_SCREENS)};
  let staff = ${JSON.stringify(DEFAULT_STAFF)};
  let shift = { kitchen: ['brendan', 'eden'], foh: ['casey'] };
  const orders = []; let lineId = 1; const prep = [];

  // Pick the default (or first) option in each required group, like a real till order would
  const line = (name, quantity = 1, notes = null, extra = []) => {
    const it = byName(name);
    const mods = it.modifier_groups.flatMap(g => {
      const picks = g.modifiers.filter(m => extra.includes(m.name));
      if (picks.length) return picks.map(m => ({ ...m, group_name: g.name }));
      if (!g.min_select) return [];
      const d = g.modifiers.find(m => m.is_default) || g.modifiers[0];
      return [{ ...d, group_name: g.name }];
    });
    return { id: lineId++, item_id: it.id, category: it.category, name: it.name, station: it.station, quantity, notes, modifiers: mods, done: false };
  };
  const tillStaff = ['casey', 'bella', 'nick'];
  const add = (o, minsAgo = 0) => {
    const at = new Date(Date.now() - minsAgo * 60000).toISOString();
    const order = { id: orders.length + 1, number: orders.length + 1, status: 'new', payment_method: 'card',
      customer_name: null, table_ref: null, notes: null, created_at: at, paid_at: at, claims: {}, taken_by: tillStaff[orders.length % tillStaff.length], ...o };
    orders.push(order); return order;
  };
  add({ order_type: 'eat_in', table_ref: '3', lines: [line('Large Breakfast', 2, 'No beans on one'), line('Tea', 2), line('Orange Juice')] }, 14);
  add({ order_type: 'delivery', customer_name: 'Jo Bloggs', customer_phone: '07700 900123', delivery_address: '12 High St, Leeds LS1', notes: 'Ring the bell twice', lines: [line('Bacon Sandwich'), line('Chips'), line('Latte')] }, 8);
  add({ order_type: 'takeaway', customer_name: 'Sam', lines: [line('Sausage Sandwich', 1, 'Well done'), line('Cappuccino'), line('Hash Brown', 2), line('Biscoff Cheesecake')] }, 5);
  add({ order_type: 'delivery', source: 'just_eat', external_ref: '58213907', payment_method: 'just_eat', customer_name: 'Tom', taken_by: null, lines: [line('Bacon & Sausage Sandwich'), line('Chips'), line('Can of Pepsi Max')] }, 4);
  add({ order_type: 'collection', customer_name: 'Priya', payment_method: 'unpaid', lines: [line('The Scranwich'), line('Coke')] }, 2);
  add({ order_type: 'eat_in', table_ref: '7', lines: [line('Beans on Toast'), line('Flat White')] }, 1);
  add({ order_type: 'eat_in', table_ref: '3', customer_name: 'Bea', lines: [line('Medium Breakfast'), line('Latte')] }, 3); // same table as order 1
  const r = add({ order_type: 'takeaway', customer_name: 'Mo', lines: [line('Small Breakfast'), line('Tea')] }, 9);
  r.status = 'ready'; r.lines.forEach(l => l.done = true);
  orders[0].claims = { kitchen: 'brendan' }; orders[0].status = 'preparing'; orders[2].claims = { kitchen: 'eden' }; orders[2].status = 'preparing';
  prep.push(6.5, 8, 4.5, 11);

  // A new order lands every 40 seconds so the chime and flash can be seen
  const demo = [
    () => ({ order_type: 'takeaway', customer_name: 'Alex', lines: [line('Bacon & Sausage Sandwich'), line('Americano')] }),
    () => ({ order_type: 'eat_in', table_ref: '2', lines: [line('Medium Breakfast'), line('Hot Chocolate', 1, 'Extra cream')] }),
    () => ({ order_type: 'delivery', customer_name: 'Chris', customer_phone: '07700 900456', delivery_address: '4 Mill Lane', lines: [line('Spam Sandwich'), line('Chips', 2), line('Can of Sprite', 2)] }),
    () => ({ order_type: 'collection', customer_name: 'Lou', lines: [line('Cheese Toastie'), line('Latte')] }),
  ];
  let n = 0;
  setInterval(() => { if (!settings.deliveries_enabled && n % demo.length === 2) n++; emit('order.created', clone(add(demo[n++ % demo.length]()))); }, 40000);

  // Pretend the kitchen is working too, so the front of house screen gets its notifications:
  // every 20 seconds the kitchen starts the oldest unclaimed order, then finishes it 20 seconds later.
  const kitchenLines = (o) => o.lines.filter(l => (screens.assign[l.category] || screens.default) === 'kitchen');
  setInterval(() => {
    const open = orders.filter(o => ['new', 'preparing'].includes(o.status) && kitchenLines(o).some(l => !l.done));
    const doing = open.find(o => o.claims.kitchen && Date.now() - (o._claimedAt || 0) > 20000);
    if (doing) {
      kitchenLines(doing).forEach(l => l.done = true);
      if (doing.lines.every(l => l.done)) setStatus(doing, 'ready');
      emit('kds.lines', clone(doing)); return;
    }
    const next = open.find(o => !o.claims.kitchen);
    if (next) { next.claims.kitchen = shift.kitchen[0] || 'brendan'; next._claimedAt = Date.now(); if (next.status === 'new') next.status = 'preparing'; emit('kds.lines', clone(next)); }
  }, 20000);

  // Front of house changes an order 25 seconds in, so the "order changed" alert can be seen
  setTimeout(() => {
    const o = orders.find(x => x.table_ref === '7' && ['new', 'preparing'].includes(x.status)); if (!o) return;
    const added = line('Chips', 1, 'Extra salt'); o.lines.push(added);
    const gone = o.lines.find(l => l.name === 'Flat White'); if (gone) gone.removed_at = new Date().toISOString();
    o.amendments = [...(o.amendments || []), { id: 1, at: new Date().toISOString(), by: 'casey', changes: [
      { kind: 'added', line_id: added.id, name: 'Chips', quantity: 1 },
      ...(gone ? [{ kind: 'removed', line_id: gone.id, name: 'Flat White', quantity: 1 }] : []),
      { kind: 'note', before: null, after: 'Bring to table 7' }] }];
    o.notes = 'Bring to table 7';
    emit('order.updated', clone(o));
  }, 25000);
  // Finished orders for the Done list
  const doneList = () => orders.filter(o => ['ready', 'collected', 'cancelled'].includes(o.status)).map(o => ({ ...clone(o), finished_at: o.updated_at || o.created_at }));

  const setStatus = (o, s) => { const was = o.status; o.status = s; if (s === 'ready' && was !== 'ready') prep.push((Date.now() - Date.parse(o.paid_at)) / 60000); };
  window.fetch = async (url, opts = {}) => {
    url = String(url); if (url.startsWith('./')) url = url.slice(1); else if (!url.startsWith('/')) url = '/' + url; // pages use relative api/... paths
    const body = opts.body ? JSON.parse(opts.body) : null;
    const method = opts.method || 'GET';
    let m;
    if (url === '/api/menu') return json(MENU);
    if (url === '/api/settings') { if (method === 'PATCH') { settings = { ...settings, ...body }; emit('settings.updated', settings); } return json(settings); }
    if (url === '/api/kds/screens') { if (method === 'PUT') { screens = { ...body, assign: Object.fromEntries(Object.entries(body.assign).filter(([, v]) => v !== body.default)) }; setTimeout(() => emit('kds.screens', screens)); } return json(screens); }
    if (url === '/api/kds/staff') { if (method === 'PUT') { const used = new Set(); staff = body.map((p, i) => { let id = p.id || p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'); while (used.has(id)) id += '-2'; used.add(id); return { id, name: p.name, colour: p.colour }; }); setTimeout(() => emit('kds.staff', staff)); } return json(staff); }
    if (url === '/api/kds/shift') { if (method === 'PUT') { shift = { ...shift, [body.screen]: body.staff_ids }; setTimeout(() => emit('kds.shift', shift)); } return json(shift); }
    if ((m = url.match(/^\\/api\\/kds\\/orders\\/(\\d+)\\/claim$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (body.staff_id) { o.claims[body.screen] = body.staff_id; if (o.status === 'new') o.status = 'preparing'; } else delete o.claims[body.screen];
      setTimeout(() => emit('kds.lines', clone(o))); return json(clone(o));
    }
    if (url === '/api/board') return json(orders.filter(o => ['new', 'preparing', 'ready'].includes(o.status) && o.order_type !== 'delivery').map(o => ({
      id: o.id, number: o.number, name: (o.customer_name || '').split(' ')[0] || null, order_type: o.order_type,
      state: o.status === 'ready' ? 'ready' : o.status === 'preparing' || Object.keys(o.claims).length ? 'preparing' : 'received', since: o.updated_at || o.created_at })));
    if (url === '/api/kds/done') return json(doneList());
    if (url === '/api/kds/orders') return json(clone(orders.filter(o => ['new', 'preparing', 'ready'].includes(o.status))));
    if (url === '/api/kds/stats') return json({ completed: prep.length, avg_minutes: Math.round(prep.reduce((a, b) => a + b, 0) / prep.length * 10) / 10 });
    if ((m = url.match(/^\\/api\\/kds\\/orders\\/(\\d+)\\/lines$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      const ids = body.line_ids || o.lines.map(l => l.id);
      o.lines.forEach(l => { if (ids.includes(l.id)) l.done = body.done !== false; });
      const all = o.lines.every(l => l.done), any = o.lines.some(l => l.done);
      if (all) setStatus(o, 'ready'); else if (o.status === 'ready' || (any && o.status === 'new')) setStatus(o, 'preparing');
      setTimeout(() => emit('kds.lines', clone(o)));
      return json(clone(o));
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)$/)) && method === 'PATCH') {
      const o = orders.find(x => x.id === Number(m[1])); setStatus(o, body.status); setTimeout(() => emit('order.updated', clone(o))); return json(clone(o));
    }
    return json({ error: 'Not found' }, 404);
  };
  window.WebSocket = class { constructor() { listeners.add(this); setTimeout(() => this.onopen?.()); } close() {} };
})();`;

// Inline a page's CSS, JS and logo files, and put the fake API in front of it
const inline = (page, extraShim = '') => readFileSync(`public/${page}.html`, 'utf8')
  .replace(`<link rel="stylesheet" href="${page}.css">`, () => `<style>${readFileSync(`public/${page}.css`, 'utf8')}</style>`)
  .replace(`<script type="module" src="${page}.js"></script>`, () => `<script>${shim}${extraShim}</script>\n<script>(() => {${readFileSync(`public/${page}.js`, 'utf8')}})();</script>`)
  .replace(/<title>([^<]+)<\/title>/, '<title>$1 (preview)</title>')
  .replace('<script src="fullscreen.js"></script>', `<script>${readFileSync('public/fullscreen.js', 'utf8')}</script>`)
  .replace('<script src="testmode.js"></script>', '')
  .replace(/\s*<link rel="(manifest|apple-touch-icon)"[^>]*>/g, '')
  .replace(/(src|href)="brand\/([\w-]+\.png)"/g, (_, attr, f) => `${attr}="data:image/png;base64,${readFileSync('public/brand/' + f).toString('base64')}"`);

mkdirSync(out.replace(/\/[^/]+$/, ''), { recursive: true });
writeFileSync(out, inline('kds'));
console.log('Wrote', out);
// On the board preview, orders also move along on their own so the board changes while you watch
writeFileSync(boardOut, inline('board', `
setInterval(() => {
  window.__demoTick = (window.__demoTick || 0) + 1;
  fetch('/api/kds/orders').then(r => r.json()).then(list => {
    const ready = list.filter(o => o.status === 'ready');
    if (ready.length > 3) return fetch('/api/orders/' + ready[0].id, { method: 'PATCH', body: JSON.stringify({ status: 'collected' }) });
    const next = list.find(o => o.status !== 'ready');
    if (next) return fetch('/api/kds/orders/' + next.id + '/lines', { method: 'POST', body: JSON.stringify({ done: true }) });
  });
}, 12000);`));
console.log('Wrote', boardOut);
