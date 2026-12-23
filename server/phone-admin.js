// Staff side of the AI phone receptionist, used by the till's Phone screen (behind the till's own sign-in,
// not the phone agent's key): what the agent has done, table bookings, callbacks to make, feedback to read.
import { createHash, timingSafeEqual } from 'node:crypto';
import { londonDay, OrderError } from './db.js';
import { openaiSpend } from './phone-limits.js';
import { phoneDashboard, bookingsOn, phoneDigits, callTranscript } from './phone-agent.js';

// Read-only call diagnostics for Claude, who maintains the phone line and can't see the till's password-protected
// screens. Sits under /api/phone/ (outside the café password) but needs its own token. Only the token's SHA-256 is
// here, so the public repo gives nothing away; PHONE_DIAG_TOKEN_SHA256 on the server overrides it, '' turns it off.
const DIAG_TOKEN_SHA256 = 'bd57a73b3ce6c3555869700f25f7758977c7f78ecb44b321934a94436785b4cf';
export function diagAllowed(req, env = process.env) {
  const want = env.PHONE_DIAG_TOKEN_SHA256 ?? DIAG_TOKEN_SHA256;
  const auth = req.get('authorization') || '';
  const given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (!want || !given || !/^[0-9a-f]{64}$/i.test(want)) return false;
  return timingSafeEqual(createHash('sha256').update(given).digest(), Buffer.from(want.toLowerCase(), 'hex'));
}
const maskNumber = (n) => (n ? String(n).replace(/\d(?=\d{3})/g, '•') : n);

/** Recent calls with their timing summary, tool steps and (while kept, 2 hours) transcripts. Caller numbers masked. */
export function phoneDiagnostics(db, now = new Date(), { limit = 5 } = {}) {
  const calls = db.prepare('SELECT * FROM phone_calls ORDER BY started_at DESC LIMIT ?').all(Math.min(Math.max(Number(limit) || 5, 1), 30));
  const lineLog = (() => { try { return db.prepare('SELECT * FROM phone_line_log ORDER BY id DESC LIMIT 60').all(); } catch { return []; } })();
  return {
    at: now.toISOString(),
    calls: calls.map((c) => ({
      ...c, caller: maskNumber(c.caller),
      actions: db.prepare('SELECT fn, ok, note, at FROM phone_actions WHERE call_id = ? ORDER BY id').all(c.call_id),
      transcript: callTranscript(db, c.call_id, now).map(({ who, text, at }) => ({ who, text, at })),
    })),
    line_log: lineLog.map((l) => ({ ...l, detail: l.detail ? String(l.detail).replace(/\+?\d{7,15}/g, (m) => maskNumber(m)) : l.detail })),
  };
}

const BOOKING_STATUSES = ['confirmed', 'arrived', 'no_show', 'cancelled'];
const clip = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);

