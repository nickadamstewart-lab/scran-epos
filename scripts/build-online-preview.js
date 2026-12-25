// Builds the online ordering page as one HTML file that runs in a browser with no server: a pretend café answers its calls.
// For demos only: node --no-warnings scripts/build-online-preview.js [out.html]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDb, optionNames, importMenu, updateSettings, setItemSoldOut, getMenu } from '../server/db.js';
import { initOnline, onlineMenu, onlineSlots, shopStatus } from '../server/online.js';
import { initPhone } from '../server/phone.js';
import { pretendOnline } from '../server/online-pay.js';

const out = process.argv[2] || 'dist/online-preview.html';
const db = openDb(':memory:');
importMenu(db, JSON.parse(readFileSync('data/menu.seed.json', 'utf8')));
initPhone(db); initOnline(db);
// The imported menu has whatever was sold out that day; show it all but one, so both looks can be seen
for (const i of getMenu(db).categories.flatMap((c) => c.items)) setItemSoldOut(db, i.id, i.name === 'Jacket Spud');
updateSettings(db, { online_orders_enabled: true, delivery_postcodes: 'S65', delivery_charge_pence: 250, delivery_min_spend_pence: 1000 });
const menu = onlineMenu(db);
const named = (n) => menu.categories.flatMap((c) => c.items).find((i) => i.name === n)?.id;
menu.popular = ['The Scranwich', 'Large Breakfast', 'BEST Sandwich', 'Latte'].map(named).filter(Boolean);
const shop = shopStatus(db, pretendOnline());
// A quiet morning, whenever the preview is opened: today's date is worked out in the browser
const times = onlineSlots(db, 'collection', new Date('2026-12-09T06:00:00Z'))[1].times;

const shim = `(() => {
  const MENU = ${JSON.stringify(menu)}, SHOP = ${JSON.stringify(shop)}, TIMES = ${JSON.stringify(times)};
  const items = new Map(MENU.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
  const orders = new Map(); let n = 41;
  const reply = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
  const wait = (type) => (type === 'delivery' ? { min: 25, max: 35 } : { min: 10, max: 15 });
  const day = (k) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(Date.now() + k * 864e5));
  // The pretend kitchen: picked up after 6 seconds, cooked one thing at a time, ready after about 25
  const look = (o) => {
    const s = o.paid_at ? (Date.now() - o.paid_at) / 1000 : 0; const lines = o.bill.length;
    const stage = o.gone ? 'cancelled' : !o.paid_at ? 'paying' : o.scheduled_for ? 'scheduled' : s < 6 ? 'placed' : s < 12 ? 'started' : s < 25 ? 'cooking' : 'ready';
    const { gone, paid_at, ...v } = o;
    return { ...v, stage, number: paid_at ? o.number : null, chefs: s >= 6 ? ['Brendan'] : [], items_total: lines, items_done: stage === 'cooking' ? Math.floor((lines * (s - 12)) / 13) : 0,
      placed_at: new Date(paid_at || Date.now()).toISOString(), ready_at: stage === 'ready' ? new Date(paid_at + 25000).toISOString() : null };
  };
  const optionNames = ${optionNames};
  const place = (b) => {
    const bill = b.items.map((l) => { const i = items.get(l.item_id); const opts = i.groups.flatMap((g) => g.options).flatMap((x) => l.modifier_ids.filter((id) => id === x.id).map(() => x));
      return { qty: l.quantity, name: i.name, options: optionNames(opts), notes: l.notes, total_pence: l.quantity * opts.reduce((t, x) => t + x.price_pence, i.price_pence) }; });
    const delivery = b.order_type === 'delivery';
    if (delivery) bill.push({ qty: 1, name: 'Delivery', options: [], total_pence: SHOP.delivery.charge_pence });
    const total = bill.reduce((t, l) => t + l.total_pence, 0); const token = 'demo-' + ++n;
    orders.set(token, { number: n, name: b.name.split(' ')[0], order_type: b.order_type, bill, total_pence: total, to_pay_pence: total, payment: 'waiting', notes: b.notes,
      delivery_address: delivery ? b.address + ', ' + b.postcode.toUpperCase() : null, earns: b.loyalty ? Math.floor(total / 1000) : 0,
      scheduled_for: b.when === 'asap' ? null : new Date(b.when.replace(' ', 'T') + ':00Z').toISOString() });
    return { token, pay_url: 'pretend' };
  };
  window.fetch = async (url, opts = {}) => {
    const [path, q] = String(url).replace(/^api\\//, '').split('?'); const b = opts.body ? JSON.parse(opts.body) : {}; const type = new URLSearchParams(q).get('type');
    await new Promise((r) => setTimeout(r, 120));
    if (path === 'shop') return reply(SHOP);
    if (path === 'menu') return reply(MENU);
    if (path === 'times') return reply({ asap: true, wait: wait(type), days: [1, 2, 3, 4, 5, 6, 7].map((k) => ({ date: day(k), times: TIMES })) });
    if (path.startsWith('postcode/')) { const p = decodeURIComponent(path.slice(9)).toUpperCase().replace(/\\s/g, ''); return reply({ valid: /^[A-Z]{1,2}\\d[A-Z\\d]?\\d[A-Z]{2}$/.test(p), delivers: p.startsWith('S65') && p.length === 6, postcode: p }); }
    if (path === 'orders') return reply(place(b), 201);
    const [, token, act] = path.split('/'); const o = orders.get(decodeURIComponent(token));
    if (!o) return reply({ error: 'We can’t find that order' }, 404);
    if (act === 'pretend') { if (b.ok) { o.paid_at = Date.now(); o.payment = 'paid'; o.to_pay_pence = 0; } else o.payment = 'failed'; }
    if (act === 'pay') { o.payment = 'waiting'; return reply({ pay_url: 'pretend' }); }
    if (act === 'cancel') { o.gone = true; o.payment = 'expired'; }
    return reply(look(o));
  };
})();`;

const dir = 'public/order/';
const TYPES = { png: 'image/png', webp: 'image/webp', woff2: 'font/woff2' };
const data = (f) => `data:${TYPES[f.split('.').at(-1)]};base64,${readFileSync(dir + f).toString('base64')}`;
const css = readFileSync(`${dir}order.css`, 'utf8').replace(/url\(((?:fonts|img)\/[^)]+)\)/g, (_m, f) => `url(${data(f)})`);
const inline = (js) => js.replace(/<\/script/g, '<\\/script');
const html = readFileSync(`${dir}index.html`, 'utf8')
  .replace(/<title>.*<\/title>/, '<title>Scran online ordering (preview)</title>\n<meta name="claude:search" content="A preview of a breakfast café’s online ordering page: pick from the menu, choose bread, sauces and extras, check out for collection or delivery, make a pretend card payment and follow the order through the kitchen. Red, black and cream poster look with chunky lettering. Like a takeaway ordering or food ordering website.">')
  .replace('<link rel="stylesheet" href="order.css">', () => `<style>${css}</style>`)
  .replace('<link rel="icon" href="img/mark.png">\n', '')
  .replace(/src="(img\/[^"]+)"/g, (_m, f) => `src="${data(f)}"`)
  .replace('<script src="order.js"></script>', () => `<script>${inline(shim)}</script>\n<script>${inline(readFileSync(`${dir}order.js`, 'utf8'))}</script>`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(`Wrote ${out} (${Math.round(html.length / 1024)} KB)`);
