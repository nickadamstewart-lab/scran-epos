// Table bookings: the one booking diary. The AI phone line (phone-agent.js), staff on the till's Phone screen
// (phone-admin.js) and the website's booking page at scran.cafe/book (book-api.js, once it is switched over)
// all book through here, so they share the same tables and can never double-book each other.
//
// The rules are the ones scran.cafe/book enforced on its own: identical tables (booking_tables of
// booking_table_seats each), a party takes the fewest tables that seat it (1-4 people one table, 5-6 two),
// a booking holds its tables for booking_duration_minutes, start times every booking_slot_minutes from opening
// until booking_last_minutes before close. Staff can close whole days or block times.
//
// Dates and times are Scran's local wall clock (Europe/London), as the phone and the till speak them.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { getSettings, londonDay, WEEKDAYS } from './db.js';
import { londonClock } from './phone.js';

export class BookingError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

// Booking hours when the till has no opening hours saved yet: what scran.cafe/book has always used.
export const DEFAULT_BOOKING_HOURS = '09:00-14:00';
export const BOOKING_STATUSES = ['confirmed', 'arrived', 'no_show', 'cancelled'];
export const BOOKING_SOURCES = ['online', 'ai_telephone', 'till'];

const COLUMNS = {
  ends_time: 'TEXT', table_ids: 'TEXT', guest_email: 'TEXT', allergy_notes: 'TEXT', slam_count: 'INTEGER NOT NULL DEFAULT 0',
  marketing_consent: 'INTEGER NOT NULL DEFAULT 0', cancel_token_hash: 'TEXT', idempotency_key: 'TEXT', cancelled_by: 'TEXT',
  created_by: 'TEXT', guest_text: 'TEXT',
};