export function mountPhoneAdmin(app, db, { now = () => new Date(), broadcast = () => {} } = {}) {
  app.get('/api/phone-admin', (_req, res) => res.json(phoneDashboard(db, now())));
  // Registered before the phone agent's key check on /api/phone, so it takes the diagnostics token instead
  app.get('/api/phone/diag/calls', (req, res) => {
    if (!diagAllowed(req)) return res.status(401).json({ error: 'Bad or missing diagnostics token' });
    res.set('cache-control', 'no-store').json(phoneDiagnostics(db, now(), { limit: req.query.limit }));
  });
  // OpenAI's real spend this month (needs OPENAI_ADMIN_KEY on the server; the key never leaves it)
  app.get('/api/phone-admin/openai-spend', async (_req, res) => {
    try { res.json(await openaiSpend({ now: now() })); } catch (e) { res.json({ available: false, error: e.message }); }
  });
  // Block / unblock a caller's number: blocked numbers hear busy instead of the AI
  app.post('/api/phone-admin/blocked', (req, res) => {
    const number = clip(req.body?.number, 30);
    if (!number || !/^\+?\d{6,15}$/.test(number)) throw new OrderError('That is not a phone number');
    db.prepare('INSERT INTO phone_blocked (number, at, call_id) VALUES (?, ?, ?) ON CONFLICT(number) DO NOTHING').run(number, now().toISOString(), clip(req.body?.call_id, 80));
    broadcast('phone.call', { blocked: number });
    res.json({ ok: true });
  });
  app.delete('/api/phone-admin/blocked/:number', (req, res) => {
    db.prepare('DELETE FROM phone_blocked WHERE number = ?').run(req.params.number);
    broadcast('phone.call', { unblocked: req.params.number });
    res.json({ ok: true });
  });
  app.get('/api/phone-admin/calls/:id/transcript', (req, res) => res.json({ lines: callTranscript(db, req.params.id, now()) }));

  app.get('/api/phone-admin/bookings', (req, res) => {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : londonDay(now());
    res.json({ date, bookings: bookingsOn(db, date) });
  });

  // Staff take a booking themselves (someone at the counter, or a call they answered)
  app.post('/api/phone-admin/bookings', (req, res) => {
    const b = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') || !/^\d{2}:\d{2}$/.test(b.time || '')) throw new OrderError('Booking needs a date and a time');
    const party = Number(b.party_size);
    if (!Number.isInteger(party) || party < 1 || party > 100) throw new OrderError('How many people?');
    if (!clip(b.customer_name, 60)) throw new OrderError('Booking needs a name');
    const ts = now().toISOString();
    const ref = 'SCR-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    const { lastInsertRowid } = db.prepare(`INSERT INTO bookings (ref, date, time, party_size, purpose, customer_name, customer_phone, requirements, notes, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'till', ?, ?)`).run(ref, b.date, b.time, party, clip(b.purpose, 30) || 'general_visit', clip(b.customer_name, 60),
      clip(b.customer_phone, 30) || '', clip(b.requirements, 300), clip(b.notes, 300), ts, ts);
    broadcast('bookings.updated', { date: b.date });
    res.json(db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(lastInsertRowid)));
  });

  app.patch('/api/phone-admin/bookings/:id', (req, res) => {
    const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(req.params.id));
    if (!b) throw Object.assign(new OrderError('No such booking'), { status: 404 });
    const { status } = req.body || {};
    if (!BOOKING_STATUSES.includes(status)) throw new OrderError('Status must be confirmed, arrived, no_show or cancelled');
    db.prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?').run(status, now().toISOString(), b.id);
    broadcast('bookings.updated', { date: b.date });
    res.json(db.prepare('SELECT * FROM bookings WHERE id = ?').get(b.id));
  });

  app.post('/api/phone-admin/callbacks/:id/done', (req, res) => {
    const r = db.prepare("UPDATE phone_callbacks SET status = 'done', done_at = ?, done_by = ? WHERE id = ?")
      .run(now().toISOString(), clip(req.body?.done_by, 40), Number(req.params.id));
    if (!r.changes) throw Object.assign(new OrderError('No such callback'), { status: 404 });
    broadcast('phone.callback', { id: Number(req.params.id), done: true });
    res.json({ ok: true });
  });

  app.post('/api/phone-admin/feedback/:id/done', (req, res) => {
    const r = db.prepare("UPDATE phone_feedback SET status = 'done', done_at = ? WHERE id = ?").run(now().toISOString(), Number(req.params.id));
    if (!r.changes) throw Object.assign(new OrderError('No such feedback'), { status: 404 });
    res.json({ ok: true });
  });

  // Which open callbacks are from this number: lets the till show "rang earlier" on an order (kept simple)
  app.get('/api/phone-admin/callbacks/by-phone', (req, res) => {
    const d = phoneDigits(req.query.phone);
    res.json(db.prepare("SELECT * FROM phone_callbacks WHERE status = 'open'").all().filter((c) => phoneDigits(c.customer_phone) === d));
  });
}
