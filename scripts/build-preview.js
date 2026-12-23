// Builds a single self-contained HTML file that runs the till in a browser with no server,
// using an in-browser fake API. For demos only; real orders go through the server.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { openDb, importMenu, getMenu, getTables, getSettings } from '../server/db.js';
import { DEFAULT_STAFF } from '../server/kds.js';
import QRCode from 'qrcode';

const out = process.argv[2] || 'dist/preview.html';
const db = openDb(':memory:');
importMenu(db, JSON.parse(readFileSync('data/menu.seed.json', 'utf8')));
const menu = getMenu(db);
const tables = getTables(db);
// The real passcode is not in this public repo: set PREVIEW_PASSCODE when building. Without it the demo code is 0000.
const PASS = process.env.PREVIEW_PASSCODE || '0000';

// The customer side (customer display, phone tracker, cafe board), each a real page in a frame using the fake API
const brandInline = (html) => html.replace(/(src|href)="brand\/([\w-]+\.png)"/g, (_, attr, f) => `${attr}="data:image/png;base64,${readFileSync('public/brand/' + f).toString('base64')}"`);
const pageDoc = (file, edit = (js) => js) => brandInline(readFileSync(`public/${file}`, 'utf8')
  .replace(/<link rel="(manifest|apple-touch-icon|icon)"[^>]*>/g, '')
  .replace(/<link rel="stylesheet" href="([\w-]+\.css)">/g, (_, f) => `<style>${readFileSync('public/' + f, 'utf8')}</style>`)
  .replace(/<script (?:type="module" )?src="([\w-]+\.js)"><\/script>/g, (_, f) => `<script>${edit(readFileSync('public/' + f, 'utf8'), f).replace(/<\/script/g, '<\\/script')}</script>`));
const DOCS = {
  display: pageDoc('display.html'),
  phone: pageDoc('track.html', (js, f) => f === 'track.js' ? js.replace("new URLSearchParams(location.search).get('o')", "(window.__TRACK_TOKEN || new URLSearchParams(location.search).get('o'))") : js),
  board: pageDoc('board.html'),
};
// Scanning the preview's QR code on a real phone opens the live till, which won't know the pretend order
const QR = await QRCode.toString('https://scran.cafe/till/track.html?o=preview', { type: 'svg', margin: 1, color: { dark: '#151515', light: '#ffffff' } });
const customerSide = readFileSync('scripts/preview/customer-side.js', 'utf8').replace('__QR_SVG__', () => JSON.stringify(QR));
const customerPanel = readFileSync('scripts/preview/customer-panel.js', 'utf8').replace('__DOCS__', () => JSON.stringify(DOCS).replace(/<\/script/g, '<\\/script'));

