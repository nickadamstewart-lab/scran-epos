// The website's booking page (scran.cafe/book, the scran-website repo) books through the till once it is
// switched over (BOOKING_BACKEND=till there). Guests see the same pages and get the same texts; the till keeps
// the one diary, so web, phone and walk-up bookings share the same tables, and new web bookings and
// cancellations show up on the till instead of on the café's WhatsApp.
//
// The website calls these from its server over the private Docker network (http://scranepos-app:3000), never
// through scran.cafe, so they sit behind the till password at the edge. Every call also needs BOOKING_API_KEY,
// sent as "Authorization: Bearer <key>". Field names follow the website's own (camelCase).
import { getSettings, londonDay } from './db.js';
import { londonClock, keyMatches } from './phone.js';
import { initBookings, createBooking, cancelByLink, slotsOn, closedDates, checkRequest, dayClosed, websiteView, londonToUtc,
  normaliseRef, BookingError } from './bookings.js';

const ERRORS = { slot_unavailable: 'SLOT_UNAVAILABLE', closed: 'CLOSED' };

export function mountBookApi(app, db, { apiKey = process.env.BOOKING_API_KEY, now = () => new Date(), broadcast = () => {} } = {}) {
  initBookings(db);
  app.use('/api/book', (req, res, next) => {
    if (!apiKey) return res.status(503).json({ error: 'Website bookings are not set up on this till (no BOOKING_API_KEY)' });
    const auth = req.get('authorization') || '';
    const given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!given || !keyMatches(given, apiKey)) return res.status(401).json({ error: 'Bad or missing booking API key' });
    next();
  });
  const fail = (res, err) => {
    if (!(err instanceof BookingError)) throw err;
    res.status(err.status === 400 && err.code === 'slot_unavailable' ? 409 : err.status).json({ error: err.message, code: ERRORS[err.code] || err.code.toUpperCase() });
  };

  // The rules the booking form needs (it used to have them built in)
  app.get('/api/book/rules', (_req, res) => {
    const s = getSettings(db);
    res.json({ maxPartySize: s.booking_max_party, durationMinutes: s.booking_duration_minutes, daysAhead: s.booking_days_ahead,
      slotMinutes: s.booking_slot_minutes, tables: s.booking_tables, seatsPerTable: s.booking_table_seats });
  });

  app.get('/api/book/closed-dates', (_req, res) => res.json({ closedDates: closedDates(db, now()) }));

  // Same shape as the website's own /api/availability answer
  app.get('/api/book/availability', (req, res) => {
    const date = String(req.query.date || ''); const partySize = Number(req.query.partySize);
    try {
      try { checkRequest(db, { date, time: '00:00', party: partySize }, { now: now() }); } catch (err) {
        if (!(err instanceof BookingError) || !['invalid_time', 'closed'].includes(err.code)) throw err;
      }
      const s = getSettings(db);
      const slots = slotsOn(db, date, partySize, { now: now() }).map((x) => ({
        date, time: x.time, startsAtUtc: londonToUtc(date, x.time),
        endsAtUtc: new Date(Date.parse(londonToUtc(date, x.time)) + s.booking_duration_minutes * 60000).toISOString(),
        available: x.available, tablesFree: x.tables_free,
      }));
      res.json({ date, partySize, closed: dayClosed(db, s, date), slots });
    } catch (err) { fail(res, err); }
  });

  // A guest's booking from the website. Validation of the form itself stays on the website; the till checks
  // the date, time, party size and tables again, in one transaction with taking the tables.
  app.post('/api/book/bookings', (req, res) => {
    const b = req.body || {};
    try {
      const out = createBooking(db, {
        date: b.date, time: b.time, party_size: Number(b.partySize), customer_name: b.guestName, customer_phone: b.guestPhone,
        customer_email: b.guestEmail, allergy_notes: b.allergyNotes, notes: b.notes, slam_count: b.slamCount,
        marketing_consent: !!b.marketingConsent, idempotency_key: b.idempotencyKey, source: 'online',
      }, { now: now(), broadcast });
      res.status(out.replay ? 200 : 201).json({ booking: websiteView(out.booking), cancellationToken: out.cancel_token || '' });
    } catch (err) { fail(res, err); }
  });

  // The guest's cancel link. A wrong reference and a wrong token look the same.
  app.post('/api/book/cancel', (req, res) => {
    const r = cancelByLink(db, req.body?.reference, req.body?.token, { now: now(), broadcast });
    if (r.outcome === 'not_found') return res.status(404).json({ outcome: 'not_found' });
    res.json({ outcome: r.outcome, booking: websiteView(r.booking) });
  });

  // Did the guest's confirmation or cancellation text go out? Shown on the till against the booking.
  app.post('/api/book/bookings/:ref/guest-text', (req, res) => {
    const status = req.body?.status === 'sent' ? 'sent' : 'failed';
    const kind = req.body?.kind === 'cancellation' ? 'cancellation' : 'confirmation';
    const note = `${kind} text ${status}${status === 'failed' && req.body?.error ? `: ${String(req.body.error).slice(0, 120)}` : ''}`;
    const r = db.prepare('UPDATE bookings SET guest_text = ? WHERE ref = ?').run(note, normaliseRef(req.params.ref));
    if (!r.changes) return res.status(404).json({ error: 'No such booking' });
    res.json({ ok: true });
  });

  // Switch-over: copy the website's confirmed future bookings in, keeping their references and cancel links.
  // Safe to run twice: a reference already on the till is skipped.
  app.post('/api/book/import', (req, res) => {
    const rows = Array.isArray(req.body?.bookings) ? req.body.bookings : [];
    const out = { imported: [], skipped: [], clashes: [] };
    for (const r of rows) {
      const ref = normaliseRef(r.public_reference);
      if (!/^SCRAN-[A-Z0-9]{6}$/.test(ref)) { out.skipped.push({ ref, reason: 'bad reference' }); continue; }
      if (db.prepare('SELECT 1 FROM bookings WHERE ref = ?').get(ref)) { out.skipped.push({ ref, reason: 'already on the till' }); continue; }
      if (r.status !== 'confirmed') { out.skipped.push({ ref, reason: `status ${r.status}` }); continue; }
      const at = new Date(r.starts_at);
      if (Number.isNaN(at.getTime()) || londonDay(at) < londonDay(now())) { out.skipped.push({ ref, reason: 'in the past' }); continue; }
      try {
        const made = createBooking(db, {
          ref, date: londonDay(at), time: londonClock(at).time, party_size: Number(r.party_size), customer_name: r.guest_name,
          customer_phone: r.guest_phone, customer_email: r.guest_email, allergy_notes: r.allergy_notes, notes: r.notes,
          slam_count: r.slam_count, marketing_consent: !!r.marketing_consent, cancel_token_hash: r.cancellation_token_hash,
          source: r.source === 'staff' ? 'till' : 'online', created_by: r.created_by, created_at: r.created_at,
        }, { now: now(), copying: true, broadcast });
        out.imported.push(ref);
        if (made.clash) out.clashes.push(ref);
      } catch (err) {
        if (!(err instanceof BookingError)) throw err;
        out.skipped.push({ ref, reason: err.message });
      }
    }
    res.json(out);
  });
}