export function initBookings(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, date TEXT NOT NULL, time TEXT NOT NULL,
      party_size INTEGER NOT NULL, purpose TEXT, customer_name TEXT NOT NULL, customer_phone TEXT NOT NULL,
      requirements TEXT, notes TEXT, status TEXT NOT NULL DEFAULT 'confirmed', -- confirmed | cancelled | arrived | no_show
      source TEXT NOT NULL DEFAULT 'ai_telephone', call_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date);
    CREATE TABLE IF NOT EXISTS booking_blocks (
      id INTEGER PRIMARY KEY, date TEXT NOT NULL, from_time TEXT NOT NULL, to_time TEXT NOT NULL,
      reason TEXT, created_by TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_booking_blocks_date ON booking_blocks(date);
  `);
  // Columns added after the phone line first shipped (the website's details, tables, cancel links)
  const have = new Set(db.prepare('PRAGMA table_info(bookings)').all().map((c) => c.name));
  for (const [col, type] of Object.entries(COLUMNS)) if (!have.has(col)) db.exec(`ALTER TABLE bookings ADD COLUMN ${col} ${type}`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_idem ON bookings(idempotency_key) WHERE idempotency_key IS NOT NULL');
  // Bookings made before tables were tracked: give them an end time so they still hold their place
  const s = getSettings(db);
  for (const b of db.prepare('SELECT id, time FROM bookings WHERE ends_time IS NULL').all()) {
    db.prepare('UPDATE bookings SET ends_time = ? WHERE id = ?').run(toHHMM(toMin(b.time) + s.booking_duration_minutes), b.id);
  }
}

// ---------- Small helpers ----------

export const toMin = (hhmm) => Number(String(hhmm).slice(0, 2)) * 60 + Number(String(hhmm).slice(3, 5));
export const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d ?? '')) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`));
export const isTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(t ?? ''));
export const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const weekday = (date) => WEEKDAYS[(new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7];
const clip = (v, n = 300) => (v == null ? null : String(v).trim().slice(0, n) || null);
const overlaps = (aFrom, aTo, bFrom, bTo) => aFrom < bTo && aTo > bFrom; // minutes, half-open

/** A London wall-clock date and time as a UTC ISO instant (what the website shows guests and puts in calendars). */
export function londonToUtc(date, time) {
  const guess = Date.parse(`${date}T${time}:00Z`);
  // London is UTC or UTC+1: find which offset gives back the wall clock asked for
  for (const off of [0, 60]) {
    const at = new Date(guess - off * 60000);
    const { time: t } = londonClock(at);
    if (t === time && londonDay(at) === date) return at.toISOString();
  }
  return new Date(guess).toISOString(); // a time that doesn't exist (clocks going forward): near enough
}

/** Hours bookings can be taken on a date: special hours win, then the weekly opening hours, else the default. */
export function bookingHoursOn(s, date) {
  if (date in (s.special_hours || {})) return s.special_hours[date] || 'closed';
  const h = s.opening_hours || {};
  if (!WEEKDAYS.some((d) => d in h)) return DEFAULT_BOOKING_HOURS;
  return h[weekday(date)] || 'closed';
}

/** Start times offered on a date, e.g. ['09:00', '09:30', ..., '13:00']. [] when closed. */
export function startTimes(s, date) {
  const h = bookingHoursOn(s, date);
  if (h === 'closed' || !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(h)) return [];
  const [from, to] = h.split('-').map(toMin);
  const out = [];
  for (let t = from; t <= to - s.booking_last_minutes; t += Math.max(5, s.booking_slot_minutes)) out.push(toHHMM(t));
  return out;
}

/** Tables a party needs: the fewest that seat everyone. */
export const tablesNeeded = (s, party) => Math.max(1, Math.ceil(party / Math.max(1, s.booking_table_seats)));

// ---------- Blocks and closed days ----------

export function blocksOn(db, date) {
  return db.prepare('SELECT * FROM booking_blocks WHERE date = ? ORDER BY from_time, id').all(date);
}

const blocked = (blocks, from, to) => blocks.some((b) => overlaps(from, to, toMin(b.from_time), b.to_time === '24:00' ? 1440 : toMin(b.to_time)));

/** Closed for bookings: no opening hours that day, or every start time is blocked. */
export function dayClosed(db, s, date) {
  const times = startTimes(s, date);
  if (!times.length) return true;
  const blocks = blocksOn(db, date);
  return blocks.length > 0 && times.every((t) => blocked(blocks, toMin(t), toMin(t) + s.booking_duration_minutes));
}

/** Days from today to the booking horizon that can't be booked. */
export function closedDates(db, now = new Date()) {
  const s = getSettings(db); const today = londonDay(now); const out = [];
  for (let i = 0; i <= s.booking_days_ahead; i++) { const d = addDays(today, i); if (dayClosed(db, s, d)) out.push(d); }
  return out;
}

export function addBlock(db, { date, from_time, to_time, reason, created_by }, now = new Date()) {
  if (!isDate(date)) throw new BookingError('invalid_date', 'Choose a date');
  const whole = !from_time && !to_time;
  const from = whole ? '00:00' : from_time; const to = whole ? '24:00' : to_time;
  if (!isTime(from) || !(isTime(to) || to === '24:00') || toMin(from) >= (to === '24:00' ? 1440 : toMin(to))) throw new BookingError('invalid_time', 'Block from an earlier time to a later one');
  const { lastInsertRowid } = db.prepare('INSERT INTO booking_blocks (date, from_time, to_time, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(date, from, to, clip(reason, 200), clip(created_by, 60), now.toISOString());
  return db.prepare('SELECT * FROM booking_blocks WHERE id = ?').get(Number(lastInsertRowid));
}

export function removeBlock(db, id) {
  const b = db.prepare('SELECT * FROM booking_blocks WHERE id = ?').get(Number(id));
  if (!b) throw new BookingError('not_found', 'No such block', 404);
  db.prepare('DELETE FROM booking_blocks WHERE id = ?').run(b.id);
  return b;
}

// ---------- Availability ----------

const LIVE = "status IN ('confirmed', 'arrived')";

/** Table numbers (1..booking_tables) free for the whole of [from, to) minutes on a date. */
function freeTables(db, s, date, from, to, ignoreId = null) {
  const taken = new Set();
  for (const b of db.prepare(`SELECT id, time, ends_time, party_size, table_ids FROM bookings WHERE date = ? AND ${LIVE}`).all(date)) {
    if (b.id === ignoreId || !overlaps(from, to, toMin(b.time), toMin(b.ends_time || toHHMM(toMin(b.time) + s.booking_duration_minutes)))) continue;
    const ids = parseIds(b.table_ids);
    if (ids.length) ids.forEach((t) => taken.add(t));
    else { // no tables recorded: take the lowest free ones it would have had
      let need = tablesNeeded(s, b.party_size);
      for (let t = 1; t <= s.booking_tables && need > 0; t++) if (!taken.has(t)) { taken.add(t); need--; }
    }
  }
  const free = [];
  for (let t = 1; t <= s.booking_tables; t++) if (!taken.has(t)) free.push(t);
  return free;
}
const parseIds = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map(Number).filter(Number.isInteger) : []; } catch { return []; } };