const shim = `
(() => {
  const MENU = ${JSON.stringify(menu)};
  const PREVIEW_PASS = ${JSON.stringify(PASS)};
  const orders = []; const listeners = new Set(); let popFrom = new Set();
  const items = new Map(MENU.categories.flatMap(c => c.items).map(i => [i.id, i]));
  const emit = (type, data) => listeners.forEach(ws => ws.onmessage?.({ data: JSON.stringify({ type, data }) }));
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  // Fake card reader: approves 4 seconds after the amount is sent, unless cancelled first
  const checkouts = new Map();
  // Every till setting with its default, plus sample opening hours so the Phone screen has something to show
  const settings = { ...${JSON.stringify(getSettings(db))}, phone_agent_enabled: true, phone_orders_enabled: true,
    opening_hours: { mon: '08:00-15:00', tue: '08:00-15:00', wed: '08:00-15:00', thu: '08:00-15:00', fri: '08:00-15:00', sat: '08:00-14:00', sun: '' } };
  // Phone desk: pretend bookings, a callback and a call so the screen isn't empty
  const pToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const pBookings = [
    { id: 1, ref: 'SCRAN-7KQ2MX', date: pToday, time: '11:30', ends_time: '12:30', party_size: 4, tables: [1], purpose: 'scran_slam', slam_count: 2, customer_name: 'Dave', customer_phone: '07700 900321', requirements: null, notes: null, status: 'confirmed', source: 'ai_telephone' },
    { id: 2, ref: 'SCRAN-M3XPQ7', date: pToday, time: '12:00', ends_time: '13:00', party_size: 5, tables: [2, 3], purpose: 'general_visit', customer_name: 'Priya Shah', customer_phone: '+447700900654', allergy_notes: 'Coeliac', requirements: null, notes: 'Birthday', status: 'confirmed', source: 'online' },
    { id: 3, ref: 'SCRAN-9TRW4H', date: pToday, time: '12:30', ends_time: '13:30', party_size: 2, tables: [4], purpose: 'general_visit', customer_name: 'Jo', customer_phone: '07700 900111', requirements: 'Highchair', notes: null, status: 'confirmed', source: 'till' },
  ];
  const pBlocks = [];
  // The diary's sums, simplified: 7 tables of 4, 60 minute bookings, every 30 minutes from opening to an hour before close
  const pDay = (d) => {
    const h = settings.special_hours[d] ?? settings.opening_hours[['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(d + 'T12:00:00Z').getUTCDay()]] ?? '';
    const m = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5); const hm = (x) => String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
    const times = []; if (h) for (let t = m(h.split('-')[0]); t <= m(h.split('-')[1]) - 60; t += 30) times.push(hm(t));
    const blocks = pBlocks.filter(k => k.date === d);
    const slots = times.map(time => {
      const f = m(time), to = f + 60;
      if (blocks.some(k => f < (k.to_time === '24:00' ? 1440 : m(k.to_time)) && to > m(k.from_time))) return { time, tables_free: 0, available: false };
      const used = pBookings.filter(b => b.date === d && b.status !== 'cancelled' && f < m(b.ends_time) && to > m(b.time)).reduce((n, b) => n + b.tables.length, 0);
      return { time, tables_free: 7 - used, available: used < 7 };
    });
    const closed = !times.length || (slots.length && slots.every(x => !x.available && blocks.length));
    return { date: d, bookings: pBookings.filter(b => b.date === d).sort((a, b) => a.time.localeCompare(b.time)), blocks, times, slots, tables: 7, closed_dates: closed ? [d] : [] };
  };
  const pCallbacks = [{ id: 1, customer_name: 'Sam', customer_phone: '07700 900987', reason: 'large_order', summary: 'Wants 20 breakfast sandwiches for an office on Friday', preferred_time: 'after 2pm', status: 'open', created_at: new Date().toISOString() }];
  const pFeedback = [];
  const pCalls = [
    { call_id: 'c2', caller: '+447700900456', started_at: new Date(Date.now() - 60000).toISOString(), ended_at: null, outcome: null, summary: null, sandbox: 0, transcript_lines: 3, status: { live: true, label: 'Live', complete: null } },
    { call_id: 'c1', caller: '+447700900321', started_at: new Date(Date.now() - 1800000).toISOString(), ended_at: new Date(Date.now() - 1700000).toISOString(), outcome: 'reservation_created', summary: 'Booked a table for 4 for the Scran Slam', sandbox: 0, cost_pence: 7.4, transcript_lines: 4, status: { label: 'Table booked', complete: true } },
    { call_id: 'c0', caller: '+447700900987', started_at: new Date(Date.now() - 3600000).toISOString(), ended_at: new Date(Date.now() - 3540000).toISOString(), outcome: 'caller_hung_up', summary: null, sandbox: 0, cost_pence: 4.6, transcript_lines: 2, status: { label: 'Hung up before ordering', complete: false } }];
  const pTranscripts = {
    c2: [{ id: 1, who: 'ai', text: 'Hello, Scran?' }, { id: 2, who: 'caller', text: "Hiya, can I get a sausage sandwich for collection?" }, { id: 3, who: 'ai', text: 'Course you can. Is that a large?' }],
    c1: [{ id: 4, who: 'ai', text: 'Hello, Scran?' }, { id: 5, who: 'caller', text: 'Can I book a table for four on Saturday for the Slam?' }, { id: 6, who: 'ai', text: "Twelve o'clock is free. Shall I book that?" }, { id: 7, who: 'caller', text: 'Yes please.' }],
    c0: [{ id: 8, who: 'ai', text: 'Hello, Scran?' }, { id: 9, who: 'caller', text: 'How much is a bacon sandwich?' }],
  };
  const phoneAdmin = (url, method, body) => {
    if (url === '/api/phone-admin/blocked' && method === 'POST') { (window.pBlocked ||= []).push({ number: body.number, at: new Date().toISOString() }); return { ok: true }; }
    if (url.startsWith('/api/phone-admin/blocked/') && method === 'DELETE') { const n = decodeURIComponent(url.split('/').pop()); window.pBlocked = (window.pBlocked || []).filter(b => b.number !== n); return { ok: true }; }
    if (url === '/api/phone-admin/openai-spend') return { available: true, month_usd: 4.82, month_gbp: 3.81, since: new Date().toISOString().slice(0, 8) + '01', project: null };
    if (url.startsWith('/api/phone-admin/calls/')) return { lines: pTranscripts[url.split('/')[4]] || [] };
    if (url === '/api/phone-admin') return { bookings: pBookings.filter(b => b.status !== 'cancelled'), callbacks: pCallbacks, feedback: pFeedback, calls: pCalls, transfers_today: 0, blocked: window.pBlocked || [], usage: { calls: 7, calls_cap: 60, minutes: 23, spend_pence: 345, spend_cap_pence: 1500 } };
    if (url.startsWith('/api/phone-admin/bookings?')) return pDay(new URL('http://x' + url).searchParams.get('date'));
    if (url === '/api/phone-admin/bookings' && method === 'POST') {
      const end = (+body.time.slice(0, 2) + 1).toString().padStart(2, '0') + body.time.slice(2);
      const b = { id: pBookings.length + 1, ref: 'SCRAN-' + Math.random().toString(36).slice(2, 8).toUpperCase(), status: 'confirmed', source: 'till', purpose: 'general_visit', notes: null, ends_time: end, tables: [5], ...body };
      pBookings.push(b); return b;
    }
    if (url === '/api/phone-admin/blocks' && method === 'POST') { const k = { id: pBlocks.length + 1, from_time: body.from_time || '00:00', to_time: body.to_time || '24:00', ...body }; pBlocks.push(k); return { block: k, bookings_in_place: 0 }; }
    const parts = url.split('/'); // ['', 'api', 'phone-admin', kind, id, action]
    if (parts[3] === 'blocks' && method === 'DELETE') { pBlocks.splice(pBlocks.findIndex(k => k.id === Number(parts[4])), 1); return { ok: true }; }
    if (parts[3] === 'bookings' && parts[4]) { const b = pBookings.find(x => x.id === Number(parts[4])); b.status = body.status; return b; }
    if (parts[3] === 'callbacks' && parts[5] === 'done') { pCallbacks.find(x => x.id === Number(parts[4])).status = 'done'; return { ok: true }; }
    if (parts[3] === 'feedback' && parts[5] === 'done') { pFeedback.find(x => x.id === Number(parts[4])).status = 'done'; return { ok: true }; }
  };
  let TABLES = ${JSON.stringify(tables)};
  const group = (o, to) => {
    const g = to.group_id ?? to.id; to.group_id = g;
    const mine = o.group_id != null ? orders.filter(x => x.group_id === o.group_id) : [o];
    mine.forEach(x => { x.group_id = g; });
    orders.filter(x => x.group_id === g).forEach(x => setTimeout(() => emit('order.updated', x)));
  };
  let pid = 0;
  const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  // Scheduled orders (same rules as the server): held off the kitchen until 30 minutes before they're due
  const LEAD_MS = (settings.scheduled_lead_minutes ?? 30) * 60000;
  const held = (o) => !!o.scheduled_for && Date.parse(o.scheduled_for) - LEAD_MS > Date.now();
  const checkWhen = (iso) => {
    if (!iso) return null;
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) throw new Error('Pick a time for the scheduled order');
    if (t < Date.now() - 60000) throw new Error('That time has already gone. Pick a later time.');
    if (t > Date.now() + 8 * 86400000) throw new Error('Orders can only be scheduled up to 7 days ahead');
    return new Date(t).toISOString();
  };
  // Pretend cards so the preview shows returning customers (the real reader gives Square's card fingerprint)
  const DEMO_CARDS = [{ fingerprint: 'visa', brand: 'VISA', last4: '4242' }, { fingerprint: 'mc', brand: 'MASTERCARD', last4: '5100' }, { fingerprint: 'amex', brand: 'AMERICAN_EXPRESS', last4: '0005' }];
  const fingerprints = new Map(); // payment id → card fingerprint (kept off the order, like the server)
  const insight = (o) => {
    const fps = new Set(o.payments.map(p => fingerprints.get(p.id)).filter(Boolean));
    const cardPay = o.payments.find(p => fingerprints.get(p.id));
    const m = o.customer_id != null ? member(o.customer_id) : null;
    if (!m && !fps.size) return { known: false, paid_by: o.payments.some(p => p.method === 'card') ? 'card' : (o.payments[0]?.method || o.payment_method) };
    const past = orders.filter(x => x.id !== o.id && x.created_at <= o.created_at && !['cancelled', 'pending_payment'].includes(x.status)
      && ((m && x.customer_id === m.id) || x.payments.some(p => fps.has(fingerprints.get(p.id))))).sort((a, b) => b.created_at.localeCompare(a.created_at));
    const qty = new Map();
    for (const x of [o, ...past]) for (const l of x.lines) if (l.item_id) qty.set(l.name, (qty.get(l.name) || 0) + l.quantity);
    const since30 = new Date(Date.now() - 30 * 86400000).toISOString();
    return { known: true, recognised_by: m && fps.size ? 'loyalty and card' : m ? 'loyalty' : 'card', first_visit: !past.length, visits: past.length + 1,
      visits_last_30_days: past.filter(x => x.created_at >= since30).length + 1, last_visit_at: past[0]?.created_at ?? null,
      spent_pence: past.reduce((t, x) => t + x.total_pence, 0) + o.total_pence,
      usual: past.length ? [...qty].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null : null,
      card: cardPay ? { brand: cardPay.card_brand, last4: cardPay.card_last4 } : null,
      member: m ? { id: m.id, name: m.name, sausages: m.sausages, reward_ready: m.reward_ready } : null };
  };
  // Loyalty: 1 sausage per £10 spent, 5 sausages = £5 off (balances worked out from orders, like the server)
  const LOYALTY = { min_spend_pence: 1000, sausages_for_reward: 5, reward_pence: 500 };
  const customers = [];
  const counts = (o) => !['cancelled', 'pending_payment'].includes(o.status) && o.payment_method !== 'unpaid';
  const member = (id) => {
    const c = customers.find(x => x.id === id); if (!c) return null;
    const mine = orders.filter(o => o.customer_id === id);
    const net = (o) => o.total_pence - (o.refunded_pence || 0);
    const spend = mine.filter(counts).reduce((t, o) => t + net(o), 0);
    const used = mine.filter(o => o.status !== 'cancelled').reduce((t, o) => t + (o.loyalty_sausages_used || 0), 0);
    // Each paid order's sausages last 3 months; the reward uses the oldest first (same as the server)
    const expiry = (at) => { const d = new Date(at), day = d.getUTCDate(); d.setUTCMonth(d.getUTCMonth() + 3, 1); d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())); return d.toISOString(); };
    const events = [];
    for (const o of mine) {
      const n = counts(o) ? Math.floor(net(o) / 1000) : 0;
      if (n > 0) events.push({ at: o.created_at, earn: n, expires: expiry(o.created_at) });
      if (o.status !== 'cancelled' && o.loyalty_sausages_used > 0) events.push({ at: o.created_at, use: o.loyalty_sausages_used });
    }
    events.sort((a, b) => a.at.localeCompare(b.at) || (a.earn ? -1 : 1));
    const batches = [];
    for (const e of events) {
      if (e.earn) { batches.push({ left: e.earn, expires: e.expires }); continue; }
      let need = e.use;
      for (const b of batches) { if (need <= 0) break; if (b.expires <= e.at || !b.left) continue; const take = Math.min(need, b.left); b.left -= take; need -= take; }
    }
    const nowIso = new Date().toISOString();
    const live = batches.filter(b => b.left > 0 && b.expires > nowIso);
    const sausages = live.reduce((t, b) => t + b.left, 0);
    const next_expiry = live[0] ? { count: live.filter(b => b.expires.slice(0, 10) === live[0].expires.slice(0, 10)).reduce((t, b) => t + b.left, 0), at: live[0].expires } : null;
    return { ...c, spend_pence: spend, sausages, next_expiry, reward_ready: sausages >= 5 };
  };
  const phoneOf = (raw) => { let d = String(raw || '').replace(/\\D/g, ''); if (d.startsWith('44')) d = '0' + d.slice(2); return d; };
  const withLoyalty = (o) => {
    if (o.customer_id == null) return o;
    const c = member(o.customer_id);
    o.loyalty = { customer_id: c.id, name: c.name, sausages: c.sausages, reward_ready: c.reward_ready, next_expiry: c.next_expiry,
      earned: counts(o) ? Math.floor((o.total_pence - (o.refunded_pence || 0)) / 1000) : 0, used: o.loyalty_sausages_used };
    return o;
  };
  let rid = 0;
  const refresh = (o) => {
    o.refunds ||= []; o.refunded_pence = o.refunds.reduce((t, r) => t + r.amount_pence, 0);
    for (const p of o.payments) { p.refunded_pence = o.refunds.filter(r => r.payment_id === p.id).reduce((t, r) => t + r.amount_pence, 0); p.refundable_pence = p.amount_pence - p.refunded_pence; }
    withLoyalty(o); o.paid_pence = o.payments.reduce((s, p) => s + p.amount_pence, 0); o.refundable_pence = o.paid_pence - o.refunded_pence;
    o.remaining_pence = o.status === 'cancelled' || o.payment_method === 'comp' ? 0 : Math.max(0, o.total_pence - o.paid_pence); return o;
  };
  // Takes one payment (cash or card); the order goes to the kitchen once it is fully paid
  const pay = (o, method, amount, extra = {}) => {
    const topUp = ['scheduled', 'new', 'preparing', 'ready', 'collected'].includes(o.status) && o.remaining_pence > 0;
    if (o.status !== 'pending_payment' && !topUp) throw new Error('Order is not waiting for payment');
    const amt = amount == null ? o.remaining_pence : Number(amount);
    if (!(amt > 0)) throw new Error('Enter an amount to pay');
    if (amt > o.remaining_pence) throw new Error('Only ' + (o.remaining_pence / 100).toFixed(2) + ' is left to pay');
    const card = method === 'card' ? extra.card : null;
    o.payments.push({ id: ++pid, method, amount_pence: amt, cash_tendered_pence: extra.cash ?? null, taken_by: extra.by ?? null, at: new Date().toISOString(),
      card_brand: card?.brand ?? null, card_last4: card?.last4 ?? null });
    if (card) {
      fingerprints.set(o.payments[o.payments.length - 1].id, card.fingerprint);
      if (o.customer_id == null) {
        const owners = new Set(orders.filter(x => x.customer_id != null && x.status !== 'cancelled' && x.payments.some(p => fingerprints.get(p.id) === card.fingerprint)).map(x => x.customer_id));
        if (owners.size === 1) o.customer_id = [...owners][0];
      }
    }
    refresh(o);
    if (topUp) { const ms = new Set(o.payments.map(p => p.method)); if (o.payment_method === 'unpaid' && ms.size === 1) o.payment_method = method; else if (ms.size > 1 || o.payment_method !== method) o.payment_method = 'split'; setTimeout(() => emit('order.updated', o)); return false; }
    if (o.remaining_pence > 0) { setTimeout(() => emit('order.updated', o)); return false; }
    const methods = new Set(o.payments.map(p => p.method));
    o.payment_method = o.payment_method !== 'split' && methods.size === 1 ? method : 'split';
    o.status = held(o) ? 'scheduled' : 'new'; if (o.scheduled_for && o.status === 'new') o.released_at = new Date().toISOString();
    refresh(o); setTimeout(() => emit('order.created', o)); return true;
  };
  const cardState = (o) => {
    const c = checkouts.get(o.card_checkout_id);
    if (c.cancelled) return { id: c.id, status: 'cancelled', reason: 'SELLER_CANCELED' };
    const done = Date.now() - c.at >= 4000;
    if (done && !c.paid && o.remaining_pence > 0) { c.paid = true; pay(o, 'card', c.amount, { card: c.card }); }
    return { id: c.id, status: done ? 'completed' : 'in_progress', payment_id: done ? 'demo' : null, amount_pence: c.amount };
  };
  const dayReport = () => {
    const live = orders.filter(o => o.status !== 'cancelled' && o.status !== 'pending_payment');
    const voids = orders.filter(o => o.status === 'cancelled' && o.voided_at);
    const sum = (l, f) => l.reduce((t, o) => t + (f(o) || 0), 0);
    const takings = {}, refunds = {}, byType = {};
    for (const o of orders) for (const p of o.payments) { const t = o.status === 'cancelled' ? refunds : takings; t[p.method] = (t[p.method] || 0) + p.amount_pence; }
    // Refund still due on voided orders = paid - already refunded; refunds given today by method
    for (const o of orders) if (o.status === 'cancelled') for (const r of o.refunds || []) { refunds[r.method] -= r.amount_pence; if (refunds[r.method] <= 0) delete refunds[r.method]; }
    const given = orders.flatMap(o => o.refunds || []); const byMethod = {};
    for (const r of given) byMethod[r.method] = (byMethod[r.method] || 0) + r.amount_pence;
    for (const o of live) { byType[o.order_type] ??= { orders: 0, total_pence: 0 }; byType[o.order_type].orders++; byType[o.order_type].total_pence += o.total_pence; }
    const rewarded = live.filter(o => o.loyalty_reward_pence > 0);
    const comps = live.filter(o => o.discount_kind === 'comp'), disc = live.filter(o => o.discount_kind && o.discount_kind !== 'comp');
    return { day: today(), orders: live.length, gross_pence: sum(live, o => o.subtotal_pence),
      discounts: { count: disc.length, pence: sum(disc, o => o.discount_pence) }, comps: { count: comps.length, pence: sum(comps, o => o.discount_pence) },
      loyalty_rewards: { count: rewarded.length, pence: sum(rewarded, o => o.loyalty_reward_pence) },
      net_pence: sum(live, o => o.total_pence), takings_pence: takings, refunds: { count: given.length, pence: given.reduce((t, r) => t + r.amount_pence, 0), by_method: byMethod }, unpaid_pence: sum(live.filter(o => o.payment_method === 'unpaid'), o => o.total_pence),
      voids: { count: voids.length, pence: sum(voids, o => o.total_pence), refunded_pence: refunds }, by_type: byType,
      average_pence: live.length ? Math.round(sum(live, o => o.total_pence) / live.length) : 0 };
  };
  let lid = 0;
  const priceLine = (l) => {
    const qty = Number(l.quantity ?? 1);
    if (l.custom_name != null) {
      const unit = Number(l.custom_price_pence);
      if (!String(l.custom_name).trim() || !(unit >= 0 && unit <= 50000)) throw new Error('Custom items need a name and a price up to £500');
      return { id: ++lid, item_id: null, name: String(l.custom_name).trim(), station: 'kitchen', quantity: qty, unit_price_pence: unit, line_total_pence: unit * qty, notes: l.notes || null, modifiers: [] };
    }
    const it = items.get(l.item_id);
    const mods = it.modifier_groups.flatMap(g => g.modifiers.filter(m => (l.modifier_ids || []).includes(m.id)).map(m => ({ ...m, modifier_id: m.id, group_name: g.name })));
    const unit = it.price_pence + mods.reduce((s, m) => s + m.price_pence, 0);
    return { id: ++lid, item_id: it.id, name: it.name, station: it.station, quantity: qty, unit_price_pence: unit, line_total_pence: unit * qty, notes: l.notes || null, modifiers: mods };
  };
  const lineText = (l) => l.quantity + 'x ' + l.name + (l.modifiers && l.modifiers.length ? ', ' + l.modifiers.map(m => m.name).join(', ') : '') + (l.notes ? ' ("' + l.notes + '")' : '');
  // Front of house changes an order in the kitchen (same rules as the server's amendOrder)
  const amend = (o, body) => {
    if (!['scheduled', 'new', 'preparing', 'ready'].includes(o.status)) throw new Error('Only orders in the kitchen can be amended');
    const at = new Date().toISOString(); const changes = [];
    const live = o.lines.filter(l => !l.removed_at);
    const remove = (body.remove || []).map(Number);
    if (live.length - remove.length + (body.add || []).length < 1) throw new Error('An order needs at least one item. Void it instead.');
    for (const id of remove) { const l = live.find(x => x.id === id); l.removed_at = at; changes.push({ kind: 'removed', line_id: id, name: l.name, quantity: l.quantity, before: lineText(l) }); }
    let busier = false;
    for (const c of body.change || []) {
      const l = live.find(x => x.id === c.line_id); const before = lineText(l);
      const n = priceLine(l.item_id == null ? { custom_name: l.name, custom_price_pence: l.unit_price_pence, quantity: c.quantity, notes: c.notes } : { item_id: l.item_id, quantity: c.quantity, modifier_ids: c.modifier_ids, notes: c.notes });
      if (n.quantity > l.quantity || n.modifiers.length !== l.modifiers.length) busier = true;
      Object.assign(l, { quantity: n.quantity, unit_price_pence: n.unit_price_pence, line_total_pence: n.line_total_pence, notes: n.notes, modifiers: n.modifiers });
      if (before !== lineText(l)) changes.push({ kind: 'changed', line_id: l.id, name: l.name, quantity: l.quantity, before, after: lineText(l) });
    }
    for (const a of body.add || []) { const n = priceLine(a); o.lines.push(n); busier = true; changes.push({ kind: 'added', line_id: n.id, name: n.name, quantity: n.quantity, after: lineText(n) }); }
    if (!changes.length) throw new Error('Nothing has changed');
    const sub = o.lines.filter(l => !l.removed_at).reduce((t, l) => t + l.line_total_pence, 0);
    const disc = o.discount_kind === 'comp' ? sub : o.discount_kind === 'percent' ? Math.round(sub * o.discount_value / 100) : o.discount_kind === 'amount' ? Math.min(o.discount_value, sub) : 0;
    const reward = o.loyalty_reward_pence > 0 ? Math.min(500, sub - disc) : 0;
    Object.assign(o, { subtotal_pence: sub, discount_pence: disc, loyalty_reward_pence: reward, total_pence: sub - disc - reward, status: o.status === 'ready' && busier ? 'preparing' : o.status });
    (o.amendments ||= []).push({ id: o.amendments.length + 1, at, by: body.by || null, changes }); o.last_amended_at = at;
    refresh(o); setTimeout(() => emit('order.updated', o));
    return { ...o, refund_due_pence: Math.max(0, o.refundable_pence - o.total_pence) };
  };
  // ---- Cash up (mirrors server/cashup.js) ----
  const cashS = []; const cashM = []; let cmid = 0;
  const DENOMS = [5000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5, 2, 1]; let MAKEUP = { 1000: 2, 500: 4, 200: 10, 100: 20, 50: 20, 20: 25, 10: 30, 5: 20, 2: 25, 1: 50 };
  const openS = () => cashS.find(s => !s.closed_at);
  const lastS = () => cashS.filter(s => s.closed_at).slice(-1)[0];
  const countTot0 = (c) => Object.entries(c || {}).reduce((t, e) => t + Number(e[0]) * (Number(e[1]) || 0), 0);
  const carried = () => (lastS() ? lastS().next_float_pence : countTot0(MAKEUP));
  const carriedCounts = () => (lastS() ? lastS().next_float_counts : Object.assign({}, MAKEUP));
  const ensureS = () => openS() || (cashS.push({ id: cashS.length + 1, opened_at: new Date().toISOString(), opened_by: null, float_pence: carried(), float_carried_pence: carried(), float_confirmed: 0 }), openS());
  const countTot = (c) => Object.entries(c || {}).reduce((t, e) => t + Number(e[0]) * (Number(e[1]) || 0), 0);
  const cashSum = (s, until) => {
    const prev = cashS.filter(x => x.id < s.id && x.closed_at).slice(-1)[0]; const after = prev ? prev.closed_at : '0000';
    const inW = (at) => at > after && at <= until;
    const pays = orders.flatMap(o => o.payments || []).filter(p => inW(p.at));
    const refs = orders.flatMap(o => o.refunds || []).filter(r => inW(r.at));
    const agg = (l) => ({ count: l.length, pence: l.reduce((t, x) => t + x.amount_pence, 0) });
    const moves = cashM.filter(m => m.session_id === s.id);
    const pin = moves.filter(m => m.kind === 'paid_in').reduce((t, m) => t + m.amount_pence, 0), pout = moves.filter(m => m.kind === 'paid_out').reduce((t, m) => t + m.amount_pence, 0);
    const cs = agg(pays.filter(p => p.method === 'cash')), cc = agg(pays.filter(p => p.method === 'card'));
    const cr = agg(refs.filter(r => r.how === 'cash')), ccr = agg(refs.filter(r => r.how !== 'cash'));
    return { z_number: s.id, from: prev ? prev.closed_at : null, opened_at: s.opened_at, opened_by: s.opened_by, float_pence: s.float_pence, float_carried_pence: s.float_carried_pence, float_confirmed: !!s.float_confirmed,
      cash_sales: cs, card_sales: cc, cash_refunds: cr, card_refunds: ccr, paid_in_pence: pin, paid_out_pence: pout, movements: moves,
      expected_cash_pence: s.float_pence + cs.pence - cr.pence + pin - pout, card_net_pence: cc.pence - ccr.pence };
  };
  const zOut = (s) => ({ id: s.id, z_number: s.id, opened_at: s.opened_at, closed_at: s.closed_at, closed_by: s.closed_by, counts: s.counts, counted_pence: s.counted_pence, expected_pence: s.expected_pence,
    variance_pence: s.variance_pence, card_machine_pence: s.card_machine_pence, next_float_pence: s.next_float_pence, next_float_counts: s.next_float_counts, banked_pence: s.banked_pence, notes: s.notes, summary: s.summary });
  const cashStatus = () => ({ open: openS() ? cashSum(openS(), new Date().toISOString()) : null, carried_float_pence: carried(), carried_float_counts: carriedCounts(), float_makeup: Object.assign({}, MAKEUP), last_cashup: lastS() ? zOut(lastS()) : null, denominations: DENOMS });
  const cashRoute = (url, method, body) => {
    if (url === '/api/cash') return cashStatus();
    if (url === '/api/cash/open') { const s = ensureS(); s.float_pence = body.counts ? countTot(body.counts) : (body.float_pence == null ? s.float_pence : body.float_pence); s.float_confirmed = 1; s.opened_by = body.by || s.opened_by; return cashStatus(); }
    if (url === '/api/cash/movements') {
      if (!(body.amount_pence > 0)) throw new Error('Enter an amount');
      if (!String(body.reason || '').trim()) throw new Error(body.kind === 'paid_out' ? 'Say what the money was for, e.g. milk' : 'Say where the money came from');
      cashM.push({ id: ++cmid, session_id: ensureS().id, kind: body.kind, amount_pence: body.amount_pence, reason: body.reason.trim(), by: body.by || null, at: new Date().toISOString() }); return cashStatus();
    }
    let m;
    if ((m = url.match(/^\\/api\\/cash\\/movements\\/(\\d+)$/))) { const i = cashM.findIndex(x => x.id === Number(m[1])); if (i >= 0) cashM.splice(i, 1); return cashStatus(); }
    if (url === '/api/cash/close') {
      const s = ensureS(); const counted = countTot(body.counts); const leave = body.float_counts || Object.assign({}, MAKEUP); const nf = countTot(leave);
      for (const d in leave) if (leave[d] > (body.counts[d] || 0)) throw new Error('You counted ' + (body.counts[d] || 0) + ' of that coin, so you can\\'t leave ' + leave[d] + '. Change the float for tomorrow.');
      if (nf > counted) throw new Error('There\\'s only £' + (counted / 100).toFixed(2) + ' in the drawer to leave as a float');
      const at = new Date().toISOString(); const sum = cashSum(s, at); const cm = body.card_machine_pence == null ? null : body.card_machine_pence;
      Object.assign(s, { closed_at: at, closed_by: body.by || null, counts: body.counts, counted_pence: counted, expected_pence: sum.expected_cash_pence, variance_pence: counted - sum.expected_cash_pence,
        card_machine_pence: cm, next_float_pence: nf, next_float_counts: leave, banked_pence: counted - nf, notes: String(body.notes || '').trim() || null });
      s.summary = Object.assign({}, sum, { closed_at: at, counted_pence: counted, variance_pence: s.variance_pence, card_machine_pence: cm, card_variance_pence: cm == null ? null : cm - sum.card_net_pence, next_float_pence: nf, next_float_counts: leave, bank_counts: Object.fromEntries(Object.entries(body.counts).map(e => [e[0], e[1] - (leave[e[0]] || 0)]).filter(e => e[1] > 0)), banked_pence: s.banked_pence, sales: dayReport() });
      return zOut(s);
    }
    if (url === '/api/cash/float-makeup') { MAKEUP = Object.fromEntries(Object.entries(body.counts).filter(e => e[1] > 0)); return { float_makeup: MAKEUP }; }
    if (url === '/api/cashups') return cashS.filter(s => s.closed_at).reverse().map(zOut);
    if ((m = url.match(/^\\/api\\/cashups\\/(\\d+)$/))) return zOut(cashS[Number(m[1]) - 1]);
    return undefined;
  };
  ${customerSide}
  // Pretend receipt printer (server/printer.js): always connected, finishes each job after a moment, and shows a
  // little note in the corner so you can see when the cash drawer would pop
  const prJobs = []; let prId = 0;
  const prNote = (msg) => {
    let el = document.getElementById('pretendPrinter');
    if (!el) { el = document.createElement('div'); el.id = 'pretendPrinter'; el.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:9999;background:#1f9d55;color:#fff;padding:12px 16px;border-radius:12px;font:600 16px system-ui;box-shadow:0 6px 20px rgba(0,0,0,.35);transition:opacity .3s;opacity:0;pointer-events:none'; document.body.append(el); }
    el.textContent = msg; el.style.opacity = 1; clearTimeout(el._t); el._t = setTimeout(() => { el.style.opacity = 0; }, 3000);
  };
  // What the pretend printer printed: the till's receipt picture on a strip of paper, tap to close
  const prPaper = (png) => {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.6);display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:24px;cursor:pointer';
    el.innerHTML = '<div style="text-align:center"><div style="color:#fff;font:600 16px system-ui;margin-bottom:10px">Pretend printer: this is what comes out (80 mm paper). Tap to close.</div><img style="width:320px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.5);image-rendering:pixelated" src="data:image/png;base64,' + png + '"></div>';
    el.onclick = () => el.remove(); document.body.append(el);
  };
  const prQueue = (kind, reason, extra = {}) => {
    if (kind === 'drawer' && reason !== 'no_sale' && !settings.drawer_on_cash) return null;
    const j = { id: ++prId, kind, reason, order_id: extra.order_id || null, by: extra.by || null, drawer: kind === 'drawer', status: 'queued', created_at: new Date().toISOString(), done_at: null, result: null };
    prJobs.unshift(j); setTimeout(() => emit('printer.job', j));
    setTimeout(() => { j.status = 'done'; j.done_at = new Date().toISOString(); j.result = 'OK';
      prNote(kind === 'drawer' ? '💷 Cash drawer opened (pretend printer)' : kind === 'test' ? '🧾 Test page printed (pretend printer)' : '🧾 Receipt printed (pretend printer)'); emit('printer.job', j); }, 1200);
    return { job: j, online: true, ever_seen: true };
  };
  const printerRoute = (url, method, body) => {
    let m;
    if (url === '/api/printer') return { receipt_footer: settings.receipt_footer, online: true, ever_seen: true, last_seen: new Date().toISOString(), mac: '00:11:62:00:00:00', status_code: '200 OK', problem: null, waiting: prJobs.filter(j => j.status === 'queued').length, drawer_on_cash: settings.drawer_on_cash, recent: prJobs.slice(0, 30) };
    if (url === '/api/printer/drawer') return prQueue('drawer', body.reason || 'no_sale', { by: body.by });
    if (url === '/api/printer/test') { if (body.png) setTimeout(() => prPaper(body.png), 1200); return prQueue('test', 'test', { by: body.by }); }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/print$/))) { if (body.png) setTimeout(() => prPaper(body.png), 1200); return prQueue('receipt', 'receipt', { order_id: Number(m[1]), by: body.by }); }
    return undefined;
  };
  // Cash in or out of the drawer pops it, as on the real server
  const cashDrawerAfter = async (url, opts, res) => {
    if (!res.ok || (opts.method || 'GET') === 'GET') return;
    url = String(url).replace(/^https?:\\/\\/[^/]+/, '').replace(/^\\.?\\/?/, '/');
    const body = opts.body ? JSON.parse(opts.body) : {};
    let m;
    if (url === '/api/orders') { const o = await res.clone().json(); if (o.status !== 'pending_payment' && o.payments.some(p => p.method === 'cash')) prQueue('drawer', 'cash_sale', { by: o.taken_by, order_id: o.id }); }
    else if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/payments$/)) && body.method === 'cash') prQueue('drawer', 'cash_sale', { by: body.taken_by, order_id: Number(m[1]) });
    else if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/cash$/))) prQueue('drawer', 'cash_sale', { order_id: Number(m[1]) });
    else if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/refunds$/))) { const o = await res.clone().json(); const last = o.refunds[o.refunds.length - 1]; if (last && last.method === 'cash') prQueue('drawer', 'cash_refund', { by: body.by, order_id: o.id }); }
    else if (url === '/api/cash/movements') prQueue('drawer', body.kind === 'paid_in' ? 'paid_in' : 'paid_out', { by: body.by });
  };
  window.fetch = async (url, opts = {}) => {
    let res;
    try { res = route(url, opts); } catch (e) { return json({ error: e.message }, 400); }
    try { await cashDrawerAfter(url, opts, res); } catch { /* the pretend drawer never stops a sale */ }
    return res;
  };
  const route = (url, opts) => {
    url = String(url).replace(/^https?:\\/\\/[^/]+/, '').replace(/^\\.?\\/?/, '/');
    const body = opts.body ? JSON.parse(opts.body) : null;
    const method = opts.method || 'GET';
    const cs = customerRoute(url, method, body); if (cs) return cs;
    let m;
    if (url.startsWith('/api/printer') || /^\\/api\\/orders\\/\\d+\\/print$/.test(url)) { const out = printerRoute(url, method, body); if (out !== undefined) return json(out); }
    if (url.startsWith('/api/cash')) { const out = cashRoute(url, method, body); if (out !== undefined) { if (method !== 'GET') setTimeout(() => emit('cash.updated', {})); return json(out); } }
    if (url === '/api/config') return json({ card_mode: 'simulate', loyalty: LOYALTY, ...settings });
    if (url.startsWith('/api/customers?')) {
      const q = decodeURIComponent(url.split('q=')[1] || '').trim(); const d = q.replace(/\\D/g, '');
      const hit = d.length >= 3 && d.length >= q.replace(/\\s/g, '').length - 1
        ? customers.filter(c => c.phone.includes(phoneOf(d).replace(/^0/, '') || d))
        : q.length >= 2 ? customers.filter(c => (c.name + ' ' + (c.email || '')).toLowerCase().includes(q.toLowerCase())) : [];
      return json(hit.slice(0, 8).map(c => member(c.id)));
    }
    if (url === '/api/customers' && method === 'POST') {
      const name = String(body.name || '').trim(), phone = phoneOf(body.phone), email = String(body.email || '').trim().toLowerCase() || null;
      if (!name) throw new Error('Loyalty members need a name');
      if (!/^0\\d{9,10}$/.test(phone)) throw new Error('Enter a UK phone number, e.g. 07700 900123');
      if (email && !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) throw new Error('That email address does not look right');
      const dup = customers.find(c => c.phone === phone); if (dup) throw new Error('That phone number already belongs to ' + dup.name);
      customers.push({ id: customers.length + 1, name, phone, email, marketing_ok: !!body.marketing_ok });
      return json(member(customers.length), 201);
    }
    if (url === '/api/settings' && method === 'PATCH') {
      for (const [k, v] of Object.entries(body)) settings[k] = ['ai_capabilities', 'cafe_info', 'slam_info'].includes(k) ? { ...settings[k], ...v } : v;
      setTimeout(() => emit('settings.updated', settings)); return json(settings);
    }
    if (url === '/api/settings') return json(settings);
    if (url.startsWith('/api/phone-admin')) { const out = phoneAdmin(url, method, body); if (out !== undefined) return json(out); }
    if (url === '/api/menu') return json(MENU);
    if (url === '/api/items' && method === 'POST') {
      const cat = MENU.categories.find(c => c.id === body.category_id); const name = String(body.name || '').trim();
      if (!cat) throw new Error('Choose a category for the item');
      const dup = cat.items.find(i => i.name.toLowerCase() === name.toLowerCase());
      if (dup) throw new Error(dup.name + ' is already in ' + cat.name + ' at £' + (dup.price_pence / 100).toFixed(2));
      const item = { id: Math.max(0, ...MENU.categories.flatMap(c => c.items).map(i => i.id)) + 1, name, price_pence: body.price_pence, subgroup: String(body.subgroup || '').trim() || null, station: (cat.items[0] || {}).station || null, sold_out: false, vat_rate_bp: 2000, takeaway_vat_rate_bp: 2000, modifier_groups: [] };
      cat.items.push(item); items.set(item.id, item); setTimeout(() => emit('menu.updated', MENU)); return json({ item, menu: MENU }, 201);
    }
    if (url === '/api/menu/unlock') { if (String(body.passcode).trim() !== PREVIEW_PASS) return json({ error: 'That passcode is wrong' }, 403); return json({ ok: true }); }
    if ((m = url.match(/^\\/api\\/items\\/(\\d+)\\/choices$/)) && method === 'PUT') {
      if ((opts.headers || {})['X-Menu-Passcode'] !== PREVIEW_PASS) return json({ error: 'That passcode is wrong' }, 403);
      const it = items.get(Number(m[1])); let next = 1000 + Math.floor(Math.random() * 1e6);
      const all = new Map(MENU.categories.flatMap(c => c.items).flatMap(i => i.modifier_groups).map(g => [g.id, g]));
      it.modifier_groups = body.groups.map(g => {
        if (!String(g.name).trim()) throw new Error('A question needs some words, e.g. "Chocolate powder?"');
        if (!g.options.length) throw new Error('"' + g.name + '" needs at least one choice');
        const grp = (g.id && all.get(g.id)) || { id: next++ };
        Object.assign(grp, { name: g.name.trim(), min_select: g.min_select, max_select: Math.min(g.max_select, g.options.length) });
        grp.modifiers = g.options.map(o => ({ id: o.id || next++, name: o.name.trim(), price_pence: o.price_pence, is_default: !!o.is_default }));
        return grp;
      });
      setTimeout(() => emit('menu.updated', MENU)); return json(MENU);
    }
    if ((m = url.match(/^\\/api\\/items\\/(\\d+)$/)) && (method === 'PUT' || method === 'DELETE')) {
      if ((opts.headers || {})['X-Menu-Passcode'] !== PREVIEW_PASS) return json({ error: 'That passcode is wrong' }, 403);
      const id = Number(m[1]); const from = MENU.categories.find(c => c.items.some(i => i.id === id)); const it = from.items.find(i => i.id === id);
      if (method === 'DELETE') { from.items = from.items.filter(i => i !== it); items.delete(id); setTimeout(() => emit('menu.updated', MENU)); return json(MENU); }
      const name = String(body.name || '').trim(); const to = MENU.categories.find(c => c.id === body.category_id) || from;
      if (!name) throw new Error('Give the item a name');
      const dup = to.items.find(i => i !== it && i.name.toLowerCase() === name.toLowerCase()); if (dup) throw new Error(dup.name + ' is already in ' + to.name);
      it.name = name; it.price_pence = body.price_pence;
      it.subgroup = body.subgroup !== undefined ? (String(body.subgroup || '').trim() || null) : to !== from ? null : it.subgroup;
      if (to !== from) { from.items = from.items.filter(i => i !== it); to.items.push(it); }
      setTimeout(() => emit('menu.updated', MENU)); return json(MENU);
    }
    if ((m = url.match(/^\\/api\\/categories\\/(\\d+)\\/items\\/order$/)) && method === 'PUT') {
      const cat = MENU.categories.find(c => c.id === Number(m[1])); const by = new Map(cat.items.map(i => [i.id, i]));
      if (body.ids.length !== cat.items.length || !body.ids.every(id => by.has(id))) throw new Error('The items have changed. Reload the till and try again.');
      cat.items = body.ids.map(id => by.get(id));
      for (const [id, g] of Object.entries(body.subgroups || {})) by.get(Number(id)).subgroup = String(g || '').trim() || null;
      setTimeout(() => emit('menu.updated', MENU)); return json(MENU);
    }
    if (url === '/api/categories/order' && method === 'PUT') { const by = new Map(MENU.categories.map(c => [c.id, c])); MENU.categories = body.ids.map(id => by.get(id)); setTimeout(() => emit('menu.updated', MENU)); return json(MENU); }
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
    if ((m = url.match(/^\\/api\\/items\\/(\\d+)$/)) && method === 'PATCH') {
      const it = items.get(Number(m[1]));
      if (body.stock) {
        if (body.stock.mode === 'count') { if (!(Number.isInteger(body.stock.count) && body.stock.count >= 0)) throw new Error('Enter how many there are, e.g. 9'); it.stock_count = body.stock.count; it.sold_out = body.stock.count === 0; }
        else { it.stock_count = null; it.sold_out = body.stock.mode === 'out'; }
      } else { it.sold_out = !!body.sold_out; it.stock_count = null; }
      setTimeout(() => emit('menu.updated', MENU)); return json(MENU);
    }
    if (url.startsWith('/api/reports/day')) return json(dayReport());
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/amend$/))) return json(amend(orders.find(x => x.id === Number(m[1])), body));
    if (url.startsWith('/api/transactions')) {
      const rows = [];
      for (const o of orders) {
        for (const p of o.payments) rows.push({ type: 'payment', id: 'p' + p.id, order_id: o.id, order_number: o.number, order_day: today(), customer_name: o.customer_name, order_status: o.status,
          method: p.method, amount_pence: p.amount_pence, card_brand: p.card_brand, card_last4: p.card_last4, by: p.taken_by, at: p.at });
        for (const r of o.refunds) { const p = o.payments.find(x => x.id === r.payment_id);
          rows.push({ type: 'refund', id: 'r' + r.id, order_id: o.id, order_number: o.number, order_day: today(), customer_name: o.customer_name, order_status: o.status,
            method: r.method, amount_pence: -r.amount_pence, card_brand: p?.card_brand, card_last4: p?.card_last4, by: r.refunded_by, at: r.at, reason: r.reason, how: r.how }); }
      }
      return json(url.includes('day=') && !url.includes('day=' + today()) ? [] : rows.sort((a, b) => b.at.localeCompare(a.at)));
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/refunds$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (!String(body.reason || '').trim()) throw new Error('Say why the money is refunded');
      if (o.refundable_pence <= 0) throw new Error('Nothing left to refund on this order');
      const amount = body.amount_pence == null ? o.refundable_pence : Number(body.amount_pence);
      const pool = body.payment_id != null ? o.payments.filter(p => p.id === body.payment_id) : [...o.payments].reverse();
      const max = pool.reduce((t, p) => t + p.refundable_pence, 0);
      if (!(amount > 0)) throw new Error('Enter an amount to refund');
      if (amount > max) throw new Error('Only ' + (max / 100).toFixed(2) + ' can be refunded');
      let left = amount; const at = new Date().toISOString();
      for (const p of pool) { const take = Math.min(left, p.refundable_pence); if (take <= 0) continue; left -= take;
        o.refunds.push({ id: ++rid, order_id: o.id, payment_id: p.id, method: p.method, amount_pence: take, reason: body.reason, refunded_by: body.by || null,
          how: p.method === 'cash' ? 'cash' : 'square', square_refund_id: p.method === 'card' ? 'demo' : null, square_status: p.method === 'card' ? 'completed' : null, line_ids: body.line_ids || null, at }); }
      refresh(o); setTimeout(() => emit('order.updated', o)); return json(o);
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/customer$/))) return json(insight(orders.find(x => x.id === Number(m[1]))));
    if (url === '/api/popular/reset') { if ((opts.headers || {})['X-Menu-Passcode'] !== PREVIEW_PASS) return json({ error: 'That passcode is wrong' }, 403); popFrom = new Set(orders); setTimeout(() => emit('popular.reset', {})); return json({ at: new Date().toISOString() }); }
    if (url.startsWith('/api/popular')) {
      const counts = new Map();
      for (const o of orders) if (!popFrom.has(o)) if (o.status !== 'cancelled' && o.status !== 'pending_payment') for (const l of o.lines) if (l.item_id) counts.set(l.item_id, (counts.get(l.item_id) || 0) + l.quantity);
      return json([...counts].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([item_id, count]) => ({ item_id, count })));
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/(payments|comp|void)$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (m[2] === 'payments') { pay(o, body.method, body.amount_pence, { cash: body.cash_tendered_pence, by: body.taken_by }); return json(o); }
      if (!String(body.reason || '').trim()) throw new Error(m[2] === 'comp' ? 'Say why the bill is comped' : 'Say why the bill is voided');
      if (m[2] === 'comp') {
        if (o.status !== 'pending_payment' || o.paid_pence > 0) throw new Error('Only unpaid bills can be comped. Void a paid bill instead.');
        Object.assign(o, { loyalty_reward_pence: 0, loyalty_sausages_used: 0, discount_kind: 'comp', discount_value: 100, discount_pence: o.subtotal_pence, discount_reason: body.reason, total_pence: 0, payment_method: 'comp', status: held(o) ? 'scheduled' : 'new' });
        refresh(o); setTimeout(() => emit('order.created', o)); return json(o);
      }
      if (o.status === 'cancelled') throw new Error('Order is already void');
      Object.assign(o, { status: 'cancelled', void_reason: body.reason, voided_by: body.by || null, voided_at: new Date().toISOString() }); refresh(o);
      setTimeout(() => emit('order.updated', o));
      return json({ ...o, refund_due_pence: o.refundable_pence, refund_by_method: o.payments.reduce((r, p) => ({ ...r, [p.method]: (r[p.method] || 0) + p.amount_pence }), {}) });
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/(card|card\\/cancel|cash)$/))) {
      const o = orders.find(x => x.id === Number(m[1]));
      if (m[2] === 'card' && method === 'POST') { const id = 'sim' + Math.random(); checkouts.set(id, { id, at: Date.now(), amount: body?.amount_pence ?? o.remaining_pence, card: DEMO_CARDS[Math.floor(Math.random() * DEMO_CARDS.length)] }); o.card_checkout_id = id; return json({ checkout: cardState(o), order: o }); }
      if (m[2] === 'card') return json({ checkout: cardState(o), order: o });
      if (m[2] === 'card/cancel') { const c = checkouts.get(o.card_checkout_id); if (Date.now() - c.at < 4000) c.cancelled = true; return json({ checkout: cardState(o), order: o }); }
      if (m[2] === 'cash') { pay(o, 'cash', null, { cash: body.cash_tendered_pence }); return json(o); }
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)\\/(release|schedule)$/))) {
      const o = orders.find(x => x.id === Number(m[1])); const at = new Date().toISOString();
      if (m[2] === 'release') {
        if (o.status !== 'scheduled') throw new Error('That order is not waiting for its time');
        Object.assign(o, { status: 'new', released_at: at, updated_at: at });
      } else {
        if (!['scheduled', 'pending_payment', 'new'].includes(o.status)) throw new Error('The kitchen has started this order, so its time can’t be changed');
        o.scheduled_for = checkWhen(body.scheduled_for);
        if (!o.scheduled_for) throw new Error('Pick a time for the scheduled order');
        if (o.status !== 'pending_payment') { o.status = held(o) ? 'scheduled' : 'new'; o.released_at = o.status === 'new' ? (o.released_at || at) : null; }
        o.updated_at = at;
      }
      refresh(o); setTimeout(() => emit('order.updated', o)); return json(o);
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)$/)) && method === 'PATCH') {
      const o = orders.find(x => x.id === Number(m[1])); o.status = body.status; refresh(o); setTimeout(() => emit('order.updated', o)); return json(o);
    }
    if ((m = url.match(/^\\/api\\/orders\\/(\\d+)$/)) && method === 'GET') {
      const o = orders.find(x => x.id === Number(m[1]));
      // Everything is 20% in the preview: enough for the receipt's VAT line
      const net = Math.round(o.total_pence / 1.2);
      return json(Object.assign({}, o, { vat: o.vat || { rates: [{ rate_bp: 2000, net_pence: net, vat_pence: o.total_pence - net, gross_pence: o.total_pence }], net_pence: net, vat_pence: o.total_pence - net } }));
    }
    if (url.startsWith('/api/orders') && method === 'GET') return json(url.includes('day=') && !url.includes('day=' + today()) ? [] : orders);
    if (url === '/api/orders' && method === 'POST') {
      if (!(body.customer_name || '').trim()) return json({ error: 'Every order needs a customer name' }, 400);
      if (body.order_type === 'delivery' && !settings.deliveries_enabled) return json({ error: 'Deliveries are switched off' }, 400);
      const lines = body.lines.map((l) => priceLine(l));
      const need = new Map(); for (const l of body.lines) if (l.item_id != null) need.set(l.item_id, (need.get(l.item_id) || 0) + (l.quantity || 1));
      for (const [id, n] of need) { const it = items.get(id); if (it && it.stock_count != null && n > it.stock_count) return json({ error: it.stock_count ? 'Only ' + it.stock_count + ' ' + it.name + ' left' : it.name + ' is sold out' }, 400); }
      for (const [id, n] of need) { const it = items.get(id); if (it && it.stock_count != null) { it.stock_count -= n; it.sold_out = it.stock_count <= 0; setTimeout(() => emit('menu.updated', MENU)); } }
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
      const m0 = body.customer_id != null ? member(body.customer_id) : null;
      if (body.use_loyalty_reward && !(m0 && m0.reward_ready)) throw new Error('Not enough sausages for the reward yet');
      const reward = body.use_loyalty_reward && body.payment_method !== 'comp' ? Math.min(500, subtotal - disc.pence) : 0;
      const total = subtotal - disc.pence - reward;
      const now = new Date().toISOString();
      const card = body.payment_method === 'card' || body.payment_method === 'split';
      const scheduledFor = checkWhen(body.scheduled_for);
      const o = { id: orders.length + 1, number: orders.length + 1, order_type: body.order_type, taken_by: body.taken_by || null, table_ref: body.table_ref || null, group_id: null, customer_name: body.customer_name || null, customer_phone: body.customer_phone || null, delivery_address: body.delivery_address || null,
        scheduled_for: scheduledFor, released_at: null,
        status: card ? 'pending_payment' : 'new', payment_method: body.payment_method, subtotal_pence: subtotal, total_pence: total,
        discount_kind: disc.kind, discount_value: disc.value, discount_pence: disc.pence, discount_reason: disc.reason, payments: [],
        customer_id: m0 ? m0.id : null, loyalty_reward_pence: reward, loyalty_sausages_used: reward ? 5 : 0,
        cash_tendered_pence: body.payment_method === 'cash' ? body.cash_tendered_pence : null, created_at: now, updated_at: now, lines };
      if (body.payment_method === 'cash' && total > 0) o.payments.push({ id: ++pid, method: 'cash', amount_pence: total, cash_tendered_pence: body.cash_tendered_pence ?? null, at: now });
      if (!card && held(o)) o.status = 'scheduled'; else if (!card && scheduledFor) o.released_at = now;
      refresh(o);
      orders.unshift(o); refresh(o);
      if (body.link_to_order_id) group(o, orders.find(x => x.id === body.link_to_order_id));
      setTimeout(() => emit(o.status === 'pending_payment' ? 'order.updated' : 'order.created', o)); return json(o, 201);
    }
    return json({ error: 'Not found' }, 404);
  };
  window.WebSocket = class { constructor() { listeners.add(this); setTimeout(() => this.onopen?.()); } close() {} };
})();`;

const html = readFileSync('public/index.html', 'utf8')
  .replace('<link rel="stylesheet" href="till.css">', () => `<style>${readFileSync('public/till.css', 'utf8')}</style>`)
  .replace('<script type="module" src="till.js"></script>', () => `<script>${shim}</script>\n<script>(() => {${readFileSync('public/till.js', 'utf8')}})();</script>\n<script>${customerPanel}</script>`)
  .replace('<title>Scran Till</title>', '<title>Scran Till (preview)</title>\n<meta name="claude:search" content="A touchscreen cafe till running on pretend data: ring up orders, take payment and manage the menu. A Customer side drawer shows the customer display with a QR code, a phone order tracker with loyalty sign-up, and the cafe order board.">')
  .replace(/(src|href)="brand\/([\w-]+\.png)"/g, (_, attr, f) => `${attr}="data:image/png;base64,${readFileSync('public/brand/' + f).toString('base64')}"`);
mkdirSync(out.replace(/\/[^/]+$/, ''), { recursive: true });
writeFileSync(out, html);
console.log('Wrote', out);
