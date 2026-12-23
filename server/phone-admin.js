// Staff side of the AI phone receptionist, used by the till's Phone screen (behind the till's own sign-in,
// not the phone agent's key): what the agent has done, table bookings, callbacks to make, feedback to read.
import { createHash, timingSafeEqual } from 'node:crypto';
import { londonDay, OrderError, getSettings } from './db.js';
import { phoneDashboard, phoneDigits, callTranscript } from './phone-agent.js';
import { bookingsOn, createBooking, changeBooking, setBookingStatus, staffView, slotsOn, blocksOn, addBlock, removeBlock, startTimes, closedDates, BookingError } from './bookings.js';
import { openaiSpend } from './phone-limits.js';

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

  // A booking problem becomes a 400 (or 404/409) with its message, like every other till error
  const fail = (err) => { throw err instanceof BookingError ? Object.assign(new OrderError(err.message), { status: err.status }) : err; };

  // One day of the diary: bookings with their tables, blocked times, and free tables at each start time
  app.get('/api/phone-admin/bookings', (req, res) => {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : londonDay(now());
    const s = getSettings(db);
    res.json({ date, bookings: bookingsOn(db, date), blocks: blocksOn(db, date), times: startTimes(s, date),
      slots: slotsOn(db, date, 1, { now: now(), staff: true }), tables: s.booking_tables, closed_dates: closedDates(db, now()).slice(0, 30) });
  });

  // Staff take a booking themselves (someone at the counter, or a call they answered). Same tables as everyone else.
  app.post('/api/phone-admin/bookings', (req, res) => {
    const b = req.body || {};
    try {
      const { booking } = createBooking(db, { date: b.date, time: b.time, party_size: Number(b.party_size), customer_name: b.customer_name,
        customer_phone: b.customer_phone, requirements: b.requirements, notes: b.notes, purpose: b.purpose, source: 'till', created_by: b.created_by },
      { now: now(), staff: true, broadcast });
      res.json(staffView(booking));
    } catch (err) { fail(err); }
  });

  // Change status (arrived, no show, cancelled, back to confirmed) or move it
  app.patch('/api/phone-admin/bookings/:id', (req, res) => {
    const { status, date, time, party_size } = req.body || {};
    try {
      if (date || time || party_size != null) changeBooking(db, req.params.id, { date, time, party_size }, { now: now(), staff: true, broadcast });
      const out = status ? setBookingStatus(db, req.params.id, status, { by: 'staff', now: now(), broadcast }).booking
        : db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(req.params.id));
      res.json(staffView(out));
    } catch (err) { fail(err); }
  });

  // Close a whole day (no times) or block some times on it. Bookings already made stay; staff ring them if needed.
  app.post('/api/phone-admin/blocks', (req, res) => {
    try {
      const b = addBlock(db, req.body || {}, now());
      broadcast('bookings.updated', { date: b.date });
      res.json({ block: b, bookings_in_place: bookingsOn(db, b.date).filter((x) => x.status === 'confirmed' && x.time < b.to_time && x.ends_time > b.from_time).length });
    } catch (err) { fail(err); }
  });
  app.delete('/api/phone-admin/blocks/:id', (req, res) => {
    try { const b = removeBlock(db, req.params.id); broadcast('bookings.updated', { date: b.date }); res.json({ ok: true }); } catch (err) { fail(err); }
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
