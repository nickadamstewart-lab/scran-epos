// Preview only (pasted inside the fake API in build-preview.js): the customer side of the till.
// Customer display with the QR code, the customer's phone tracker, the cafe order board, and a pretend
// kitchen that picks up each paid order, ticks its items off and marks it ready, like the KDS would.
Object.assign(settings, { chef_names_on_tracker: true, chef_names_on_board: false, ready_texts: false });
const STAFF = [{ id: 'brendan', name: 'Brendan' }, { id: 'eden', name: 'Eden' }, { id: 'casey', name: 'Casey' }];
const displays = new Map();
const trackPrefs = new Map(); // order id → { no_text }
const textsSent = new Map(); // order id → text
const tokenOf = (o) => `${o.id}-previewtrack`;
const orderOfToken = (t) => { const m = /^(\d+)-previewtrack$/.exec(String(t)); return m ? orders.find((o) => o.id === Number(m[1])) : null; };
const first = (n) => (String(n || '').trim().split(/\s+/)[0] || '').slice(0, 16) || null;
const liveLines = (o) => o.lines.filter((l) => !l.removed_at);
const chefsOf = (o) => [...new Set(Object.values(o.claims || {}).map((id) => STAFF.find((s) => s.id === id)?.name).filter(Boolean))];
const stageOf = (o) => {
  if (o.status === 'pending_payment') return 'paying';
  if (o.status === 'scheduled') return 'scheduled';
  if (['ready', 'collected', 'cancelled'].includes(o.status)) return o.status;
  if (liveLines(o).some((l) => l.done)) return 'cooking';
  return o.status === 'preparing' || Object.keys(o.claims || {}).length ? 'started' : 'placed';
};
const textable = (o) => o.customer_id != null && ['takeaway', 'collection'].includes(o.order_type);
const trackView = (o) => {
  const m = o.customer_id != null ? member(o.customer_id) : null;
  const ready = (o.events || []).filter((e) => e.status === 'ready').pop();
  return {
    number: o.number, name: first(o.customer_name), order_type: o.order_type, table: o.table_ref || null, stage: stageOf(o),
    chefs: settings.chef_names_on_tracker ? chefsOf(o) : [],
    items_done: liveLines(o).filter((l) => l.done).length, items_total: liveLines(o).length,
    lines: liveLines(o).map((l) => ({ qty: l.quantity, name: l.name, done: !!l.done })),
    placed_at: o.created_at, scheduled_for: o.scheduled_for || null, ready_at: ready?.at || null, today: true,
    member: m ? { first_name: first(o.customer_name), sausages: m.sausages, earned: Math.floor((o.total_pence - (o.refunded_pence || 0)) / 1000), reward_ready: m.reward_ready } : null,
    would_earn: Math.floor((o.total_pence - (o.refunded_pence || 0)) / 1000),
    loyalty: { per_sausage_pence: 1000, sausages_for_reward: 5, reward_pence: 500 },
    can_join: !m && !['cancelled', 'pending_payment'].includes(o.status),
    texts_offered: settings.ready_texts && ['takeaway', 'collection'].includes(o.order_type),
    texts: { possible: textable(o) && settings.ready_texts, on: textable(o) && settings.ready_texts && !trackPrefs.get(o.id)?.no_text, sent: textsSent.has(o.id) },
  };
};
const boardView = () => orders.filter((o) => ['new', 'preparing', 'ready'].includes(o.status) && o.order_type !== 'delivery').map((o) => ({
  id: o.id, number: o.number, name: first(o.customer_name), order_type: o.order_type,
  state: o.status === 'ready' ? 'ready' : o.status === 'preparing' || Object.keys(o.claims || {}).length ? 'preparing' : 'received',
  since: o.updated_at || o.created_at, ...(settings.chef_names_on_board ? { chefs: chefsOf(o) } : {}),
}));
const QR_SVG = __QR_SVG__;

