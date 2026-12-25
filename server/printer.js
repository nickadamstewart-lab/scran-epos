// The receipt printer and the cash drawer, through Star CloudPRNT.
//
// Scran's printer is a Star TSP100IV (TSP143IV) on the café's network. The till runs in a browser and the server is
// in the cloud, so the server can't reach the printer. Instead the printer asks us: with CloudPRNT switched on in its
// settings page and pointed at https://scran.cafe/till/api/cloudprnt, it POSTs every couple of seconds ("anything
// for me?"). When there is, it GETs the job, prints it, and confirms with a DELETE.
//
// The cash drawer is plugged into the printer's drawer port (the phone-style plug). A job with the
// X-Star-CashDrawer: start header pops it. Opening the drawer on its own is a tiny job that prints nothing.
//
// Protocol: https://star-m.jp/products/s_print/sdk/StarCloudPRNT/manual/en/protocol-guide.html
// The printer signs in with the same user name and password as the till (the proxy's password on scran.cafe/till),
// set in the printer's CloudPRNT page.
//
// Safety: a drawer job is only good for DRAWER_TTL_MS. If the printer is off or offline it is dropped, so the
// drawer never pops by itself minutes later when the printer comes back.

import { getOrder, getSettings, optionNames, OrderError } from './db.js';

export const DRAWER_TTL_MS = 60 * 1000;
export const PRINT_TTL_MS = 10 * 60 * 1000;
// A printer that polled in the last ONLINE_MS counts as connected
export const ONLINE_MS = 30 * 1000;
// A job still waiting after this long gets a warning on the till
const LATE_MS = 15 * 1000;
// A job the printer fetched but never confirmed is not sent again (it may well have printed, or opened the drawer)
const UNCONFIRMED_MS = 2 * 60 * 1000;

const KINDS = ['drawer', 'receipt', 'test'];

// ---------- Receipt as plain text ----------

// The printer's plain-text mode has no £ (UTF-8 £ printed as two odd characters), so text receipts show 3.95
const gbp = (p) => `${p < 0 ? '-' : ''}${(Math.abs(p) / 100).toFixed(2)}`;
const TYPE = { eat_in: 'Eat in', takeaway: 'Takeaway', collection: 'Collection', delivery: 'Delivery' };

// Word-wraps text to the paper width
function wrap(text, width, indent = '') {
  const out = [];
  let line = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (!line) line = indent + word;
    else if ((line + ' ' + word).length <= width) line += ' ' + word;
    else { out.push(line); line = indent + word; }
    while (line.length > width) { out.push(line.slice(0, width)); line = indent + line.slice(width); }
  }
  if (line) out.push(line);
  return out;
}
const centre = (s, w) => wrap(s, w).map((l) => ' '.repeat(Math.max(0, Math.floor((w - l.length) / 2))) + l);
// "2 x Bacon sandwich ........ £7.00": the left side wraps, the amount sits on the right of the last line
function lr(left, right, w) {
  const lines = wrap(left, Math.max(8, w - right.length - 1));
  const last = lines.pop() || '';
  return [...lines, last + ' '.repeat(Math.max(1, w - last.length - right.length)) + right];
}

