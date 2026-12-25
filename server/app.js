import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getMenu, importMenu, setCategoryOrder, setItemOrder, addMenuItem, amendOrder, popularItems, customerInsight, planRefund, recordRefunds, listTransactions, LOYALTY, getCustomer, searchCustomers, createCustomer, updateCustomer, setItemSoldOut, setItemStock, stockSignature, createOrder, getOrder, listOrders, setOrderStatus, londonDay,
  setCardCheckout, markCardPaid, payPendingWithCash, getSettings, updateSettings, getTables, setTables, linkOrders, unlinkOrder,
  recordPayment, compOrder, voidOrder, dayReport, releaseOrder, releaseDueOrders, rescheduleOrder, OrderError } from './db.js';

import { mountKds, getStaff } from './kds.js';
import { mountManagement } from './management.js';
import { mountCash } from './cashup.js';
import { mountMenuEdit } from './menu-edit.js';
import { mountPhone } from './phone.js';
import { mountPhoneBridge } from './phone-bridge.js';
import { receiptHtml } from './receipt.js';
import { mountTracker, trackToken } from './tracker.js';
import { createSms } from './sms.js';
import { mountPrinter } from './printer.js';
import { mountOnline } from './online.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// broadcast(type, payload) pushes events to every connected screen (till now, kitchen display later)
export function createApp(db, broadcast = () => {}, reader = { mode: 'manual' }, options = {}) {
  const app = express();
  // An order going ready may text its loyalty member (server/tracker.js), whichever screen marked it ready
  const sms = options.sms || createSms();
  let tracker = null;
  const send = broadcast;
  broadcast = (type, data) => {
    send(type, data);
    if ((type === 'order.updated' || type === 'order.created') && data?.status === 'ready') {
      tracker?.notifyReady(data).catch((e) => console.error('Order-ready text', e));
    }
  };
  // The paired SumUp Solo is remembered in the database (set from the management site)
  const savedReader = () => { try { return JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'sumup_reader_id'").get()?.value ?? 'null'); } catch { return null; } };
  if (reader.mode === 'sumup' && !reader.readerId) reader.readerId = savedReader();
  // The phone line's webhook is signed over its exact bytes, so keep them (server/phone-bridge.js)
  app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { if (req.url.startsWith('/api/phone/openai/')) req.rawBody = Buffer.from(buf); } }));
  // Taking, amending or voiding an order can change stock counts (9 cheesecakes → 8): tell every till when it does
  app.use('/api/orders', (req, res, next) => {
    if (req.method === 'GET') return next();
    const before = stockSignature(db);
    res.on('finish', () => { if (stockSignature(db) !== before) broadcast('menu.updated', getMenu(db)); });
    next();
  });
  app.use(express.static(join(root, 'public')));
  // The management site's logo, kept under /management so it never depends on other routes on scran.cafe
  app.use('/management/brand', express.static(join(root, 'public', 'brand')));

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // Tells the till how card payments work on this install: terminal | simulate | manual
  app.get('/api/config', (_req, res) => res.json({
    card_mode: reader.mode,
    card_provider: reader.provider || (reader.mode === 'manual' ? null : 'Square'),
    test_mode: process.env.TEST_MODE === '1',
    loyalty: LOYALTY,
    // Where customers' phones reach the tracker (the QR code); else the customer display's own address
    public_url: process.env.PUBLIC_URL || null,
    sms_provider: sms.provider,
    ...(reader.mode === 'square_app' ? { square_application_id: reader.applicationId } : {}),
    ...getSettings(db),
  }));

  // Shop settings, e.g. { deliveries_enabled: false } when there's no driver
  app.get('/api/settings', (_req, res) => res.json(getSettings(db)));
  app.patch('/api/settings', (req, res) => {
    const settings = updateSettings(db, req.body || {});
    broadcast('settings.updated', settings);
    res.json(settings);
  });

  app.get('/api/menu', (_req, res) => res.json(getMenu(db)));

  // Receipt printer and cash drawer over Star CloudPRNT (server/printer.js). The drawer pops whenever cash goes in
  // or out: cash sales, cash refunds, paid in / out. A drawer that doesn't open never stops the sale.
  const printer = mountPrinter(app, db, { broadcast });
  const drawer = (reason, opts) => { try { printer.openDrawer(reason, opts); } catch (e) { console.error('Cash drawer', e); } };
  app.post('/api/cash/movements', (req, res, next) => {
    res.on('finish', () => { if (res.statusCode < 300) drawer(req.body?.kind === 'paid_in' ? 'paid_in' : 'paid_out', { by: req.body?.by }); });
    next();
  });

  // ----- Customer display -----
  // The till says what the customer should see (their basket, the amount to pay, their order number);
  // a tablet facing the customer shows it live (public/display.html?till=<id>). Kept in memory only.
  const displays = new Map();
  const text = (v, n = 80) => String(v ?? '').slice(0, n);
  const pence = (v) => (Number.isInteger(v) ? v : null);
  const VIEWS = ['idle', 'basket', 'pay', 'failed', 'paid'];
  app.get('/api/display', (req, res) => res.json(displays.get(text(req.query.till || 'main', 40)) || { till: text(req.query.till || 'main', 40), view: 'idle' }));
  app.post('/api/display', (req, res) => {
    const b = req.body || {};
    if (!VIEWS.includes(b.view)) throw new OrderError('Unknown display view');
    const d = {
      till: text(b.till || 'main', 40),
      view: b.view,
      lines: (Array.isArray(b.lines) ? b.lines : []).slice(0, 100).map((l) => ({
        name: text(l.name), qty: Number.isInteger(l.qty) ? l.qty : 1, total_pence: pence(l.total_pence),
        mods: (Array.isArray(l.mods) ? l.mods : []).slice(0, 20).map((m) => text(m, 40)), notes: text(l.notes, 120),
      })),
      subtotal_pence: pence(b.subtotal_pence), discount_pence: pence(b.discount_pence), reward_pence: pence(b.reward_pence),
      total_pence: pence(b.total_pence), amount_pence: pence(b.amount_pence),
      order_number: Number.isInteger(b.order_number) ? b.order_number : null,
      customer_name: text(b.customer_name, 40), message: text(b.message, 120),
      // After payment the display shows a QR code for the customer's phone to follow the order
      track_token: null,
      at: new Date().toISOString(),
    };
    if (d.view === 'paid' && Number.isInteger(b.order_id)) {
      const o = getOrder(db, b.order_id);
      if (o && o.status !== 'cancelled' && o.number === d.order_number) d.track_token = trackToken(db, o.id);
    }
    displays.set(d.till, d);
    broadcast('display.updated', d);
    res.json(d);
  });

  // Replace the menu from JSON (same shape as data/menu.seed.json)
  app.put('/api/menu', (req, res) => {
    importMenu(db, req.body);
    const menu = getMenu(db);
    broadcast('menu.updated', menu);
    res.json(menu);
  });

  // Mark an item sold out (or back in stock) from the till
  // Custom item saved to the menu from the till: { category_id, name, price_pence }
  app.post('/api/items', (req, res) => {
    const { menu, item } = addMenuItem(db, req.body || {});
    broadcast('menu.updated', menu);
    res.status(201).json({ item, menu });
  });

  // Drag to reorder on the till: { ids: [category ids, top first] }
  app.put('/api/categories/:id/items/order', (req, res) => {
    const menu = setItemOrder(db, req.params.id, req.body?.ids, req.body?.subgroups);
    broadcast('menu.updated', menu);
    res.json(menu);
  });
  app.put('/api/categories/order', (req, res) => {
    const menu = setCategoryOrder(db, req.body?.ids);
    broadcast('menu.updated', menu);
    res.json(menu);
  });

  app.patch('/api/items/:id', (req, res) => {
    let menu;
    if (req.body?.stock) menu = setItemStock(db, req.params.id, req.body.stock); // { mode: 'in' | 'out' | 'count', count }
    else {
      if (!setItemSoldOut(db, Number(req.params.id), !!req.body.sold_out)) return res.status(404).json({ error: 'Not found' });
      menu = getMenu(db);
    }
    broadcast('menu.updated', menu);
    res.json(menu);
  });

  // Cafe floor plan
  app.get('/api/tables', (_req, res) => res.json(getTables(db)));
  app.put('/api/tables', (req, res) => {
    const tables = setTables(db, req.body);
    broadcast('tables.updated', tables);
    res.json(tables);
  });

  // upcoming=1: today's orders plus any scheduled for later days
  app.get('/api/orders', (req, res) => {
    const day = req.query.day === 'all' ? undefined : (req.query.day || londonDay());
    res.json(listOrders(db, { status: req.query.status, day, upcoming: req.query.upcoming === '1' }));
  });

  // Scheduled orders go to the kitchen screens on their own, 30 minutes before they're due (setting scheduled_lead_minutes)
  const releaseDue = () => {
    try { for (const o of releaseDueOrders(db)) broadcast('order.updated', o); } catch (e) { console.error('Releasing scheduled orders', e); }
  };
  if (options.scheduleTimer !== false) { releaseDue(); setInterval(releaseDue, options.releaseEveryMs || 15000).unref?.(); }
  // Staff send a scheduled order through early
  app.post('/api/orders/:id/release', (req, res) => {
    const o = releaseOrder(db, Number(req.params.id));
    if (!o) return res.status(404).json({ error: 'Not found' });
    broadcast('order.updated', o);
    res.json(o);
  });
  // { scheduled_for: ISO time } change when it's wanted
  app.put('/api/orders/:id/schedule', (req, res) => {
    const o = rescheduleOrder(db, Number(req.params.id), req.body.scheduled_for);
    if (!o) return res.status(404).json({ error: 'Not found' });
    broadcast('order.updated', o);
    res.json(o);
  });

  app.get('/api/orders/:id', (req, res) => {
    const o = getOrder(db, Number(req.params.id));
    if (!o) return res.status(404).json({ error: 'Not found' });
    res.json(o);
  });

  // Printable (VAT) receipt for an order
  app.get('/api/orders/:id/receipt', (req, res) => {
    const o = getOrder(db, Number(req.params.id));
    if (!o) return res.status(404).send('Order not found');
    res.set('Content-Type', 'text/html; charset=utf-8').send(receiptHtml(o, getSettings(db)));
  });

  app.post('/api/orders', (req, res) => {
    // With a connected card reader, card orders wait for the reader before reaching the kitchen
    const awaitCard = req.body.payment_method === 'card' && reader.mode !== 'manual';
    // Who took the order: a staff id from the team list (GET /api/kds/staff)
    if (req.body.taken_by != null && !getStaff(db).some((p) => p.id === req.body.taken_by)) throw new OrderError('Unknown staff member');
    const order = createOrder(db, req.body, new Date(), { awaitCard });
    if (order.status !== 'pending_payment' && (order.payment_method === 'cash' || order.payments?.some((p) => p.method === 'cash'))) {
      drawer('cash_sale', { by: order.taken_by, order_id: order.id });
    }
    // Only paid (or pay-later) orders go to the kitchen; an unpaid split bill is shared with the tills as an update
    if (order.status !== 'pending_payment') broadcast('order.created', order);
    else if (!awaitCard) broadcast('order.updated', order);
    // Linking may have put an existing order into a new group
    if (order.group_id != null) {
      for (const o of listOrders(db, { day: order.business_day })) if (o.group_id === order.group_id && o.id !== order.id) broadcast('order.updated', o);
    }
    res.status(201).json(order);
  });

  // Link orders that belong together (same table, or a group ordering separately)
  app.post('/api/orders/:id/link', (req, res) => {
    const changed = linkOrders(db, Number(req.params.id), Number(req.body.to_order_id));
    if (!changed) return res.status(404).json({ error: 'Not found' });
    changed.forEach((o) => broadcast('order.updated', o));
    res.json(changed);
  });
  app.delete('/api/orders/:id/link', (req, res) => {
    const changed = unlinkOrder(db, Number(req.params.id));
    if (!changed) return res.status(404).json({ error: 'Not found' });
    changed.forEach((o) => broadcast('order.updated', o));
    res.json(changed);
  });

  // ----- Card reader -----
  const pendingOrder = (id) => {
    const o = getOrder(db, id);
    if (!o) throw Object.assign(new Error('Not found'), { status: 404 });
    return o;
  };

  // Send the order total to the card reader
  app.post('/api/orders/:id/card', async (req, res) => {
    if (reader.mode === 'manual' || reader.mode === 'square_app') throw new OrderError('No card reader is connected');
    const o = pendingOrder(Number(req.params.id));
    if (o.status === 'cancelled' || o.remaining_pence <= 0) throw new OrderError('Order is not waiting for payment');
    // A split bill (or what an amendment added) sends just this part to the reader
    const amount = req.body?.amount_pence == null ? o.remaining_pence : Number(req.body.amount_pence);
    if (!Number.isInteger(amount) || amount <= 0 || amount > o.remaining_pence) throw new OrderError('Bad amount for the card reader');
    const checkout = await reader.start({ ...o, total_pence: amount });
    setCardCheckout(db, o.id, checkout.id);
    res.json({ checkout, order: getOrder(db, o.id) });
  });

  // Card approved: record it (once) and send the order to the kitchen
  async function settleCard(o, checkout) {
    if (checkout.amount_pence != null && checkout.amount_pence > o.total_pence) throw new Error('Card amount is more than the order total');
    const seen = o.payments.some((p) => p.card_payment_id === checkout.payment_id);
    // Which card paid (brand, last 4 and, where the provider gives one, an id that is the same every visit)
    const card = seen ? null : await reader.cardOf?.(checkout.payment_id).catch(() => null);
    const r = markCardPaid(db, o.id, checkout.payment_id, new Date(), checkout.amount_pence ?? null, card);
    if (r.changed) broadcast('order.created', r.order);
    else if (o.status !== 'pending_payment' && !seen) broadcast('order.updated', r.order);
    return r.order;
  }

  // Till polls this while the customer pays. When approved, the order goes to the kitchen.
  app.get('/api/orders/:id/card', async (req, res) => {
    const o = pendingOrder(Number(req.params.id));
    if (!o.card_checkout_id) throw new OrderError('No card payment started');
    const checkout = await reader.get(o.card_checkout_id);
    const order = checkout.status === 'completed' ? await settleCard(o, checkout) : o;
    const { transaction, ...shown } = checkout;
    res.json({ checkout: shown, order });
  });

  // SumUp posts the result here (SUMUP_RETURN_URL), so a paid order reaches the kitchen even if the till
  // screen was closed. The post itself isn't trusted: we ask SumUp for the transaction before marking anything paid.
  app.post('/api/sumup/webhook', async (req, res) => {
    const p = req.body?.payload || {};
    const id = String(p.client_transaction_id || '');
    res.json({ ok: true });
    if (reader.mode !== 'sumup' || !id) return;
    try {
      reader.noteResult?.(id, p.status);
      const row = db.prepare('SELECT id FROM orders WHERE card_checkout_id = ?').get(id);
      if (!row) return;
      const checkout = await reader.get(id);
      if (checkout.status === 'completed') await settleCard(getOrder(db, row.id), checkout);
    } catch (err) {
      console.error('SumUp result:', err.message);
    }
  });

  app.post('/api/orders/:id/card/cancel', async (req, res) => {
    const o = pendingOrder(Number(req.params.id));
    if (!o.card_checkout_id) throw new OrderError('No card payment started');
    res.json({ checkout: await reader.cancel(o.card_checkout_id), order: getOrder(db, o.id) });
  });

  // Result handed back by the Square Point of Sale app (see public/square-callback.html)
  app.post('/api/orders/:id/square-app', async (req, res) => {
    if (reader.mode !== 'square_app') throw new OrderError('Square app payments are not switched on');
    const o = pendingOrder(Number(req.params.id));
    const { status, transaction_id, client_transaction_id, error_code, amount_pence } = req.body || {};
    if (status !== 'ok') return res.json({ paid: false, error_code: error_code || 'unknown', order: o });
    const amount = amount_pence == null || amount_pence === '' ? null : Number(amount_pence);
    const card = transaction_id ? await reader.cardOf?.(transaction_id).catch(() => null) : null;
    // Keep Square's payment id when we can look it up, so the payment can be refunded from the till later
    const r = markCardPaid(db, o.id, card?.payment_id || transaction_id || client_transaction_id || 'square-app', new Date(), amount, card);
    broadcast(r.changed ? 'order.created' : 'order.updated', r.order);
    res.json({ paid: true, order: r.order });
  });

  // Split bill / pay later: take one payment (cash, or card on a standalone card machine)
  app.post('/api/orders/:id/payments', (req, res) => {
    const { order, released } = recordPayment(db, Number(req.params.id), req.body || {});
    if (req.body?.method === 'cash') drawer('cash_sale', { by: req.body.taken_by, order_id: order.id });
    broadcast(released ? 'order.created' : 'order.updated', order);
    res.json(order);
  });

  // Comp an unpaid bill (free, with a reason)
  app.post('/api/orders/:id/comp', (req, res) => {
    const order = compOrder(db, Number(req.params.id), req.body || {});
    if (!order) return res.status(404).json({ error: 'Not found' });
    broadcast('order.created', order);
    res.json(order);
  });

  // Void a bill with a reason; says how much to refund if it was paid
  app.post('/api/orders/:id/void', (req, res) => {
    const order = voidOrder(db, Number(req.params.id), req.body || {});
    if (!order) return res.status(404).json({ error: 'Not found' });
    broadcast('order.updated', order);
    res.json(order);
  });

  // Loyalty members: 1 sausage per full £10 in one order, 5 sausages = £5 off
  app.get('/api/customers', (req, res) => res.json(searchCustomers(db, req.query.q)));
  app.get('/api/customers/:id', (req, res) => {
    const c = getCustomer(db, Number(req.params.id));
    if (!c) return res.status(404).json({ error: 'Not found' });
    res.json(c);
  });
  app.post('/api/customers', (req, res) => res.status(201).json(createCustomer(db, req.body || {})));
  app.patch('/api/customers/:id', (req, res) => {
    const c = updateCustomer(db, Number(req.params.id), req.body || {});
    if (!c) return res.status(404).json({ error: 'Not found' });
    res.json(c);
  });

  // Most ordered items, for the till's Popular tab
  app.get('/api/popular', (req, res) => res.json(popularItems(db, { days: Number(req.query.days) || 28, limit: req.query.limit })));

  // Front of house changes an order that's already in the kitchen; the KDS shows what changed
  app.post('/api/orders/:id/amend', (req, res) => {
    const body = req.body || {};
    if (body.by != null && !getStaff(db).some((p) => p.id === body.by)) throw new OrderError('Unknown staff member');
    const order = amendOrder(db, Number(req.params.id), body);
    broadcast('order.updated', order);
    res.json(order);
  });

  // Refund all or part of an order. Card money goes back to the card through Square when we have the
  // payment on record; otherwise staff refund it on the card machine / in the Square app and we record it.
  app.post('/api/orders/:id/refunds', async (req, res) => {
    const body = req.body || {};
    if (body.by != null && !getStaff(db).some((p) => p.id === body.by)) throw new OrderError('Unknown staff member');
    const { order, plan } = planRefund(db, Number(req.params.id), body);
    const done = [];
    for (const step of plan) {
      const p = step.payment;
      // Card payments the till took itself go back to the card through the provider. Ones keyed into a
      // separate card machine (card-..., manual) are refunded on that machine.
      const viaProvider = p.method === 'card' && reader.refund && p.card_payment_id && !/^(card-|square-app$)/.test(p.card_payment_id);
      if (!viaProvider) { done.push({ ...step, how: p.method === 'cash' ? 'cash' : 'card_machine' }); continue; }
      try {
        const r = await reader.refund(p.card_payment_id, step.amount_pence, body.reason);
        done.push({ ...step, how: reader.mode === 'sumup' ? 'sumup' : 'square', square_refund_id: r.id, square_status: r.status });
      } catch (err) {
        // Keep any refunds that already went through, and say what failed
        if (done.length) {
          const saved = recordRefunds(db, order.id, done, body);
          broadcast('order.updated', saved);
          throw new OrderError(`Refunded ${(done.reduce((t, d) => t + d.amount_pence, 0) / 100).toFixed(2)}, then ${reader.provider || 'Square'} failed: ${err.message}`);
        }
        throw err;
      }
    }
    const saved = recordRefunds(db, order.id, done, body);
    broadcast('order.updated', saved);
    if (done.some((d) => d.how === 'cash')) drawer('cash_refund', { by: body.by, order_id: order.id });
    res.json(saved);
  });

  // Payments and refunds for a day, for the Transactions tab
  app.get('/api/transactions', (req, res) => res.json(listTransactions(db, { day: req.query.day || londonDay(), q: req.query.q })));

  // After payment: first visit or returning, last visit, their usual
  app.get('/api/orders/:id/customer', (req, res) => {
    const r = customerInsight(db, Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Not found' });
    res.json(r);
  });

  // End-of-day takings
  app.get('/api/reports/day', (req, res) => res.json(dayReport(db, req.query.day || londonDay())));

  // Card didn't work: take cash for the same order instead
  app.post('/api/orders/:id/cash', (req, res) => {
    const order = payPendingWithCash(db, Number(req.params.id), req.body.cash_tendered_pence);
    drawer('cash_sale', { by: order.taken_by, order_id: order.id });
    broadcast('order.created', order);
    res.json(order);
  });

  app.patch('/api/orders/:id', (req, res) => {
    const o = setOrderStatus(db, Number(req.params.id), req.body.status);
    if (!o) return res.status(404).json({ error: 'Not found' });
    broadcast('order.updated', o);
    res.json(o);
  });

  // Kitchen display: per-item ticks and prep stats (server/kds.js)
  mountKds(app, db, broadcast);
  // Customer's phone tracker, QR codes and order-ready texts (server/tracker.js)
  tracker = mountTracker(app, db, broadcast, sms);

  // Management site: sales reports behind a manager sign-in (server/management.js)
  mountCash(app, db, broadcast);
  mountMenuEdit(app, db, broadcast);
  mountManagement(app, db, options.management);
  mountPhoneBridge(app, db, { broadcast, ...options.phoneBridge });
  mountPhone(app, db, { broadcast, ...options.phone });
  // Customers' online ordering page and its own small API, all under /order (server/online.js)
  mountOnline(app, db, { broadcast, ...options.online });

  // Card reader set-up, behind the manager sign-in (mountManagement checks it for everything under /management/api)
  app.get('/management/api/card-reader', async (_req, res) => {
    if (reader.mode !== 'sumup') return res.json({ mode: reader.mode, provider: reader.provider || null, pairing: false });
    let status = null; let problem = null;
    try { status = await reader.status(); } catch (err) { problem = err.message; }
    res.json({ mode: 'sumup', provider: 'SumUp', pairing: true, reader_id: reader.readerId, status, problem });
  });
  app.post('/management/api/card-reader/pair', async (req, res) => {
    if (reader.mode !== 'sumup') throw new OrderError('Card reader pairing is only for SumUp. Set the SumUp keys on the server first.');
    const r = await reader.pair(req.body?.pairing_code, 'Scran till');
    db.prepare("INSERT INTO settings (key, value) VALUES ('sumup_reader_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(r.id));
    res.json({ reader_id: r.id, status: r.status ?? null, model: r.device?.model ?? null });
  });

  app.use((err, _req, res, _next) => {
    if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

  return app;
}