// The pretend kitchen: picks up each paid order after a few seconds, ticks an item every few seconds, then it's ready
const kitchen = new Map(); // order id → next step time
let chefTurn = 0;
const setStatus = (o, status) => { o.status = status; o.updated_at = new Date().toISOString(); (o.events ||= []).push({ status, at: o.updated_at }); refresh(o); };
setInterval(() => {
  if (window.__kitchenPaused) return;
  const now = Date.now();
  // Scheduled orders reach the kitchen 30 minutes before they're due
  for (const o of orders) if (o.status === 'scheduled' && Date.parse(o.scheduled_for) - LEAD_MS <= now) { o.released_at = new Date().toISOString(); setStatus(o, 'new'); emit('order.updated', o); }
  for (const o of orders) {
    if (!['new', 'preparing'].includes(o.status)) { kitchen.delete(o.id); continue; }
    if (!kitchen.has(o.id)) { kitchen.set(o.id, now + 6000); continue; }
    if (kitchen.get(o.id) > now) continue;
    kitchen.set(o.id, now + 5000);
    if (!Object.keys(o.claims || {}).length) { o.claims = { kitchen: STAFF[chefTurn++ % STAFF.length].id }; setStatus(o, 'preparing'); }
    else {
      const next = liveLines(o).find((l) => !l.done);
      if (next) next.done = true;
      if (liveLines(o).every((l) => l.done)) { setStatus(o, 'ready'); readyText(o); }
    }
    emit('order.updated', o); emit('kds.lines', o);
  }
}, 1000);
function readyText(o) {
  if (!settings.ready_texts || !textable(o) || trackPrefs.get(o.id)?.no_text || textsSent.has(o.id)) return;
  const m = customers.find((c) => c.id === o.customer_id);
  const name = first(o.customer_name) || first(m.name);
  const body = `Scran: ${name ? `${name}, your` : 'Your'} order ${o.number} is ready to collect. Enjoy!`;
  textsSent.set(o.id, body);
  window.__scranTexted?.(m.phone, body);
}

const customerRoute = (url, method, body) => {
  let m;
  if (url === '/api/config') return json({ card_mode: 'simulate', loyalty: LOYALTY, ...settings, public_url: 'https://scran.cafe/till/', sms_provider: 'none' });
  if (url.startsWith('/api/display')) {
    const till = 'main';
    if (method === 'GET') return json(displays.get(till) || { till, view: 'idle' });
    const d = { ...body, till, track_token: null };
    if (d.view === 'paid' && d.order_id) { const o = orders.find((x) => x.id === d.order_id); if (o && o.number === d.order_number) d.track_token = tokenOf(o); }
    displays.set(till, d); setTimeout(() => emit('display.updated', d)); return json(d);
  }
  if (url.startsWith('/api/qr.svg')) return new Response(QR_SVG, { headers: { 'Content-Type': 'image/svg+xml' } });
  if (url === '/api/board') return json(boardView());
  if ((m = url.match(/^\/api\/track\/([^/?]+)(\/join)?$/))) {
    const o = orderOfToken(decodeURIComponent(m[1]));
    if (!o) return json({ error: 'We can’t find that order' }, 404);
    if (m[2]) {
      if (o.customer_id != null) throw new Error('This order is already on a loyalty account');
      const phone = phoneOf(body.phone);
      if (!String(body.name || '').trim()) throw new Error('Loyalty members need a name');
      if (!/^0\d{9,10}$/.test(phone)) throw new Error('Enter a UK phone number, e.g. 07700 900123');
      let c = customers.find((x) => x.phone === phone);
      const existing = !!c;
      if (!c) { c = { id: customers.length + 1, name: String(body.name).trim(), phone, email: body.email || null, marketing_ok: !!body.marketing_ok }; customers.push(c); }
      o.customer_id = c.id; refresh(o); setTimeout(() => emit('order.updated', o));
      return json({ ...trackView(o), joined: existing ? 'existing' : 'new' });
    }
    if (method === 'PATCH') trackPrefs.set(o.id, { no_text: body.text_when_ready === false });
    return json(trackView(o));
  }
  if (url === '/api/settings' && method === 'GET') return json(settings);
  if (url === '/api/settings' && method === 'PATCH') { Object.assign(settings, body); setTimeout(() => emit('settings.updated', settings)); return json(settings); }
  return undefined;
};
window.__scranFetch = (u, o) => window.fetch(u, o);
window.__scranOpenPhone = () => window.__customerSide?.openPhone(displays.get('main')?.track_token);