export function receiptText(o, settings, width = 48) {
  const w = Math.max(24, Math.min(64, Number(width) || 48));
  const rule = '-'.repeat(w);
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(o.paid_at || o.created_at));
  const vatReceipt = !!settings.vat_number;
  const lines = o.lines.filter((l) => !l.removed_at);
  const out = [];
  out.push(...centre(settings.business_name || 'Scran', w));
  for (const a of String(settings.business_address || '').split('\n')) if (a.trim()) out.push(...centre(a.trim(), w));
  if (vatReceipt) out.push(...centre(`VAT reg. no. ${settings.vat_number}`, w));
  out.push(rule);
  out.push(...centre(`${vatReceipt ? 'VAT receipt' : 'Receipt'} - Order #${o.number}`, w));
  out.push(...centre(`${when} - ${TYPE[o.order_type] || o.order_type}${o.table_ref ? ` - Table ${o.table_ref}` : ''}`, w));
  if (o.status === 'cancelled') out.push('', ...centre('*** VOID ***', w));
  out.push(rule);
  for (const l of lines) {
    const rate = o.vat?.rates?.length > 1 ? ` (${l.vat_rate_bp / 100}%)` : '';
    out.push(...lr(`${l.quantity} x ${l.name}${rate}`, gbp(l.line_total_pence), w));
    if (l.modifiers?.length) out.push(...wrap(optionNames(l.modifiers).join(', '), w, '    '));
  }
  out.push(rule);
  if (o.discount_pence || o.loyalty_reward_pence) out.push(...lr('Subtotal', gbp(o.subtotal_pence), w));
  if (o.discount_pence) out.push(...lr(o.discount_kind === 'comp' ? 'Complimentary' : 'Discount', gbp(-o.discount_pence), w));
  if (o.loyalty_reward_pence) out.push(...lr('Loyalty reward', gbp(-o.loyalty_reward_pence), w));
  out.push(...lr('TOTAL', gbp(o.total_pence), w));
  if (o.vat?.rates?.length) {
    out.push(rule);
    const col = (a, b, c, d) => {
      const n = Math.floor((w - a.length) / 3);
      return a.padEnd(w - 3 * n) + b.padStart(n) + c.padStart(n) + d.padStart(n);
    };
    out.push(col('VAT', 'Net', 'VAT', 'Total'));
    for (const r of o.vat.rates) out.push(col(`${r.rate_bp / 100}%`, gbp(r.net_pence), gbp(r.vat_pence), gbp(r.gross_pence)));
  }
  out.push(rule);
  for (const p of o.payments || []) {
    const name = p.method === 'card' ? `Card${p.card_brand ? ` ${p.card_brand}` : ''}${p.card_last4 ? ` ...${p.card_last4}` : ''}` : 'Cash';
    out.push(...lr(name, gbp(p.amount_pence), w));
    if (p.method === 'cash' && p.cash_tendered_pence != null && p.cash_tendered_pence > p.amount_pence) {
      out.push(...lr('  Tendered', gbp(p.cash_tendered_pence), w), ...lr('  Change', gbp(p.cash_tendered_pence - p.amount_pence), w));
    }
  }
  if (!o.payments?.length) out.push(...lr(o.payment_method === 'comp' ? 'Complimentary' : o.payment_method === 'unpaid' ? 'To pay' : o.payment_method, gbp(o.total_pence), w));
  for (const r of o.refunds || []) out.push(...lr(`Refund (${r.method})`, gbp(-r.amount_pence), w));
  out.push('', ...centre('Thank you!', w), '', '');
  return out.join('\n');
}

function testText(settings, width = 48) {
  const w = Math.max(24, Math.min(64, Number(width) || 48));
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
  return [...centre(settings.business_name || 'Scran', w), '-'.repeat(w), ...centre('Test print from the till', w), ...centre(when, w),
    '', '123456789012345678901234567890123456789012345678'.slice(0, w), ...centre('If this line fits on one row, the width is right.', w), '', ''].join('\n');
}

// ---------- Jobs and the CloudPRNT conversation ----------

