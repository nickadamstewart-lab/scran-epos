import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, updateSettings } from '../server/db.js';
import { createApp } from '../server/app.js';
import { initPhone } from '../server/phone.js';
import { initPhoneAgent, runPhoneFunction } from '../server/phone-agent.js';
import { initBookings, createBooking, changeBooking, setBookingStatus, cancelByLink, slotsOn, closedDates, addBlock, startTimes,
  londonToUtc, normaliseRef, hashToken, websiteView, DEFAULT_BOOKING_HOURS, BookingError } from '../server/bookings.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const NOW = new Date('2026-12-09T11:00:00Z'); // Wednesday 11:00 in London
const KEY = 'test-booking-key';
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); initPhone(db); initPhoneAgent(db); initBookings(db); return db; }
const guest = (over = {}) => ({ date: '2026-12-10', time: '12:00', party_size: 2, customer_name: 'Sue Smith', customer_phone: '+447700900111', source: 'online', ...over });

async function call(app, path, { key = KEY, method = 'GET', body } = {}) {
  const server = app.listen(0);
  try {
    const headers = { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  } finally { server.close(); }
}
const appFor = (db, events = []) => createApp(db, (t, d) => events.push([t, d]), undefined, { book: { apiKey: KEY, now: () => NOW } });

test('with no opening hours saved, bookings use the hours scran.cafe/book always had', () => {
  const db = fresh();
  assert.equal(DEFAULT_BOOKING_HOURS, '09:00-14:00');
  const times = startTimes({ ...JSON.parse('{}'), opening_hours: {}, special_hours: {}, booking_last_minutes: 60, booking_slot_minutes: 30 }, '2026-12-10');
  assert.deepEqual(times, ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00']);
  // Opening hours on the till win, special days win over those
  updateSettings(db, { opening_hours: { mon: '08:00-15:00', tue: '08:00-15:00', wed: '08:00-15:00', thu: '08:00-15:00', fri: '08:00-15:00', sat: '09:00-14:00', sun: '' },
    special_hours: { '2026-12-24': '09:00-12:00' } });
  assert.equal(slotsOn(db, '2026-12-10', 2, { now: NOW }).at(-1).time, '14:00');
  assert.equal(slotsOn(db, '2026-12-24', 2, { now: NOW }).at(-1).time, '11:00');
  assert.deepEqual(slotsOn(db, '2026-12-13', 2, { now: NOW }), []); // Sunday
});

test('tables: 1-4 people take one table, 5-6 take two, and nobody can have a table twice', () => {
  const db = fresh();
  updateSettings(db, { booking_tables: 3 });
  const a = createBooking(db, guest({ party_size: 6 }), { now: NOW }).booking;
  assert.deepEqual(JSON.parse(a.table_ids), [1, 2]);
  assert.match(a.ref, /^SCRAN-[A-HJ-KM-NP-Z2-9]{6}$/);
  assert.equal(a.ends_time, '13:00');
  const b = createBooking(db, guest({ time: '12:30', customer_name: 'Bob' }), { now: NOW }).booking;
  assert.deepEqual(JSON.parse(b.table_ids), [3]);
  assert.throws(() => createBooking(db, guest({ time: '12:30', customer_name: 'Al' }), { now: NOW }), (e) => e.code === 'slot_unavailable');
  // 13:00 frees tables 1 and 2; 13:30 frees table 3 as well
  assert.equal(slotsOn(db, '2026-12-10', 6, { now: NOW }).find((s) => s.time === '13:00').available, true);
  assert.equal(slotsOn(db, '2026-12-10', 2, { now: NOW }).find((s) => s.time === '12:30').tables_free, 0);
  // Over 6 needs staff; staff can book up to every seat
  assert.throws(() => createBooking(db, guest({ party_size: 7, time: '09:00' }), { now: NOW }), (e) => e.code === 'party_too_large');
  assert.equal(JSON.parse(createBooking(db, guest({ party_size: 9, time: '09:00', source: 'till' }), { now: NOW, staff: true }).booking.table_ids).length, 3);
});

test('a retried website booking with the same key gets the first one back', () => {
  const db = fresh();
  const first = createBooking(db, guest({ idempotency_key: 'k-1' }), { now: NOW });
  const again = createBooking(db, guest({ idempotency_key: 'k-1' }), { now: NOW });
  assert.equal(again.replay, true); assert.equal(again.booking.id, first.booking.id); assert.equal(again.cancel_token, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 1);
});

test('times already gone, closed days and blocked times', () => {
  const db = fresh();
  // Today at 11:00: 11:00 has started so guests can't have it; staff can seat a walk-in in it
  assert.equal(slotsOn(db, '2026-12-09', 2, { now: NOW }).find((s) => s.time === '11:00').available, false);
  assert.equal(slotsOn(db, '2026-12-09', 2, { now: NOW, staff: true }).find((s) => s.time === '11:00').available, true);
  addBlock(db, { date: '2026-12-10', from_time: '12:00', to_time: '13:00', reason: 'private party' }, NOW);
  const day = slotsOn(db, '2026-12-10', 2, { now: NOW });
  assert.deepEqual(day.filter((s) => !s.available).map((s) => s.time), ['11:30', '12:00', '12:30']); // 11:30 runs into 12:00
  assert.throws(() => createBooking(db, guest({ time: '12:00' }), { now: NOW }), (e) => e.code === 'slot_unavailable');
  // A whole day closed shows in the closed dates and refuses bookings, even from staff
  addBlock(db, { date: '2026-12-11', reason: 'staff training' }, NOW);
  assert.ok(closedDates(db, NOW).includes('2026-12-11'));
  assert.throws(() => createBooking(db, guest({ date: '2026-12-11' }), { now: NOW, staff: true }), (e) => e.code === 'closed');
  assert.throws(() => addBlock(db, { date: '2026-12-12', from_time: '13:00', to_time: '12:00' }, NOW), BookingError);
});

test('moving a booking keeps its tables if it can; cancelling frees them; undoing a cancel needs them free', () => {
  const db = fresh();
  updateSettings(db, { booking_tables: 2 });
  const a = createBooking(db, guest({ time: '10:00' }), { now: NOW }).booking;
  const moved = changeBooking(db, a.id, { time: '10:30', party_size: 3 }, { now: NOW });
  assert.equal(moved.time, '10:30'); assert.deepEqual(JSON.parse(moved.table_ids), [1]); assert.equal(moved.ends_time, '11:30');
  createBooking(db, guest({ time: '10:30', customer_name: 'Bob' }), { now: NOW });
  assert.throws(() => changeBooking(db, a.id, { party_size: 5 }, { now: NOW }), (e) => e.code === 'slot_unavailable');
  setBookingStatus(db, a.id, 'cancelled', { by: 'staff', now: NOW });
  createBooking(db, guest({ time: '10:30', customer_name: 'Cat' }), { now: NOW });
  assert.throws(() => setBookingStatus(db, a.id, 'confirmed', { now: NOW }), (e) => e.code === 'slot_unavailable');
});

test('the cancel link: right token cancels once, wrong token looks like no booking', () => {
  const db = fresh(); const events = [];
  const { booking, cancel_token } = createBooking(db, guest(), { now: NOW });
  assert.ok(cancel_token.length > 30);
  assert.equal(booking.cancel_token_hash, hashToken(cancel_token));
  assert.equal(cancelByLink(db, booking.ref, 'wrong', { now: NOW }).outcome, 'not_found');
  assert.equal(cancelByLink(db, 'SCRAN-AAAAAA', cancel_token, { now: NOW }).outcome, 'not_found');
  const r = cancelByLink(db, booking.ref.toLowerCase(), cancel_token, { now: NOW, broadcast: (t, d) => events.push([t, d]) });
  assert.equal(r.outcome, 'cancelled'); assert.equal(r.booking.cancelled_by, 'guest');
  assert.equal(cancelByLink(db, booking.ref, cancel_token, { now: NOW }).outcome, 'already_cancelled');
  assert.deepEqual(events.find(([t]) => t === 'booking.alert')[1].kind, 'cancelled');
});

test('website view: London times as UTC instants, statuses in the website\'s words', () => {
  assert.equal(londonToUtc('2026-12-10', '12:00'), '2026-12-10T12:00:00.000Z');
  assert.equal(londonToUtc('2026-07-01', '12:00'), '2026-07-01T11:00:00.000Z'); // BST
  assert.equal(normaliseRef('scran 7f3k9q'), 'SCRAN-7F3K9Q');
  const db = fresh();
  const { booking } = createBooking(db, guest({ allergy_notes: 'nuts', slam_count: 1, customer_email: 'sue@example.com' }), { now: NOW });
  const w = websiteView(booking);
  assert.equal(w.publicReference, booking.ref); assert.equal(w.startsAt, '2026-12-10T12:00:00.000Z'); assert.equal(w.endsAt, '2026-12-10T13:00:00.000Z');
  assert.equal(w.allergyNotes, 'nuts'); assert.equal(w.slamCount, 1); assert.equal(w.status, 'confirmed'); assert.equal(w.source, 'online');
  assert.equal(w.cancellationTokenHash, '');
  assert.equal(websiteView(setBookingStatus(db, booking.id, 'cancelled', { by: 'staff', now: NOW }).booking).status, 'cancelled_by_staff');
});

test('phone, till and website share one diary', () => {
  const db = fresh();
  updateSettings(db, { booking_tables: 1, phone_sandbox: false });
  createBooking(db, guest({ time: '10:00' }), { now: NOW }); // from the website
  const ctx = { callId: 'c1', callerPhone: '+447700900999', now: NOW, broadcast: () => {} };
  const a = runPhoneFunction(db, 'check_table_availability', { requested_date: '2026-12-10', requested_time: '10:00', party_size: 2 }, ctx);
  assert.equal(a.requested_time_available, false);
  assert.ok(!a.available_slots.some((s) => s.time === '10:00' || s.time === '09:30'));
  // A web booking can be found and cancelled on the phone by its reference
  const ref = db.prepare('SELECT ref FROM bookings').get().ref;
  const f = runPhoneFunction(db, 'get_table_booking', { booking_reference: ref.replace('-', ' ').toLowerCase(), customer_name: 'Sue', customer_phone: null, booking_date: null }, ctx);
  assert.equal(f.verified, true);
});

test('website API: needs the key, then availability, booking, the cancel link and closed dates', async () => {
  const db = fresh(); const events = [];
  const off = createApp(db, undefined, undefined, { book: { apiKey: '' } });
  assert.equal((await call(off, '/api/book/closed-dates')).status, 503);
  const app = appFor(db, events);
  assert.equal((await call(app, '/api/book/closed-dates', { key: 'wrong' })).status, 401);
  assert.equal((await call(app, '/api/book/closed-dates', { key: null })).status, 401);

  const av = await call(app, '/api/book/availability?date=2026-12-10&partySize=2');
  assert.equal(av.status, 200); assert.equal(av.body.closed, false);
  assert.deepEqual(av.body.slots[0], { date: '2026-12-10', time: '09:00', startsAtUtc: '2026-12-10T09:00:00.000Z', endsAtUtc: '2026-12-10T10:00:00.000Z', available: true, tablesFree: 7 });
  assert.equal((await call(app, '/api/book/availability?date=2026-12-01&partySize=2')).status, 400);

  const body = { guestName: 'Sue Smith', guestEmail: 'sue@example.com', guestPhone: '+447700900111', partySize: 5, date: '2026-12-10', time: '12:00',
    notes: '', allergyNotes: 'coeliac', slamCount: 2, marketingConsent: true, idempotencyKey: '7b6f6c1e-8a51-4f7e-9b4a-2f3c1d5e6a70' };
  const made = await call(app, '/api/book/bookings', { method: 'POST', body });
  assert.equal(made.status, 201);
  assert.match(made.body.booking.publicReference, /^SCRAN-/); assert.equal(made.body.booking.partySize, 5);
  assert.ok(made.body.cancellationToken);
  const row = db.prepare('SELECT * FROM bookings').get();
  assert.equal(row.source, 'online'); assert.equal(row.allergy_notes, 'coeliac'); assert.equal(row.purpose, 'scran_slam'); assert.deepEqual(JSON.parse(row.table_ids), [1, 2]);
  assert.ok(events.some(([t, d]) => t === 'booking.alert' && d.kind === 'new' && d.booking.allergy_notes === 'coeliac'));
  const replay = await call(app, '/api/book/bookings', { method: 'POST', body });
  assert.equal(replay.status, 200); assert.equal(replay.body.booking.id, made.body.booking.id);

  // Fill the rest of 12:00, then the next guest gets the website's SLOT_UNAVAILABLE
  updateSettings(db, { booking_tables: 2 });
  const full = await call(app, '/api/book/bookings', { method: 'POST', body: { ...body, partySize: 2, idempotencyKey: undefined } });
  assert.equal(full.status, 409); assert.equal(full.body.code, 'SLOT_UNAVAILABLE');

  assert.equal((await call(app, '/api/book/bookings/' + made.body.booking.publicReference + '/guest-text', { method: 'POST', body: { status: 'failed', error: 'no provider' } })).status, 200);
  assert.equal(db.prepare('SELECT guest_text FROM bookings').get().guest_text, 'confirmation text failed: no provider');

  const bad = await call(app, '/api/book/cancel', { method: 'POST', body: { reference: made.body.booking.publicReference, token: 'nope' } });
  assert.equal(bad.status, 404);
  const cancel = await call(app, '/api/book/cancel', { method: 'POST', body: { reference: made.body.booking.publicReference, token: made.body.cancellationToken } });
  assert.equal(cancel.body.outcome, 'cancelled'); assert.equal(cancel.body.booking.status, 'cancelled_by_guest');

  addBlock(db, { date: '2026-12-12' }, NOW);
  assert.ok((await call(app, '/api/book/closed-dates')).body.closedDates.includes('2026-12-12'));
  assert.equal((await call(app, '/api/book/availability?date=2026-12-12&partySize=2')).body.closed, true);
  assert.equal((await call(app, '/api/book/rules')).body.maxPartySize, 6);
});

test('switch-over: website bookings copy in with their references and cancel links, once', async () => {
  const db = fresh();
  updateSettings(db, { booking_tables: 1 });
  const app = appFor(db);
  const token = 'guest-cancel-token';
  const row = (over) => ({ public_reference: 'SCRAN-ABCDEF', status: 'confirmed', guest_name: 'Sue', guest_email: 'sue@example.com', guest_phone: '+447700900111',
    party_size: 2, starts_at: '2026-12-10T12:00:00.000Z', ends_at: '2026-12-10T13:00:00.000Z', notes: null, allergy_notes: 'nuts', slam_count: 0,
    marketing_consent: 1, cancellation_token_hash: hashToken(token), source: 'online', created_by: null, created_at: '2026-12-01T10:00:00.000Z', ...over });
  const r = await call(app, '/api/book/import', { method: 'POST', body: { bookings: [
    row(), row({ public_reference: 'SCRAN-GHJKMN', guest_name: 'Bob' }), // same table, same time: kept, flagged as a clash
    row({ public_reference: 'SCRAN-PQRSTU', status: 'cancelled_by_guest' }), row({ public_reference: 'SCRAN-VWXYZ2', starts_at: '2026-12-01T12:00:00.000Z' }),
  ] } });
  assert.deepEqual(r.body.imported, ['SCRAN-ABCDEF', 'SCRAN-GHJKMN']);
  assert.deepEqual(r.body.clashes, ['SCRAN-GHJKMN']);
  assert.deepEqual(r.body.skipped.map((s) => s.reason), ['status cancelled_by_guest', 'in the past']);
  const again = await call(app, '/api/book/import', { method: 'POST', body: { bookings: [row()] } });
  assert.deepEqual(again.body.skipped, [{ ref: 'SCRAN-ABCDEF', reason: 'already on the till' }]);
  // The guest's old cancel link still works
  const c = await call(app, '/api/book/cancel', { method: 'POST', body: { reference: 'SCRAN-ABCDEF', token } });
  assert.equal(c.body.outcome, 'cancelled');
});

test('till Phone screen: staff book, block times and close days on the same diary', async () => {
  const db = fresh();
  const app = createApp(db, undefined, undefined, { phone: { now: () => NOW }, book: { apiKey: KEY, now: () => NOW } });
  const add = await call(app, '/api/phone-admin/bookings', { method: 'POST', key: null, body: { date: '2026-12-10', time: '12:00', party_size: 8, customer_name: 'Big table' } });
  assert.equal(add.status, 200); assert.deepEqual(add.body.tables, [1, 2]); assert.equal(add.body.source, 'till'); assert.equal(add.body.cancel_token_hash, undefined);
  const day = await call(app, '/api/phone-admin/bookings?date=2026-12-10', { key: null });
  assert.equal(day.body.bookings.length, 1); assert.equal(day.body.slots.find((s) => s.time === '12:00').tables_free, 5);
  const blk = await call(app, '/api/phone-admin/blocks', { method: 'POST', key: null, body: { date: '2026-12-10', from_time: '11:30', to_time: '13:00', reason: 'party' } });
  assert.equal(blk.status, 200); assert.equal(blk.body.bookings_in_place, 1);
  assert.equal((await call(app, '/api/phone-admin/bookings?date=2026-12-10', { key: null })).body.blocks.length, 1);
  assert.equal((await call(app, `/api/phone-admin/blocks/${blk.body.block.id}`, { method: 'DELETE', key: null })).status, 200);
  const moved = await call(app, `/api/phone-admin/bookings/${add.body.id}`, { method: 'PATCH', key: null, body: { time: '13:00' } });
  assert.equal(moved.body.time, '13:00');
  const bad = await call(app, '/api/phone-admin/bookings', { method: 'POST', key: null, body: { date: '2026-12-10', time: '12:15', party_size: 2, customer_name: 'X' } });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /bookable times/);
});