/**
 * Every start time on a date: how many tables are free, and whether this party fits.
 * Times already gone are unavailable (staff may still seat someone in a slot that has started but not ended).
 */
export function slotsOn(db, date, party, { now = new Date(), ignoreId = null, staff = false } = {}) {
  const s = getSettings(db);
  const times = startTimes(s, date);
  const blocks = blocksOn(db, date);
  const today = londonDay(now); const nowMin = toMin(londonClock(now).time);
  const need = tablesNeeded(s, party);
  return times.map((time) => {
    const from = toMin(time); const to = from + s.booking_duration_minutes;
    const gone = date < today || (date === today && (staff ? to <= nowMin : from <= nowMin));
    const tablesFree = gone || blocked(blocks, from, to) ? 0 : freeTables(db, s, date, from, to, ignoreId).length;
    return { time, tables_free: tablesFree, available: tablesFree >= need };
  });
}

// ---------- References and cancel links ----------

// Excludes 0/O/1/I/L: ambiguous read aloud or typed from a text. Same shape as scran.cafe/book always used.
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newRef(db) {
  for (;;) {
    const ref = 'SCRAN-' + Array.from(randomBytes(6), (b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('');
    if (!db.prepare('SELECT 1 FROM bookings WHERE ref = ?').get(ref)) return ref;
  }
}
/** How people say a reference ("scran 7f3k9q", "SCR-AB12") turned back into the stored form. */
export function normaliseRef(v) {
  const r = String(v ?? '').toUpperCase().replace(/[\s.]/g, '');
  if (/^SCRAN-?[A-Z0-9]{6}$/.test(r)) return `SCRAN-${r.replace(/^SCRAN-?/, '')}`;
  if (/^SCR-?[A-Z0-9]{4}$/.test(r)) return `SCR-${r.replace(/^SCR-?/, '')}`;
  return r;
}
export const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');
function tokenMatches(token, hash) {
  if (!token || !hash) return false;
  const a = Buffer.from(hashToken(token), 'hex'); const b = Buffer.from(String(hash), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- Making and changing bookings ----------

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** Checks every booking passes, wherever it came from. staff: the till may book bigger parties and slots that have started. */
export function checkRequest(db, { date, time, party }, { now = new Date(), staff = false } = {}) {
  const s = getSettings(db);
  if (!isDate(date)) throw new BookingError('invalid_date', 'Choose a date.');
  if (!isTime(time)) throw new BookingError('invalid_time', 'Choose a time.');
  if (!Number.isInteger(party) || party < 1) throw new BookingError('invalid_party_size', 'How many people, including children?');
  const today = londonDay(now);
  if (date < today) throw new BookingError('date_in_past', 'That date has already passed.');
  if (!staff && daysBetween(today, date) > s.booking_days_ahead) throw new BookingError('too_far_ahead', `Bookings only open ${s.booking_days_ahead} days ahead.`);
  const maxParty = staff ? s.booking_tables * s.booking_table_seats : s.booking_max_party;
  if (party > maxParty) throw new BookingError('party_too_large', staff ? `That's more people than all the tables seat (${maxParty}).` : `Bookings over ${s.booking_max_party} people need a member of staff.`);
  if (dayClosed(db, s, date)) throw new BookingError('closed', "We're closed for bookings that day.");
  if (!startTimes(s, date).includes(time)) throw new BookingError('invalid_time', 'Choose one of the bookable times.');
  return s;
}

const free_count = (b) => parseIds(b.table_ids).length;
const rowById = (db, id) => db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(id));

/**
 * Make a booking. Checks and takes the tables in one transaction, so two people can't get the same table.
 * input: date, time, party_size, customer_name, customer_phone, and optionally customer_email, requirements
 * (allergies and access needs), notes, slam_count, marketing_consent, purpose, source, call_id, created_by,
 * idempotency_key (a retry with the same key gets the first booking back, replay: true), ref and
 * cancel_token_hash (only when copying existing bookings over from the website).
 * Returns { booking, cancel_token, replay }. The cancel token is only ever returned here, never stored.
 */
export function createBooking(db, input, { now = new Date(), staff = false, copying = false, broadcast = () => {} } = {}) {
  const party = Number(input.party_size);
  if (input.idempotency_key) {
    const prior = db.prepare('SELECT * FROM bookings WHERE idempotency_key = ?').get(String(input.idempotency_key));
    if (prior) return { booking: prior, cancel_token: null, replay: true };
  }
  const name = clip(input.customer_name, 120);
  if (!name) throw new BookingError('name_required', 'The booking needs a name.');
  // copying: a booking the website already confirmed, moved over at switch-over. It keeps its place even if the
  // till's hours or blocks now say otherwise; if its tables have gone too it is kept without tables (clash: true).
  const s = copying ? getSettings(db) : checkRequest(db, { date: input.date, time: input.time, party }, { now, staff });
  if (copying && (!isDate(input.date) || !isTime(input.time) || !Number.isInteger(party) || party < 1)) throw new BookingError('invalid', 'Bad date, time or party size.');
  const source = BOOKING_SOURCES.includes(input.source) ? input.source : 'till';
  const token = input.cancel_token_hash ? null : randomBytes(32).toString('base64url');
  const from = toMin(input.time); const to = from + s.booking_duration_minutes;
  const booking = tx(db, () => {
    const slot = slotsOn(db, input.date, party, { now, staff }).find((x) => x.time === input.time);
    const free = freeTables(db, s, input.date, from, to);
    const need = tablesNeeded(s, party);
    if (!copying && (!slot?.available || free.length < need)) throw new BookingError('slot_unavailable', 'That time is no longer available.', 409);
    const ts = now.toISOString();
    const { lastInsertRowid } = db.prepare(`INSERT INTO bookings (ref, date, time, ends_time, party_size, table_ids, purpose, customer_name, customer_phone,
        guest_email, requirements, allergy_notes, notes, slam_count, marketing_consent, cancel_token_hash, idempotency_key, source, call_id, created_by,
        status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`).run(
      input.ref ? normaliseRef(input.ref) : newRef(db), input.date, input.time, toHHMM(to), party, JSON.stringify(free.slice(0, need)),
      clip(input.purpose, 30) || (Number(input.slam_count) > 0 ? 'scran_slam' : 'general_visit'), name, clip(input.customer_phone, 30) || '',
      clip(input.customer_email, 200), clip(input.requirements, 500), clip(input.allergy_notes, 500), clip(input.notes, 500),
      Math.max(0, Math.min(party, Number(input.slam_count) || 0)), input.marketing_consent ? 1 : 0,
      input.cancel_token_hash ? String(input.cancel_token_hash) : hashToken(token), clip(input.idempotency_key, 100), source,
      clip(input.call_id, 100), clip(input.created_by, 60), input.created_at || ts, ts);
    return rowById(db, lastInsertRowid);
  });
  broadcast('bookings.updated', { date: booking.date });
  if (copying) return { booking, cancel_token: null, replay: false, clash: free_count(booking) < tablesNeeded(s, party) };
  if (source === 'online') broadcast('booking.alert', { kind: 'new', booking: alertView(booking) });
  return { booking, cancel_token: token, replay: false };
}

/** Move a booking, or change its party size or notes. Keeps its tables if they still fit, else finds new ones. */
export function changeBooking(db, id, change, { now = new Date(), staff = false, broadcast = () => {} } = {}) {
  const b = rowById(db, id);
  if (!b) throw new BookingError('not_found', 'No such booking.', 404);
  if (b.status === 'cancelled') throw new BookingError('booking_cancelled', 'That booking has been cancelled.');
  const date = change.date ?? b.date; const time = change.time ?? b.time;
  const party = change.party_size != null ? Number(change.party_size) : b.party_size;
  const s = checkRequest(db, { date, time, party }, { now, staff });
  const from = toMin(time); const to = from + s.booking_duration_minutes;
  const updated = tx(db, () => {
    const free = freeTables(db, s, date, from, to, b.id);
    const need = tablesNeeded(s, party);
    const blockedNow = blocked(blocksOn(db, date), from, to);
    if (blockedNow || free.length < need) throw new BookingError('slot_unavailable', "That change won't fit. The booking is unchanged.", 409);
    const keep = parseIds(b.table_ids).filter((t) => free.includes(t));
    const tables = [...keep, ...free.filter((t) => !keep.includes(t))].slice(0, need);
    db.prepare(`UPDATE bookings SET date = ?, time = ?, ends_time = ?, party_size = ?, table_ids = ?, requirements = ?, notes = ?, updated_at = ? WHERE id = ?`)
      .run(date, time, toHHMM(to), party, JSON.stringify(tables),
        change.requirements !== undefined ? clip(change.requirements, 500) : b.requirements,
        change.notes !== undefined ? clip(change.notes, 500) : b.notes, now.toISOString(), b.id);
    return rowById(db, b.id);
  });
  broadcast('bookings.updated', { date: updated.date });
  if (b.date !== updated.date) broadcast('bookings.updated', { date: b.date });
  return updated;
}

/** Mark a booking arrived, no show, cancelled, or back to confirmed. Putting a cancelled one back needs its tables free. */
export function setBookingStatus(db, id, status, { by = 'staff', now = new Date(), note = null, broadcast = () => {} } = {}) {
  const b = rowById(db, id);
  if (!b) throw new BookingError('not_found', 'No such booking.', 404);
  if (!BOOKING_STATUSES.includes(status)) throw new BookingError('invalid_status', 'Status must be confirmed, arrived, no_show or cancelled.');
  if (b.status === status) return { booking: b, changed: false };
  if (b.status === 'cancelled') { // un-cancelling: the tables may have gone
    const s = getSettings(db);
    const free = freeTables(db, s, b.date, toMin(b.time), toMin(b.ends_time), b.id);
    const mine = parseIds(b.table_ids);
    const need = tablesNeeded(s, b.party_size);
    const tables = mine.length && mine.every((t) => free.includes(t)) ? mine : free.slice(0, need);
    if (tables.length < need) throw new BookingError('slot_unavailable', 'Those tables have been booked since. Make a new booking instead.', 409);
    db.prepare('UPDATE bookings SET table_ids = ? WHERE id = ?').run(JSON.stringify(tables), b.id);
  }
  const notes = note ? [b.notes, note].filter(Boolean).join('. ') : b.notes;
  db.prepare('UPDATE bookings SET status = ?, cancelled_by = ?, notes = ?, updated_at = ? WHERE id = ?')
    .run(status, status === 'cancelled' ? by : null, notes, now.toISOString(), b.id);
  const updated = rowById(db, b.id);
  broadcast('bookings.updated', { date: b.date });
  if (status === 'cancelled' && by === 'guest') broadcast('booking.alert', { kind: 'cancelled', booking: alertView(updated) });
  return { booking: updated, changed: true };
}

/** A guest cancelling from the link in their text. Wrong reference or token both say not_found. */
export function cancelByLink(db, ref, token, { now = new Date(), broadcast = () => {} } = {}) {
  const b = db.prepare('SELECT * FROM bookings WHERE ref = ?').get(normaliseRef(ref));
  if (!b || !tokenMatches(token, b.cancel_token_hash)) return { outcome: 'not_found' };
  if (b.status !== 'confirmed') return { outcome: 'already_cancelled', booking: b };
  return { outcome: 'cancelled', booking: setBookingStatus(db, b.id, 'cancelled', { by: 'guest', now, broadcast }).booking };
}

export function bookingsOn(db, date) {
  return db.prepare('SELECT * FROM bookings WHERE date = ? ORDER BY time, id').all(date).map(staffView);
}

/** What the till shows: the booking with its table numbers as a list, never the cancel-link hash. */
export function staffView(b) {
  if (!b) return b;
  const { cancel_token_hash, idempotency_key, ...rest } = b; // eslint-disable-line no-unused-vars
  return { ...rest, tables: parseIds(b.table_ids) };
}
const alertView = (b) => ({ id: b.id, ref: b.ref, date: b.date, time: b.time, party_size: b.party_size, customer_name: b.customer_name,
  allergy_notes: b.allergy_notes, requirements: b.requirements, source: b.source });

/** A booking in the shape scran.cafe/book has always used (lib/booking/booking-types.ts there). */
export function websiteView(b) {
  const status = b.status === 'cancelled' ? (b.cancelled_by === 'guest' ? 'cancelled_by_guest' : 'cancelled_by_staff')
    : b.status === 'arrived' ? 'completed' : b.status;
  return {
    id: b.id, publicReference: b.ref, status, guestName: b.customer_name, guestEmail: b.guest_email || '', guestPhone: b.customer_phone || '',
    partySize: b.party_size, startsAt: londonToUtc(b.date, b.time), endsAt: londonToUtc(b.date, b.ends_time),
    notes: b.notes, allergyNotes: b.allergy_notes || b.requirements || null, slamCount: b.slam_count || 0,
    marketingConsent: !!b.marketing_consent, cancellationTokenHash: '', idempotencyKey: null,
    source: b.source === 'online' ? 'online' : 'staff', createdBy: b.created_by, createdAt: b.created_at, updatedAt: b.updated_at,
  };
}