export function mountPrinter(app, db, { broadcast = () => {}, now = () => new Date() } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS print_jobs (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,                -- drawer | receipt | test
    reason TEXT,                       -- why the drawer opened: cash_sale, cash_refund, paid_out, paid_in, no_sale, ...
    order_id INTEGER,
    by_staff TEXT,
    body TEXT NOT NULL DEFAULT '',
    drawer INTEGER NOT NULL DEFAULT 0, -- 1 = open the drawer with this job
    status TEXT NOT NULL DEFAULT 'queued', -- queued | sent | done | failed | expired | unconfirmed
    created_at TEXT NOT NULL, sent_at TEXT, done_at TEXT, result TEXT, printer_mac TEXT
  );
  CREATE INDEX IF NOT EXISTS print_jobs_status ON print_jobs (status, id);`);
  // Receipts drawn by the till as a PNG (image/png); everything else is text/plain
  const cols = db.prepare('PRAGMA table_info(print_jobs)').all().map((c) => c.name);
  if (!cols.includes('media')) db.exec("ALTER TABLE print_jobs ADD COLUMN media TEXT NOT NULL DEFAULT 'text/plain'");
  if (!cols.includes('data')) db.exec('ALTER TABLE print_jobs ADD COLUMN data BLOB');

  // What we last heard from the printer. Kept in memory: it polls every few seconds, so it is back within moments
  // of a restart. The last-seen time is also saved, so the till knows a printer has been set up.
  const printer = { mac: null, last_seen: null, status_code: null, status: null };
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key = 'printer_seen'").get();
    if (r) Object.assign(printer, JSON.parse(r.value));
  } catch { /* fresh start */ }
  let savedAt = 0;
  const iso = () => now().toISOString();
  const ms = () => now().getTime();
  const online = () => !!printer.last_seen && ms() - Date.parse(printer.last_seen) < ONLINE_MS;
  const everSeen = () => !!printer.last_seen;

  const jobOut = (j) => j && ({ id: j.id, kind: j.kind, reason: j.reason, order_id: j.order_id, by: j.by_staff, drawer: !!j.drawer, status: j.status, created_at: j.created_at, done_at: j.done_at, result: j.result });
  const getJob = (id) => db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(Number(id));

  // Drawer jobs go stale after a minute, prints after ten; fetched-but-unconfirmed jobs are never sent twice
  function tidy() {
    const t = ms();
    db.prepare("UPDATE print_jobs SET status = 'expired', done_at = ? WHERE status = 'queued' AND ((kind = 'drawer' OR drawer = 1) AND created_at < ? OR created_at < ?)")
      .run(iso(), new Date(t - DRAWER_TTL_MS).toISOString(), new Date(t - PRINT_TTL_MS).toISOString());
    db.prepare("UPDATE print_jobs SET status = 'unconfirmed' WHERE status = 'sent' AND sent_at < ?").run(new Date(t - UNCONFIRMED_MS).toISOString());
  }
  const nextJob = () => { tidy(); return db.prepare("SELECT * FROM print_jobs WHERE status = 'queued' ORDER BY id LIMIT 1").get(); };

  function status() {
    tidy();
    const settings = getSettings(db);
    return {
      online: online(), ever_seen: everSeen(), last_seen: printer.last_seen, mac: printer.mac,
      status_code: printer.status_code, problem: printerProblem(printer.status_code),
      waiting: db.prepare("SELECT COUNT(*) AS n FROM print_jobs WHERE status = 'queued'").get().n,
      drawer_on_cash: settings.drawer_on_cash, receipt_footer: settings.receipt_footer,
      recent: db.prepare("SELECT * FROM print_jobs ORDER BY id DESC LIMIT 30").all().map(jobOut),
    };
  }

  // Queue a job. Returns it with whether the printer looks connected, so the till can warn straight away.
  function queue({ kind, reason = null, order_id = null, by = null, body = '', drawer = false, png = null }) {
    if (!KINDS.includes(kind)) throw new OrderError('Unknown print job');
    const r = db.prepare('INSERT INTO print_jobs (kind, reason, order_id, by_staff, body, drawer, created_at, media, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(kind, reason, order_id, by ? String(by).slice(0, 40) : null, body, drawer ? 1 : 0, iso(), png ? 'image/png' : 'text/plain', png);
    const job = getJob(r.lastInsertRowid);
    broadcast('printer.job', jobOut(job));
    // If nothing has picked it up shortly, say so on the tills (only once a printer has been set up)
    const timer = setTimeout(() => {
      const j = getJob(job.id);
      if (j && j.status === 'queued' && everSeen()) {
        broadcast('printer.problem', { job: jobOut(j), message: `${j.kind === 'drawer' ? 'The drawer didn’t open' : 'The receipt hasn’t printed'}: the printer isn’t answering. Is it switched on and plugged into the router?` });
      }
    }, LATE_MS);
    timer.unref?.();
    return { job: jobOut(job), online: online(), ever_seen: everSeen() };
  }

  // Called by the rest of the server whenever cash goes in or out of the drawer
  function openDrawer(reason, { by = null, order_id = null } = {}) {
    if (!getSettings(db).drawer_on_cash) return null;
    return queue({ kind: 'drawer', reason, by, order_id, drawer: true, body: '\n' });
  }

  function seen(req) {
    const b = req.body || {};
    printer.mac = String(b.printerMAC || req.query.mac || printer.mac || '').slice(0, 40) || null;
    const code = b.statusCode != null ? decodeURIComponent(String(b.statusCode)).slice(0, 80) : printer.status_code;
    const wasOnline = online();
    printer.last_seen = iso(); printer.status_code = code; printer.status = b.status ? String(b.status).slice(0, 80) : printer.status;
    if (ms() - savedAt > 60 * 1000 || !wasOnline) {
      savedAt = ms();
      db.prepare("INSERT INTO settings (key, value) VALUES ('printer_seen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ mac: printer.mac, last_seen: printer.last_seen, status_code: printer.status_code }));
    }
    if (!wasOnline) broadcast('printer.status', { online: true, last_seen: printer.last_seen });
  }

  function finish(job, code, mac) {
    if (!job || !['sent', 'queued', 'unconfirmed'].includes(job.status)) return;
    const ok = /^(ok|2\d\d)/i.test(code || 'OK');
    db.prepare('UPDATE print_jobs SET status = ?, done_at = ?, result = ?, printer_mac = COALESCE(?, printer_mac) WHERE id = ?')
      .run(ok ? 'done' : 'failed', iso(), code || 'OK', mac || null, job.id);
    const j = jobOut(getJob(job.id));
    broadcast('printer.job', j);
    if (!ok) broadcast('printer.problem', { job: j, message: `The printer couldn’t ${j.kind === 'drawer' ? 'open the drawer' : 'print'}: ${printerProblem(code) || code}` });
  }

  // ----- CloudPRNT: the printer's side -----
  // 1. Poll: "anything for me?"
  app.post('/api/cloudprnt', (req, res) => {
    seen(req);
    const job = nextJob();
    if (!job) return res.json({ jobReady: false });
    res.json({ jobReady: true, mediaTypes: [job.media || 'text/plain'], jobToken: String(job.id) });
  });
  // 2. Fetch the job (or, on printers set to confirm with GET, the confirmation: it carries ?delete)
  app.get('/api/cloudprnt', (req, res) => {
    const q = req.query;
    if ('delete' in q) {
      finish(q.token ? getJob(q.token) : db.prepare("SELECT * FROM print_jobs WHERE status = 'sent' ORDER BY id LIMIT 1").get(), String(q.code || 'OK'), q.mac);
      return res.status(200).end();
    }
    seen(req);
    let job = q.token ? getJob(q.token) : null;
    if (job && !['queued', 'sent'].includes(job.status)) job = null;
    if (!job) job = nextJob();
    if (!job) return res.status(404).end();
    const media = job.media || 'text/plain';
    if (q.type && !String(q.type).startsWith(media)) return res.status(415).end();
    db.prepare("UPDATE print_jobs SET status = 'sent', sent_at = ?, printer_mac = ? WHERE id = ?").run(iso(), printer.mac, job.id);
    res.set({
      'Content-Type': media === 'image/png' ? 'image/png' : 'text/plain; charset=utf-8',
      'X-Star-CashDrawer': job.drawer ? 'start' : 'none',
      'X-Star-Cut': job.kind === 'drawer' ? 'none' : 'partial; feed=true',
      // The till sends pure black and white, so no dithering: crisp text
      ...(media === 'image/png' ? { 'X-Star-ImageDitherPattern': 'none' } : {}),
    });
    res.send(media === 'image/png' ? Buffer.from(job.data) : (job.body || '\n'));
  });
  // 3. Done (code=OK or 200 OK), or what went wrong
  app.delete('/api/cloudprnt', (req, res) => {
    const q = req.query;
    finish(q.token ? getJob(q.token) : db.prepare("SELECT * FROM print_jobs WHERE status = 'sent' ORDER BY id LIMIT 1").get(), String(q.code || 'OK'), q.mac);
    res.status(200).end();
  });

  // ----- The till's side -----
  app.get('/api/printer', (_req, res) => res.json(status()));
  // No sale: open the drawer without a sale (logged with who and why)
  app.post('/api/printer/drawer', (req, res) => {
    const b = req.body || {};
    const reason = String(b.reason || 'no_sale').slice(0, 80);
    res.json(queue({ kind: 'drawer', reason, by: b.by, drawer: true, body: '\n' }));
  });
  app.post('/api/printer/test', (req, res) => {
    const s = getSettings(db);
    res.json(queue({ kind: 'test', reason: 'test', by: req.body?.by, body: testText(s, s.printer_columns), drawer: !!req.body?.drawer, png: pngFrom(req.body?.png) }));
  });
  app.post('/api/orders/:id/print', (req, res) => {
    const o = getOrder(db, Number(req.params.id));
    if (!o) return res.status(404).json({ error: 'Not found' });
    const s = getSettings(db);
    res.json(queue({ kind: 'receipt', reason: 'receipt', order_id: o.id, by: req.body?.by, body: receiptText(o, s, s.printer_columns), png: pngFrom(req.body?.png) }));
  });

  return { openDrawer, queue, status, receiptText };
}

// A receipt picture from the till: base64 PNG, checked to really be a PNG and not huge
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function pngFrom(b64) {
  if (b64 == null || b64 === '') return null;
  const buf = Buffer.from(String(b64), 'base64');
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) throw new OrderError('The receipt picture isn’t a PNG');
  if (buf.length > 700 * 1024) throw new OrderError('The receipt picture is too big');
  return buf;
}

// CloudPRNT status codes (2xx is fine, 4xx/5xx need someone to look at the printer)
export function printerProblem(code) {
  const c = String(code || '');
  if (/^2/.test(c) || !c) return /^211/.test(c) ? 'Paper is running low' : null;
  if (/^41[01]/.test(c)) return 'Out of paper';
  if (/^420/.test(c)) return 'The cover is open';
  if (/^4/.test(c)) return c.replace(/^\d+\s*/, '') || 'The printer has a problem';
  if (/^5/.test(c)) return c.replace(/^\d+\s*/, '') || 'The printer has an error';
  return null;
}
