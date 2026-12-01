import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getMenu, importMenu, setItemSoldOut, createOrder, getOrder, listOrders, setOrderStatus, londonDay } from './db.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// broadcast(type, payload) pushes events to every connected screen (till now, kitchen display later)
export function createApp(db, broadcast = () => {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(join(root, 'public')));

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  app.get('/api/menu', (_req, res) => res.json(getMenu(db)));

  // Replace the menu from JSON (same shape as data/menu.seed.json)
  app.put('/api/menu', (req, res) => {
    importMenu(db, req.body);
    const menu = getMenu(db);
    broadcast('menu.updated', menu);
    res.json(menu);
  });

  // Mark an item sold out (or back in stock) from the till
  app.patch('/api/items/:id', (req, res) => {
    if (!setItemSoldOut(db, Number(req.params.id), !!req.body.sold_out)) return res.status(404).json({ error: 'Not found' });
    const menu = getMenu(db);
    broadcast('menu.updated', menu);
    res.json(menu);
  });

  app.get('/api/orders', (req, res) => {
    const day = req.query.day === 'all' ? undefined : (req.query.day || londonDay());
    res.json(listOrders(db, { status: req.query.status, day }));
  });

  app.get('/api/orders/:id', (req, res) => {
    const o = getOrder(db, Number(req.params.id));
    if (!o) return res.status(404).json({ error: 'Not found' });
    res.json(o);
  });

  app.post('/api/orders', (req, res) => {
    const order = createOrder(db, req.body);
    broadcast('order.created', order);
    res.status(201).json(order);
  });

  app.patch('/api/orders/:id', (req, res) => {
    const o = setOrderStatus(db, Number(req.params.id), req.body.status);
    if (!o) return res.status(404).json({ error: 'Not found' });
    broadcast('order.updated', o);
    res.json(o);
  });

  app.use((err, _req, res, _next) => {
    if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

  return app;
}
