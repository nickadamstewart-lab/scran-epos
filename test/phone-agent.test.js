import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { openDb, importMenu, getMenu, updateSettings, getSettings } from '../server/db.js';
import { initPhone } from '../server/phone.js';
import { initPhoneAgent, runPhoneFunction, PHONE_FUNCTION_NAMES, hoursOn, phoneDashboard } from '../server/phone-agent.js';
import { createPhoneBridge, verifyWebhook, callerFrom, sessionConfig, PHONE_FUNCTIONS } from '../server/phone-bridge.js';
import { createApp } from '../server/app.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const HOURS = { mon: '08:00-15:00', tue: '08:00-15:00', wed: '08:00-15:00', thu: '08:00-15:00', fri: '08:00-15:00', sat: '08:00-14:00', sun: '' };
// Wednesday 9 Dec 2026, 11:00 in London
const NOW = new Date('2026-12-09T11:00:00Z');

function fresh({ live = true } = {}) {
  const db = openDb(':memory:'); importMenu(db, seed); initPhone(db); initPhoneAgent(db);
  updateSettings(db, { phone_orders_enabled: true, phone_sandbox: !live, opening_hours: HOURS });
  return db;
}
const events = [];
const ctx = (extra = {}) => ({ callId: 'call_1', callerPhone: '+447700900123', now: NOW, broadcast: (t, d) => events.push([t, d]), ...extra });
const run = (db, name, args, extra) => runPhoneFunction(db, name, args, ctx(extra));
const bacon = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Bacon Sandwich');
const baconItem = (db, qty = 2) => {
  const b = bacon(db);
  const id = (g, m) => String(b.modifier_groups.find((x) => x.name === g).modifiers.find((x) => x.name === m).id);
  return { product_id: String(b.id), variation_id: null, quantity: qty, special_instructions: null,
    modifiers: [{ modifier_id: id('What type of bread would you like?', 'Regular Breadcake'), quantity: 1 }, { modifier_id: id('Would you like Lurpack butter?', 'Butter'), quantity: 1 }] };
};
const order = (db, basket, extra = {}) => ({ basket_reference: basket.basket_reference, customer_name: 'John', customer_phone: null, order_type: 'collection',
  delivery_address: null, scheduled_slot_id: null, payment_method: 'card_on_collection', confirmed_total_pence: basket.total_pence, order_notes: null, customer_confirmed: true, ...extra });

test('every one of the 20 functions the agent was given has a handler', () => {
  assert.equal(PHONE_FUNCTIONS.length, 20);
  assert.deepEqual(PHONE_FUNCTIONS.map((f) => f.name).sort(), [...PHONE_FUNCTION_NAMES].sort());
  const db = fresh();
  assert.equal(run(db, 'make_tea', {}).error, 'unknown_function');
});

test('menu uses string ids and shows choices', () => {
  const m = run(fresh(), 'get_menu', {});
  const b = m.categories.flatMap((c) => c.products).find((p) => p.name === 'Bacon Sandwich');
  assert.equal(typeof b.product_id, 'string');
  assert.equal(m.choice_groups[b.choice_group_ids[0]].required, true, 'bread is a required choice');
  assert.ok(m.choice_groups[b.choice_group_ids[0]].modifiers.length > 1);
  assert.ok(JSON.stringify(m).length < 30000, 'kept short so the backend model reads it quickly');
  assert.equal(b.price_pence, 395);
});

test('calculate order: asks for missing choices, then gives a basket reference', () => {
  const db = fresh();
  const bare = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [{ product_id: String(bacon(db).id), variation_id: null, quantity: 1, modifiers: [], special_instructions: null }] });
  assert.equal(bare.valid, false); assert.equal(bare.basket_reference, null);
  assert.equal(bare.errors[0].code, 'choice_required'); assert.ok(bare.errors[0].options.length > 1);
  const ok = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db)] });
  assert.equal(ok.valid, true); assert.equal(ok.total_pence, 790); assert.match(ok.basket_reference, /^basket_/);
  assert.equal(ok.items[0].line_total_pence, 790);
  // Optional choices nobody has picked yet (butter, sauce, extras) come back to be asked
  const asks = ok.still_to_ask.map((q) => q.question);
  assert.ok(asks.some((q) => /sauce/i.test(q)) && asks.some((q) => /add anything/i.test(q)), JSON.stringify(asks));
  assert.ok(!asks.some((q) => /butter/i.test(q)), 'butter was already chosen');
  assert.match(ok.still_to_ask_note, /one at a time/);
});

test('create order: needs confirmation and the agreed total, never doubles up, and goes to the kitchen', () => {
  const db = fresh(); events.length = 0;
  const basket = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db)] });
  assert.equal(run(db, 'create_order', order(db, basket, { customer_confirmed: false })).error, 'not_confirmed');
  const wrong = run(db, 'create_order', order(db, basket, { confirmed_total_pence: 500 }));
  assert.equal(wrong.error, 'price_changed'); assert.equal(wrong.total_pence, 790);
  const r = run(db, 'create_order', order(db, basket));
  assert.equal(r.success, true); assert.equal(r.order_number, '1'); assert.equal(r.payment_status, 'unpaid'); assert.equal(r.duplicate_order, false);
  assert.equal(run(db, 'create_order', order(db, basket)).duplicate_order, true);
  const rows = db.prepare('SELECT * FROM orders').all();
  assert.equal(rows.length, 1); assert.equal(rows[0].source, 'ai_telephone'); assert.equal(rows[0].customer_phone, '+447700900123');
  assert.match(rows[0].notes, /PHONE ORDER, not paid yet \(card on collection\)/);
  assert.equal(events.filter(([t]) => t === 'order.created').length, 1);
  assert.equal(db.prepare('SELECT order_id FROM phone_calls WHERE call_id = ?').get('call_1').order_id, rows[0].id);
});

test('create order re-prices: a sold out item stops it', () => {
  const db = fresh();
  const basket = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db)] });
  db.prepare('UPDATE items SET sold_out = 1 WHERE id = ?').run(bacon(db).id);
  const r = run(db, 'create_order', order(db, basket));
  assert.equal(r.error, 'basket_invalid'); assert.equal(r.errors[0].code, 'sold_out');
});

test('test mode places nothing', () => {
  const db = fresh({ live: false });
  const basket = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db)] });
  const r = run(db, 'create_order', order(db, basket));
  assert.equal(r.sandbox, true); assert.equal(r.kitchen_order_created, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('phone orders off and switched-off capabilities are refused politely', () => {
  const db = fresh();
  updateSettings(db, { phone_orders_enabled: false, ai_capabilities: { bookings: false } });
  assert.equal(run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db)] }).error, 'ordering_unavailable');
  assert.equal(run(db, 'check_table_availability', { requested_date: '2026-12-10', requested_time: null, party_size: 2, booking_purpose: 'general_visit', special_requirements: null }).error, 'capability_disabled');
  assert.equal(run(db, 'send_payment_link', { order_id: 'ord_1', customer_phone: '07700900123', customer_consent: true }).error, 'capability_disabled');
  assert.equal(getSettings(db).ai_capabilities.transfers, true, 'other switches untouched');
});

test('order status needs the name and the phone number to match', () => {
  const db = fresh();
  const basket = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db)] });
  run(db, 'create_order', order(db, basket, { customer_phone: '07700 900123' }));
  assert.equal(run(db, 'get_order_status', { order_number: '1', customer_name: 'Someone', customer_phone: '07700900123' }).found, false);
  assert.equal(run(db, 'get_order_status', { order_number: '1', customer_name: 'John', customer_phone: '07700900999' }, { callerPhone: null }).found, false);
  const r = run(db, 'get_order_status', { order_number: null, customer_name: 'john', customer_phone: null }); // caller id matches
  assert.equal(r.verified, true); assert.equal(r.order_status, 'new'); assert.equal(r.payment_status, 'unpaid');
});

test('bookings: availability, booking, seat limits and nearest times', () => {
  const db = fresh();
  updateSettings(db, { booking_seats: 8 });
  const a = run(db, 'check_table_availability', { requested_date: '2026-12-10', requested_time: '12:00', party_size: 6, booking_purpose: 'scran_slam', special_requirements: null });
  assert.equal(a.requested_time_available, true);
  const slot = a.available_slots.find((s) => s.time === '12:00').slot_id;
  const b = run(db, 'book_table', { slot_id: slot, customer_name: 'Sue', customer_phone: '07700 900111', party_size: 6, booking_purpose: 'scran_slam', special_requirements: 'highchair', booking_notes: null, customer_confirmed: true });
  assert.equal(b.success, true); assert.match(b.booking_reference, /^SCR-/);
  // 6 of 8 seats used 12:00-13:30, so 4 people can't come at 12:30 but can at 13:30
  const c = run(db, 'check_table_availability', { requested_date: '2026-12-10', requested_time: '12:30', party_size: 4, booking_purpose: 'general_visit', special_requirements: null });
  assert.equal(c.requested_time_available, false);
  assert.ok(c.available_slots.some((s) => s.time === '13:30'));
  assert.ok(!c.available_slots.some((s) => s.time === '12:00' || s.time === '13:00'));
  // Someone else grabbing the 12:00 slot for 4 is refused
  const grab = run(db, 'book_table', { slot_id: 'slot_2026-12-10_1200_4', customer_name: 'Al', customer_phone: '07700900222', party_size: 4, booking_purpose: 'general_visit', special_requirements: null, booking_notes: null, customer_confirmed: true });
  assert.equal(grab.error, 'slot_unavailable');
  // Closed on Sunday, too big a party, a date in the past
  assert.equal(run(db, 'check_table_availability', { requested_date: '2026-12-13', requested_time: null, party_size: 2, booking_purpose: 'general_visit', special_requirements: null }).available, false);
  assert.equal(run(db, 'check_table_availability', { requested_date: '2026-12-10', requested_time: null, party_size: 40, booking_purpose: 'general_visit', special_requirements: null }).error, 'party_too_large');
  assert.equal(run(db, 'check_table_availability', { requested_date: '2026-12-01', requested_time: null, party_size: 2, booking_purpose: 'general_visit', special_requirements: null }).error, 'date_in_past');
  // Today: no times in the past
  const today = run(db, 'check_table_availability', { requested_date: '2026-12-09', requested_time: null, party_size: 2, booking_purpose: 'general_visit', special_requirements: null });
  assert.ok(today.available_slots.every((s) => s.time >= '11:15'));
});

test('bookings: look up, change and cancel need verification', () => {
  const db = fresh();
  const slot = run(db, 'check_table_availability', { requested_date: '2026-12-11', requested_time: '10:00', party_size: 2, booking_purpose: 'general_visit', special_requirements: null }).available_slots[0].slot_id;
  const b = run(db, 'book_table', { slot_id: slot, customer_name: 'Sue Smith', customer_phone: '07700 900111', party_size: 2, booking_purpose: 'general_visit', special_requirements: null, booking_notes: null, customer_confirmed: true });
  assert.equal(run(db, 'get_table_booking', { booking_reference: b.booking_reference, customer_name: 'Bob', customer_phone: null, booking_date: null }).found, false);
  assert.equal(run(db, 'amend_table_booking', { booking_id: b.booking_id, verification_reference: 'ver_guess', new_slot_id: null, new_party_size: 3, new_special_requirements: null, amendment_notes: null, customer_confirmed: true }).error, 'not_verified');
  const f = run(db, 'get_table_booking', { booking_reference: null, customer_name: 'sue', customer_phone: '07700900111', booking_date: '2026-12-11' });
  assert.equal(f.verified, true); assert.match(f.verification_reference, /^ver_/);
  const am = run(db, 'amend_table_booking', { booking_id: f.booking_id, verification_reference: f.verification_reference, new_slot_id: null, new_party_size: 3, new_special_requirements: 'window seat', amendment_notes: 'one more', customer_confirmed: true });
  assert.equal(am.party_size, 3); assert.equal(am.special_requirements, 'window seat');
  const c = run(db, 'cancel_table_booking', { booking_id: f.booking_id, verification_reference: f.verification_reference, cancellation_reason: 'poorly', customer_confirmed: true });
  assert.equal(c.status, 'cancelled');
  assert.equal(db.prepare('SELECT status FROM bookings').get().status, 'cancelled');
});

test('cafe and Scran Slam answers come from the till, and gaps send callers to staff', () => {
  const db = fresh();
  updateSettings(db, { cafe_info: { parking: 'Free parking on the road outside.' }, special_hours: { '2026-12-24': '08:00-12:00', '2026-12-25': '' } });
  assert.equal(run(db, 'get_cafe_information', { topic: 'parking', question: 'parking?', requested_date: null }).answer, 'Free parking on the road outside.');
  assert.equal(run(db, 'get_cafe_information', { topic: 'dogs', question: 'dogs?', requested_date: null }).requires_staff_assistance, true);
  const xmas = run(db, 'get_cafe_information', { topic: 'opening_hours', question: 'christmas?', requested_date: '2026-12-25' });
  assert.equal(xmas.temporary_closure, true); assert.equal(xmas.opening_time, null);
  assert.equal(run(db, 'get_cafe_information', { topic: 'opening_hours', question: 'eve?', requested_date: '2026-12-24' }).closing_time, '12:00');
  assert.equal(hoursOn(getSettings(db), '2026-12-14'), '08:00-15:00');
  const slam = run(db, 'get_scran_slam_information', { challenge_type: 'scran_slam', topic: 'booking_requirements', question: 'do I need to book?' });
  assert.match(slam.answer, /don't need to book/); assert.equal(slam.offer_table_booking, true);
  assert.equal(run(db, 'get_scran_slam_information', { challenge_type: 'scran_slam', topic: 'current_record', question: 'record?' }).found, false);
});

test('transfer, callback, feedback and end of call', () => {
  const db = fresh(); events.length = 0;
  const no = run(db, 'transfer_to_staff', { reason: 'allergy_enquiry', summary: 'nuts', basket_reference: null, order_id: null, customer_name: null });
  assert.equal(no.staff_available, false); assert.equal(no.callback_available, true);
  updateSettings(db, { staff_phone_number: '01709 123456' });
  let rang = null;
  const yes = run(db, 'transfer_to_staff', { reason: 'allergy_enquiry', summary: 'nuts', basket_reference: null, order_id: null, customer_name: 'Sue' }, { transfer: (n) => { rang = n; } });
  assert.equal(yes.transfer_status, 'initiated'); assert.equal(rang, '01709 123456');
  assert.ok(events.some(([t]) => t === 'phone.transfer'));

  const cbArgs = { customer_name: 'Sue', customer_phone: '07700900111', reason: 'large_order', summary: 'office breakfast', preferred_callback_time: null, order_id: null, booking_id: null, customer_consent: true };
  assert.equal(run(db, 'request_callback', { ...cbArgs, customer_consent: false }).error, 'consent_required');
  const cb = run(db, 'request_callback', cbArgs);
  assert.equal(cb.success, true);
  assert.equal(run(db, 'request_callback', cbArgs).duplicate, true);

  const fb = run(db, 'submit_customer_feedback', { feedback_type: 'allergy_incident', customer_name: null, customer_phone: null, order_id: null, feedback_summary: 'reaction after eating', requested_resolution: null, priority: 'low', callback_requested: false });
  assert.equal(fb.priority, 'urgent'); assert.equal(fb.escalated, true); assert.match(fb.advice, /999/);
  assert.ok(events.some(([t]) => t === 'phone.alert'));

  let hung = false;
  run(db, 'end_call', { call_outcome: 'callback_requested', summary: 'will ring back', order_id: null, booking_id: null, callback_id: cb.callback_id }, { hangup: () => { hung = true; } });
  assert.equal(hung, true);
  const call = db.prepare('SELECT * FROM phone_calls WHERE call_id = ?').get('call_1');
  assert.equal(call.outcome, 'callback_requested'); assert.ok(call.ended_at);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM phone_actions WHERE call_id = ?').get('call_1').n >= 5);
});

// ---------- The call bridge ----------

const SECRET = 'whsec_' + Buffer.from('test-secret-123').toString('base64');
function signed(body, id = 'wh_1', ts = Math.floor(Date.now() / 1000)) {
  const raw = Buffer.from(JSON.stringify(body));
  const sig = createHmac('sha256', Buffer.from('test-secret-123')).update(`${id}.${ts}.${raw}`).digest('base64');
  return { raw, headers: { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` } };
}

test('webhook signatures are checked', () => {
  const { raw, headers } = signed({ hi: 1 });
  assert.equal(verifyWebhook(raw, headers, SECRET), true);
  assert.equal(verifyWebhook(Buffer.from('{"hi":2}'), headers, SECRET), false);
  assert.equal(verifyWebhook(raw, { ...headers, 'webhook-timestamp': String(Math.floor(Date.now() / 1000) - 3600) }, SECRET), false);
  assert.equal(verifyWebhook(raw, headers, ''), false);
  assert.equal(callerFrom([{ name: 'From', value: '"Sue" <sip:+447700900123@sip.twilio.com>;tag=1' }]), '+447700900123');
});

test('session config carries the greeting, prompts and all 20 functions', () => {
  const cfg = sessionConfig({ ...getSettings(fresh()), phone_greeting: 'Hiya, Scran?' }, { OPENAI_VOICE: 'voice_abc' });
  assert.match(cfg.instructions, /"Hiya, Scran\?"/);
  assert.deepEqual(cfg.audio.output.voice, { id: 'voice_abc' }, 'a custom voice goes as { id }');
  assert.equal(sessionConfig(getSettings(fresh()), { OPENAI_VOICE: 'cedar' }).audio.output.voice, 'cedar');
  assert.equal(sessionConfig(getSettings(fresh()), {}).audio.output.voice, 'marin');
  assert.equal(cfg.delegation.type, 'responses');
  assert.equal(cfg.delegation.responses.tools.length, 20);
  assert.equal(cfg.delegation.responses.tools[0].type, 'function');
  assert.equal(cfg.delegation.responses.model, 'gpt-6-luna', 'OpenAI requires a backend model');
  assert.equal(sessionConfig(getSettings(fresh()), { OPENAI_BACKEND_MODEL: 'gpt-6-sol' }).delegation.responses.model, 'gpt-6-sol');
  assert.equal(cfg.input[0].role, 'developer'); assert.match(cfg.input[0].content[0].text, /Greet the caller now with exactly: "Hiya, Scran\?"/);
  assert.equal(cfg.type, 'live'); assert.equal(cfg.model, 'gpt-live-1'); assert.equal(cfg.audio.format, undefined);
});

class FakeWs extends EventEmitter {
  constructor(url, opts) { super(); this.url = url; this.opts = opts; this.sent = []; this.readyState = 1; FakeWs.last = this; }
  send(s) { this.sent.push(JSON.parse(s)); }
  close() { this.readyState = 3; }
}

test('a call: accepted, a function runs, its output goes back, then the call hangs up', async () => {
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const posts = [];
  const fetchImpl = async (url, opts) => { posts.push([url, opts.body ? JSON.parse(opts.body) : null]); return { ok: true, text: async () => '' }; };
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, hangupDelayMs: 0, log: { error() {} } });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_123', sip_headers: [{ name: 'From', value: 'sip:+447700900123@x' }] } });
  assert.equal(await bridge.handleWebhook(raw, headers), 200);
  assert.equal(await bridge.handleWebhook(raw, headers), 200, 'a retried delivery is ignored');
  assert.equal(posts.length, 1);
  assert.match(posts[0][0], /\/live\/sessions\/live_123\/accept$/);
  assert.equal(posts[0][1].session.delegation.responses.tools.length, 20);
  const ws = FakeWs.last;
  assert.match(ws.url, /^wss:\/\/api\.openai\.com\/v1\/live\/sessions\/live_123\/attach$/);
  assert.equal(ws.opts.headers.Authorization, 'Bearer sk-test');

  const ev = (event) => ws.emit('message', Buffer.from(JSON.stringify({ type: 'response.event', delegation_id: 'd1', event })));
  ev({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'fc_1', name: 'get_scran_slam_information', arguments: JSON.stringify({ challenge_type: 'scran_slam', topic: 'booking_requirements', question: 'book?' }) } });
  // Answered straight away: OpenAI's lifecycle event is response.completed, and the till mustn't wait for a response.done
  assert.equal(ws.sent[0].type, 'response.item.create');
  assert.equal(ws.sent[0].item.call_id, 'fc_1');
  assert.match(JSON.parse(ws.sent[0].item.output).answer, /don't need to book/);
  assert.equal(ws.sent[1].type, 'response.create');

  ev({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'fc_2', name: 'end_call', arguments: JSON.stringify({ call_outcome: 'enquiry_resolved', summary: 'slam question', order_id: null, booking_id: null, callback_id: null }) } });
  ev({ type: 'response.completed', response: { status: 'completed', output: [] } });
  assert.equal(ws.sent.filter((m) => m.type === 'response.create').length, 2, 'one response.create per function call, none extra');
  await new Promise((r) => setTimeout(r, 5));
  assert.match(posts.at(-1)[0], /\/live\/sessions\/live_123\/hangup$/);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.closed' })));
  const call = db.prepare('SELECT * FROM phone_calls WHERE call_id = ?').get('live_123');
  assert.equal(call.caller, '+447700900123'); assert.equal(call.outcome, 'enquiry_resolved');
});

test('calls are refused when the phone agent is off, and unsigned webhooks get 401', async () => {
  const db = fresh();
  const posts = [];
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, WebSocket: FakeWs, log: { error() {} },
    fetchImpl: async (url, opts) => { posts.push([url, JSON.parse(opts.body)]); return { ok: true, text: async () => '' }; } });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_9', sip_headers: [{ name: 'From', value: 'sip:+447700900777@x' }] } }, 'wh_9');
  assert.equal(await bridge.handleWebhook(raw, { ...headers, 'webhook-signature': 'v1,bad' }), 401);
  assert.equal(await bridge.handleWebhook(raw, headers), 200);
  assert.match(posts[0][0], /live_9\/reject$/); assert.equal(posts[0][1].status_code, 486);
});

test('over HTTP: the webhook route and the function route', async () => {
  const db = openDb(':memory:'); importMenu(db, seed);
  const app = createApp(db, undefined, undefined, { phone: { apiKey: 'k', now: () => NOW }, phoneBridge: { env: { OPENAI_WEBHOOK_SECRET: SECRET }, log: { error() {} } } });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const { raw, headers } = signed({ type: 'something.else' }, 'wh_h');
    const w = await fetch(`${base}/api/phone/openai/webhook`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: raw });
    assert.equal(w.status, 200, 'signature checked over the exact bytes, without the phone key');
    const bad = await fetch(`${base}/api/phone/openai/webhook`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"type":"x"}' });
    assert.equal(bad.status, 401);
    const fn = await fetch(`${base}/api/phone/fn/get_scran_slam_information`, { method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json', 'x-call-id': 'http_1' },
      body: JSON.stringify({ challenge_type: 'scran_slam', topic: 'booking_requirements', question: 'book?' }) }).then((r) => r.json());
    assert.equal(fn.found, true);
    assert.equal((await fetch(`${base}/api/phone/fn/get_menu`, { method: 'POST' })).status, 401);
    const admin = await fetch(`${base}/api/phone-admin`).then((r) => r.json());
    assert.equal(admin.calls[0].call_id, 'http_1');
    const made = await fetch(`${base}/api/phone-admin/bookings`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-10', time: '12:00', party_size: 3, customer_name: 'Walk-in Wendy' }) }).then((r) => r.json());
    assert.equal(made.source, 'till');
    const upd = await fetch(`${base}/api/phone-admin/bookings/${made.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'arrived' }) }).then((r) => r.json());
    assert.equal(upd.status, 'arrived');
  } finally { server.close(); }
});

test('settings: topic maps merge, unknown topics and bad special hours are refused, prompts can be long', () => {
  const db = fresh();
  updateSettings(db, { cafe_info: { dogs: 'Dogs welcome inside.' } });
  const s = getSettings(db);
  assert.equal(s.cafe_info.dogs, 'Dogs welcome inside.');
  assert.match(s.cafe_info.walk_ins, /very busy/, 'other answers kept');
  assert.throws(() => updateSettings(db, { cafe_info: { horses: 'no' } }), /Unknown cafe_info topic/);
  assert.throws(() => updateSettings(db, { special_hours: { xmas: '' } }), /2026-12-25/);
  assert.throws(() => updateSettings(db, { ai_capabilities: { bookings: 'yes' } }), /Bad value/);
  updateSettings(db, { phone_backend_prompt: 'x'.repeat(5000) });
  assert.equal(getSettings(db).phone_backend_prompt.length, 5000);
});

test('the Phone screen shows how far each call got and why it stopped', async () => {
  const db = fresh();
  const incoming = (id) => signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: id, sip_headers: [{ name: 'From', value: 'sip:+447700900123@x' }] } }, id);
  const quiet = { error() {}, log() {} };
  const refuse = async () => ({ ok: false, status: 400, text: async () => '{"error":{"message":"Unknown voice"}}' });
  const ok = async () => ({ ok: true, text: async () => '' });
  const steps = () => db.prepare('SELECT ok, step, detail FROM phone_line_log ORDER BY id').all();

  // Wrong signing secret
  const wrong = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk', OPENAI_WEBHOOK_SECRET: 'whsec_' + Buffer.from('other').toString('base64') }, fetchImpl: ok, WebSocket: FakeWs, log: quiet });
  const a = incoming('wh_a'); assert.equal(await wrong.handleWebhook(a.raw, a.headers), 401);
  assert.match(steps().at(-1).step, /signature did not match/); assert.match(steps().at(-1).detail, /signing secret/);
  // Answer the phone switched off
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl: refuse, WebSocket: FakeWs, log: quiet });
  const b = incoming('wh_b'); await bridge.handleWebhook(b.raw, b.headers);
  assert.equal(steps().at(-1).detail, '"Answer the phone" is off on the till');
  // OpenAI refuses to answer: its reason is shown
  updateSettings(db, { phone_agent_enabled: true });
  const c = incoming('wh_c'); await bridge.handleWebhook(c.raw, c.headers);
  assert.deepEqual(steps().slice(-2).map((x) => x.step), ['Call from +447700900123 reached the till', 'OpenAI would not answer the call']);
  assert.match(steps().at(-1).detail, /Unknown voice/);
  const dash = phoneDashboard(db);
  assert.equal(dash.line_log[0].step, 'OpenAI would not answer the call');
  assert.equal(typeof dash.line.api_key, 'boolean');
});

test('webhook secrets work with or without the whsec_ prefix, and with stray quotes or spaces', () => {
  const body = Buffer.from('{"type":"live.transport.incoming"}');
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = (key) => createHmac('sha256', key).update(`wh_9.${ts}.${body}`).digest('base64');
  const plain = 'plain-text-secret-123';
  const h = (sig) => ({ 'webhook-id': 'wh_9', 'webhook-timestamp': ts, 'webhook-signature': sig });
  // A secret without whsec_ is used as its own text, as OpenAI's SDK does
  assert.equal(verifyWebhook(body, h(`v1,${sign(Buffer.from(plain))}`), plain), true);
  assert.equal(verifyWebhook(body, h(`v1,${sign(Buffer.from(plain))}`), ` "${plain}" `), true);
  // Several signatures, bare or v1-prefixed
  const whsec = 'whsec_' + Buffer.from('k'.repeat(32)).toString('base64');
  assert.equal(verifyWebhook(body, h(`v1,AAAA ${sign(Buffer.from('k'.repeat(32)))}`), whsec), true);
  assert.equal(verifyWebhook(body, h(`v1,${sign(Buffer.from('wrong'))}`), whsec), false);
});


test('the Phone line log says why a call ended, or why the backend model failed', async () => {
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, WebSocket: FakeWs, now: () => NOW, log: { error() {}, log() {} },
    fetchImpl: async () => ({ ok: true, text: async () => '' }) });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_5', sip_headers: [{ name: 'From', value: 'sip:+447700900777@x' }] } }, 'wh_5');
  await bridge.handleWebhook(raw, headers);
  const ws = FakeWs.last;
  const steps = () => db.prepare('SELECT step, detail FROM phone_line_log ORDER BY id').all();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'response.event', event: { type: 'response.completed', response: { status: 'failed', status_details: { error: { code: 'model_not_found' } } } } })));
  assert.match(steps().at(-1).step, /backend model could not answer/); assert.match(steps().at(-1).detail, /model_not_found/);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.delegation.failed', error: { code: 'x', message: 'nope' } })));
  assert.match(steps().at(-1).detail, /nope/);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input_audio_buffer.speech_started' })));
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input_audio_buffer.speech_started' })));
  ws.emit('close', 1006, Buffer.from(''));
  const all = steps();
  assert.ok(all.some((r) => /lost its connection/.test(r.step)));
  const sum = all.find((r) => r.step.startsWith('What happened during the call from +447700900777')).detail;
  assert.match(sum, /input_audio_buffer\.speech_started ×2/); assert.match(sum, /backend:response\.completed/);
  assert.equal(bridge.calls.size, 0);
});

test('the till hangs up a few seconds after the voice says goodbye, unless the caller carries on', async () => {
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const posts = [];
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, WebSocket: FakeWs, now: () => NOW,
    hangupDelayMs: 0, byeHangupDelayMs: 5, log: { error() {}, log() {} },
    fetchImpl: async (url) => { posts.push(url); return { ok: true, text: async () => '' }; } });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_b', sip_headers: [{ name: 'From', value: 'sip:+447700900777@x' }] } }, 'wh_b');
  await bridge.handleWebhook(raw, headers);
  const ws = FakeWs.last;
  const said = (delta) => ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.output_transcript.delta', delta })));
  const heard = (delta) => ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.input_transcript.delta', delta })));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  said('Lovely, that will be ready in 10 to 15 minutes. Thanks, bye'); heard('oh wait');
  await wait(20);
  assert.ok(!posts.some((u) => /hangup$/.test(u)), 'the caller spoke again, so no hang-up');
  said('No problem. Ta-ra then!');
  await wait(20);
  assert.equal(posts.filter((u) => /live_b\/hangup$/.test(u)).length, 1);
  const log = db.prepare('SELECT step FROM phone_line_log ORDER BY id').all().map((r) => r.step);
  assert.ok(log.includes('The till hung up after the goodbye'));
});

test('a function call is answered even if its output_item.done never arrives, and never twice', async () => {
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, WebSocket: FakeWs, now: () => NOW,
    argsGraceMs: 5, log: { error() {}, log() {} }, fetchImpl: async () => ({ ok: true, text: async () => '' }) });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_g', sip_headers: [{ name: 'From', value: 'sip:+447700900123@x' }] } }, 'wh_g');
  await bridge.handleWebhook(raw, headers);
  const ws = FakeWs.last;
  const ev = (event) => ws.emit('message', Buffer.from(JSON.stringify({ type: 'response.event', event })));
  ev({ type: 'response.output_item.added', item: { id: 'fc_item', type: 'function_call', call_id: 'call_m', name: 'get_menu', arguments: '' } });
  ev({ type: 'response.function_call_arguments.done', item_id: 'fc_item', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ws.sent.filter((m) => m.type === 'response.item.create' && m.item.call_id === 'call_m').length, 1);
  ev({ type: 'response.output_item.done', item: { id: 'fc_item', type: 'function_call', call_id: 'call_m', name: 'get_menu', arguments: '{}' } });
  assert.equal(ws.sent.filter((m) => m.type === 'response.item.create').length, 1, 'a late done event does not answer it again');
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.closed', reason: 'remote_hangup' })));
  const sum = db.prepare("SELECT step, detail FROM phone_line_log WHERE step LIKE 'What happened%'").get();
  assert.match(sum.step, /from \+447700900123/);
  assert.match(sum.detail, /get_menu \(answered from its arguments\).*till answered get_menu/);
});

test('calls show what they came to, and the conversation is kept turn by turn', async () => {
  const { callStatus } = await import('../server/phone-agent.js');
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, WebSocket: FakeWs, now: () => NOW,
    log: { error() {}, log() {} }, fetchImpl: async () => ({ ok: true, text: async () => '' }) });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_t', sip_headers: [{ name: 'From', value: 'sip:+447700900123@x' }] } }, 'wh_t');
  await bridge.handleWebhook(raw, headers);
  const ws = FakeWs.last;
  const say = (type, delta) => ws.emit('message', Buffer.from(JSON.stringify({ type, delta })));
  let dash = phoneDashboard(db, NOW);
  assert.equal(dash.calls[0].status.live, true);
  say('session.output_transcript.delta', 'Hello, '); say('session.output_transcript.delta', 'Scran?');
  say('session.input_transcript.delta', 'A bacon sandwich please');
  say('session.output_transcript.delta', 'Is that a large?');
  const lines = db.prepare("SELECT who, text FROM phone_transcript WHERE call_id = 'live_t' ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(lines, [{ who: 'ai', text: 'Hello, Scran?' }, { who: 'caller', text: 'A bacon sandwich please' }, { who: 'ai', text: 'Is that a large?' }]);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.closed', reason: 'remote_hangup' })));
  dash = phoneDashboard(db, NOW);
  assert.deepEqual(dash.calls[0].status, { label: 'Hung up', complete: false });
  assert.equal(dash.calls[0].transcript_lines, 3);
  // What other calls came to
  const call = (extra) => ({ call_id: 'x', started_at: NOW.toISOString(), ended_at: NOW.toISOString(), sandbox: 0, ...extra });
  assert.deepEqual(callStatus(db, call({ outcome: 'enquiry_resolved' }), NOW), { label: 'Question answered', complete: true });
  assert.deepEqual(callStatus(db, call({ booking_id: 3 }), NOW), { label: 'Table booked', complete: true });
  assert.equal(callStatus(db, call({ ended_at: null, started_at: '2026-12-09T05:00:00Z' }), NOW).live, undefined, 'an hours-old call without an end is not live');
});

test('transcripts are deleted 2 hours after they were spoken', () => {
  const db = fresh();
  const ins = db.prepare('INSERT INTO phone_transcript (call_id, who, text, at) VALUES (?, ?, ?, ?)');
  ins.run('old', 'caller', 'from earlier', new Date(NOW.getTime() - 3 * 3600000).toISOString());
  ins.run('new', 'caller', 'just now', new Date(NOW.getTime() - 10 * 60000).toISOString());
  phoneDashboard(db, NOW);
  assert.deepEqual(db.prepare('SELECT call_id FROM phone_transcript').all().map((r) => r.call_id), ['new']);
});

test('the call starts knowing whether phone orders are being taken', () => {
  const s = getSettings(fresh());
  const text = (st) => sessionConfig(s, {}, st).input[0].content[0].text;
  assert.match(text({ telephone_orders_enabled: true, delivery_enabled: false, temporary_restrictions: [] }), /ARE taking phone orders/);
  assert.match(text({ telephone_orders_enabled: false, delivery_enabled: false, temporary_restrictions: ['Closed right now.'] }), /NOT taking phone orders: Closed right now\. .*before taking any items/);
});

test('staff can send a live call to the Scran phone from the till', async () => {
  const { callStatus } = await import('../server/phone-agent.js');
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const posts = [];
  const fetchImpl = async (url, opts) => { posts.push([url, opts.body ? JSON.parse(opts.body) : null]); return { ok: true, text: async () => '' }; };
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, log: { error() {}, log() {} } });
  await assert.rejects(bridge.sendToStaff('nope'), /already ended/);
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_9', sip_headers: [{ name: 'From', value: 'sip:+447700900777@x' }] } });
  await bridge.handleWebhook(raw, headers);
  await assert.rejects(bridge.sendToStaff('live_9'), /Scran phone number/);
  updateSettings(db, { staff_phone_number: '01709 123456' });
  assert.deepEqual(await bridge.sendToStaff('live_9'), { ok: true });
  assert.match(posts.at(-1)[0], /\/live\/sessions\/live_9\/refer$/);
  assert.equal(posts.at(-1)[1].target_uri, 'tel:+441709123456');
  assert.equal((await bridge.sendToStaff('live_9')).already, true, 'a second tap does nothing');
  db.prepare('UPDATE phone_calls SET ended_at = ? WHERE call_id = ?').run(NOW.toISOString(), 'live_9');
  const c = db.prepare('SELECT * FROM phone_calls WHERE call_id = ?').get('live_9');
  assert.equal(callStatus(db, c, NOW).label, 'Sent to the Scran phone');
});

test('spending caps turn calls away with a busy tone', async () => {
  const { callAllowed, phoneUsage } = await import('../server/phone-limits.js');
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true, phone_cap_calls_per_caller: 2, phone_cap_spend_pence: 100, phone_cost_per_minute_pence: 10 });
  const at = (minsAgo) => new Date(NOW.getTime() - minsAgo * 60000).toISOString();
  const add = (id, caller, start, end) => db.prepare('INSERT INTO phone_calls (call_id, caller, started_at, ended_at) VALUES (?, ?, ?, ?)').run(id, caller, at(start), end == null ? null : at(end));
  assert.equal(callAllowed(db, '+447700900001', [], NOW).ok, true);
  add('a', '+447700900001', 60, 58); add('b', '+447700900001', 50, 49);
  assert.match(callAllowed(db, '+447700900001', [], NOW).reason, /rang 2 times/);
  assert.equal(callAllowed(db, '+447700900002', ['+447700900009'], NOW).ok, true);
  assert.match(callAllowed(db, '+447700900002', ['+447700900002'], NOW).reason, /already on the line/, 'one number, one call at a time');
  assert.match(callAllowed(db, null, [null], NOW).reason, /withheld number is already on the line/);
  assert.match(callAllowed(db, '+447700900002', ['1', '2', '3', '4', '5'], NOW).reason, /5 calls are already on the line/);
  add('old', '+447700900001', 60 * 25, 60 * 25 - 30); // over 24 hours ago: not counted
  assert.equal(phoneUsage(db, NOW).minutes, 3);
  add('c', null, 20, 13); // 7 more minutes: 10 minutes × 10p = £1, the cap
  assert.match(callAllowed(db, '+447700900003', [], NOW).reason, /spent/);

  const posts = [];
  const fetchImpl = async (url, opts) => { posts.push([url, opts.body ? JSON.parse(opts.body) : null]); return { ok: true, text: async () => '' }; };
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, log: { error() {}, log() {} } });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_cap', sip_headers: [{ name: 'From', value: 'sip:+447700900777@x' }] } });
  await bridge.handleWebhook(raw, headers);
  assert.match(posts[0][0], /\/live\/sessions\/live_cap\/reject$/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM phone_calls WHERE call_id = ?').get('live_cap').n, 0);
});

test('the phone line sticks to Scran, even with custom prompts', () => {
  const cfg = sessionConfig({ ...getSettings(fresh()), phone_voice_prompt: 'Custom voice', phone_backend_prompt: 'Custom backend' }, {});
  for (const text of [cfg.instructions, cfg.delegation.responses.instructions]) {
    assert.match(text, /^Custom/);
    assert.match(text, /no internet or web search/);
    assert.match(text, /Can I get you an order in\?/);
  }
  assert.ok(cfg.delegation.responses.tools.every((t) => t.type === 'function'), 'no web search tool');
});

test('staff can end a live call from the till', async () => {
  const { callStatus } = await import('../server/phone-agent.js');
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const posts = [];
  const fetchImpl = async (url, opts) => { posts.push([url, opts.body ? JSON.parse(opts.body) : null]); return { ok: true, text: async () => '' }; };
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, log: { error() {}, log() {} } });
  await assert.rejects(bridge.endCall('nope'), /already ended/);
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_end', sip_headers: [{ name: 'From', value: 'sip:+447700900777@x' }] } });
  await bridge.handleWebhook(raw, headers);
  assert.deepEqual(await bridge.endCall('live_end'), { ok: true });
  assert.match(posts.at(-1)[0], /\/live\/sessions\/live_end\/hangup$/);
  FakeWs.last.emit('message', Buffer.from(JSON.stringify({ type: 'session.closed' })));
  const c = db.prepare('SELECT * FROM phone_calls WHERE call_id = ?').get('live_end');
  assert.equal(c.outcome, 'ended_by_staff');
  assert.equal(callStatus(db, c, NOW).label, 'Ended from the till');
});

test('End call still hangs up a call the till lost track of (restart mid-call)', async () => {
  const db = fresh();
  const posts = [];
  const fetchImpl = async (url) => { posts.push(url); return { ok: true, text: async () => '' }; };
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at) VALUES (?, ?, ?)').run('live_old', '+447700900001', NOW.toISOString());
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, log: { error() {}, log() {} } });
  assert.deepEqual(await bridge.endCall('live_old'), { ok: true });
  assert.match(posts.at(-1), /\/live\/sessions\/live_old\/hangup$/);
  const c = db.prepare('SELECT * FROM phone_calls WHERE call_id = ?').get('live_old');
  assert.ok(c.ended_at); assert.equal(c.outcome, 'ended_by_staff');
  await assert.rejects(bridge.endCall('live_old'), /already ended/);
});

test('the watchdog hangs up calls over the time limit, even ones from before a restart', async () => {
  const { callStatus } = await import('../server/phone-agent.js');
  const db = fresh(); updateSettings(db, { phone_cap_call_minutes: 10 });
  const at = (minsAgo) => new Date(NOW.getTime() - minsAgo * 60000).toISOString();
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at) VALUES (?, ?, ?)').run('long', '+447463160283', at(16));
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at) VALUES (?, ?, ?)').run('short', '+447700900001', at(3));
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at) VALUES (?, ?, ?)').run('staff', '+447700900002', at(30));
  db.prepare("INSERT INTO phone_transfers (call_id, reason, summary, status, at) VALUES ('staff', 'staff_takeover', '', 'initiated', ?)").run(at(20));
  const posts = [];
  const fetchImpl = async (url) => { posts.push(url); return { ok: true, text: async () => '' }; };
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, watchdogMs: 0, log: { error() {}, log() {} } });
  await bridge.enforceCallLimit();
  assert.deepEqual(posts.map((u) => u.split('/sessions/')[1]), ['long/hangup'], 'only the call over the limit, never one put through to staff');
  const c = db.prepare('SELECT * FROM phone_calls WHERE call_id = ?').get('long');
  assert.ok(c.ended_at); assert.equal(callStatus(db, c, NOW).label, 'Hung up: over the time limit');
});

test('a call that already ended while the till was restarting is cleared, not counted forever', async () => {
  const db = fresh(); updateSettings(db, { phone_cap_call_minutes: 10 });
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at) VALUES (?, ?, ?)').run('ghost', '+447463160283', new Date(NOW.getTime() - 20 * 60000).toISOString());
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at) VALUES (?, ?, ?)').run('ghost2', '+447700900001', new Date(NOW.getTime() - 2 * 60000).toISOString());
  const fetchImpl = async () => ({ ok: false, status: 400, text: async () => 'session is not active' });
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, watchdogMs: 0, log: { error() {}, log() {} } });
  await bridge.enforceCallLimit();
  assert.ok(db.prepare('SELECT ended_at FROM phone_calls WHERE call_id = ?').get('ghost').ended_at, 'watchdog clears it');
  assert.deepEqual(await bridge.endCall('ghost2'), { ok: true }, 'End call clears it too');
  assert.ok(db.prepare('SELECT ended_at FROM phone_calls WHERE call_id = ?').get('ghost2').ended_at);
});

test('each call gets a cost from OpenAI usage, and the 24-hour spend uses it', async () => {
  const { callCostPence, phoneUsage, openaiSpend } = await import('../server/phone-limits.js');
  // 3 minutes active, 1 standby, a few thousand tokens: about 13p
  const p = callCostPence({ usage: { active_seconds: 180, standby_seconds: 60 }, tokens: { input: 40000, cached: 20000, output: 2000 } });
  assert.ok(p > 10 && p < 16, `got ${p}`);
  assert.equal(callCostPence({ usage: { seconds: 60 } }), callCostPence({ seconds: 60 }), 'plain seconds count as active');
  assert.equal(callCostPence({}), null);

  const db = fresh(); updateSettings(db, { phone_cost_per_minute_pence: 5 });
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at, ended_at, cost_pence) VALUES (?, ?, ?, ?, ?)').run('a', '1', new Date(NOW - 600000).toISOString(), new Date(NOW - 300000).toISOString(), 20);
  db.prepare('INSERT INTO phone_calls (call_id, caller, started_at, ended_at) VALUES (?, ?, ?, ?)').run('b', '2', new Date(NOW - 240000).toISOString(), new Date(NOW - 120000).toISOString());
  assert.equal(phoneUsage(db, NOW).spend_pence, 30, '20p known + 2 min × 5p estimated');

  assert.deepEqual(await openaiSpend({ env: {} }), { available: false });
  let asked;
  const fetchImpl = async (url, opts) => { asked = [url, opts.headers.Authorization]; return { ok: true, json: async () => ({ data: [{ results: [{ amount: { value: 1.234 } }] }, { results: [{ amount: { value: 2 } }] }], has_more: false }) }; };
  const s = await openaiSpend({ env: { OPENAI_ADMIN_KEY: 'sk-admin', OPENAI_PROJECT_ID: 'proj_1' }, fetchImpl, now: NOW });
  assert.equal(s.month_usd, 3.23); assert.match(asked[0], /organization\/costs\?.*project_ids=proj_1/); assert.equal(asked[1], 'Bearer sk-admin');
});

test('withheld numbers go to the Scran phone, blocked numbers hear busy', async () => {
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  const posts = [];
  const fetchImpl = async (url, opts) => { posts.push([url.split('/sessions/')[1], opts.body ? JSON.parse(opts.body) : null]); return { ok: true, text: async () => '' }; };
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => NOW, transferDelayMs: 0, watchdogMs: 0, log: { error() {}, log() {} } });
  const ring = async (id, from) => { const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: id, sip_headers: from ? [{ name: 'From', value: `sip:${from}@x` }] : [] } }, `wh_${id}`); await bridge.handleWebhook(raw, headers); };

  await ring('w1', null); // no Scran phone number yet: busy
  assert.equal(posts.at(-1)[0], 'w1/reject');
  updateSettings(db, { staff_phone_number: '01709 123456' });
  await ring('w2', null);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(posts.slice(-2).map((p) => p[0]), ['w2/accept', 'w2/refer']);
  assert.equal(posts.at(-1)[1].target_uri, 'tel:+441709123456');
  assert.match(posts.at(-2)[1].session.input[0].content[0].text, /put you through/);
  assert.equal(db.prepare('SELECT outcome FROM phone_calls WHERE call_id = ?').get('w2').outcome, 'withheld_to_staff');

  db.prepare('INSERT INTO phone_blocked (number, at) VALUES (?, ?)').run('+447700900666', NOW.toISOString());
  await ring('b1', '+447700900666');
  assert.equal(posts.at(-1)[0], 'b1/reject');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM phone_calls WHERE call_id = ?').get('b1').n, 0);
});

test('a phone order over £60 still goes through, and staff get a callback to check it', () => {
  const db = fresh(); events.length = 0;
  updateSettings(db, { phone_order_check_pence: 1000 });
  const small = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db)] }); // £7.90
  assert.equal(run(db, 'create_order', order(db, small)).success, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM phone_callbacks').get().n, 0);
  const big = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [baconItem(db), baconItem(db)] }); // £15.80
  const r = run(db, 'create_order', order(db, big));
  assert.equal(r.success, true); assert.equal(r.kitchen_order_created, true);
  const cb = db.prepare('SELECT * FROM phone_callbacks').get();
  assert.equal(cb.reason, 'confirm_order'); assert.equal(cb.customer_phone, '+447700900123', 'the number they rang from');
  assert.match(cb.summary, /Check order #2 \(£15\.80\) is genuine/);
  assert.ok(events.some(([t]) => t === 'phone.callback'));
});

test('a silent line is hung up after 30 seconds, or 2 minutes if the caller asked us to hang on', async () => {
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  let t = NOW.getTime();
  const posts = [];
  const fetchImpl = async (url) => { posts.push(url.split('/sessions/')[1]); return { ok: true, text: async () => '' }; };
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, fetchImpl, WebSocket: FakeWs, now: () => new Date(t), silenceCheckMs: 2, watchdogMs: 0, log: { error() {}, log() {} } });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'quiet', sip_headers: [{ name: 'From', value: 'sip:+447700900111@x' }] } }, 'wh_quiet');
  await bridge.handleWebhook(raw, headers);
  const ws = FakeWs.last;
  const say = (type, delta) => ws.emit('message', Buffer.from(JSON.stringify({ type, delta })));
  const tick = () => new Promise((r) => setTimeout(r, 10));
  say('session.output_transcript.delta', 'Hello, Scran?');
  say('session.input_transcript.delta', 'Can you bear with me a sec?');
  t += 60000; await tick();
  assert.ok(!posts.includes('quiet/hangup'), 'asked to hang on: a minute of silence is fine');
  say('session.output_transcript.delta', 'No problem.');
  say('session.input_transcript.delta', 'Right, I want a bacon sandwich please');
  t += 31000; await tick();
  assert.ok(posts.includes('quiet/hangup'), 'back to 30 seconds once they were talking again');
  assert.equal(db.prepare('SELECT outcome FROM phone_calls WHERE call_id = ?').get('quiet').outcome, 'silent');
});

test('the prompt tells the line how to handle swearing, the Scran way', () => {
  const cfg = sessionConfig(getSettings(fresh()), {});
  assert.match(cfg.instructions, /chill your beans/);
  assert.match(cfg.delegation.responses.instructions, /chill your beans/);
});

test('the Yorkshire voice goes into both prompts from the editable word lists, even with custom prompts', () => {
  const db = openDb(':memory:');
  const s = getSettings(db);
  assert.match(s.phone_words_avoid, /^Sure \(say "No problem" instead\)$/m);
  assert.match(s.phone_words_avoid, /t' for "the"/);
  assert.match(s.phone_words_avoid, /Love or duck/);
  const cfg = sessionConfig({ ...s, phone_voice_prompt: 'Custom voice', phone_backend_prompt: 'Custom backend' }, {});
  for (const text of [cfg.instructions, cfg.delegation.responses.instructions]) {
    assert.match(text, /YORKSHIRE VOICE/);
    assert.match(text, /- No problem/);
    assert.match(text, /Never say these:\n- Sure/);
  }
  updateSettings(db, { phone_words_use: '- Breadcake\n\n  Owt else? ', phone_words_avoid: '' });
  const guide = sessionConfig(getSettings(db), {}).instructions;
  assert.match(guide, /Words and phrases to use:\n- Breadcake\n- Owt else\?/);
  assert.doesNotMatch(guide, /Never say these/);
});

test('the greeting says good morning before noon UK time and good afternoon after, the old "Hello, Scran?" included', async () => {
  const { greetingFor } = await import('../server/phone-bridge.js');
  const s = getSettings(fresh());
  const am = new Date('2026-07-01T10:59:00Z'); // 11:59 BST
  const pm = new Date('2026-07-01T11:00:00Z'); // 12:00 BST
  const winterAm = new Date('2026-12-10T11:30:00Z'); // 11:30 GMT
  assert.equal(greetingFor(s, am), 'Good morning, Scran?');
  assert.equal(greetingFor(s, pm), 'Good afternoon, Scran?');
  assert.equal(greetingFor(s, winterAm), 'Good morning, Scran?');
  assert.equal(greetingFor({ phone_greeting: 'Hello, Scran?' }, pm), 'Good afternoon, Scran?');
  assert.equal(greetingFor({ phone_greeting: 'Hiya, Scran?' }, pm), 'Hiya, Scran?');
  const cfg = sessionConfig(s, {}, null, pm);
  assert.match(cfg.instructions, /"Good afternoon, Scran\?"/);
  assert.match(cfg.input[0].content[0].text, /exactly: "Good afternoon, Scran\?"/);
});

test("Scran's own numbers are never turned away by a cap, but still get one call at a time", async () => {
  const { callAllowed } = await import('../server/phone-limits.js');
  const db = fresh();
  const NOW = new Date('2026-12-10T09:00:00Z');
  updateSettings(db, { phone_cap_calls_per_caller: 1, phone_cap_calls_per_day: 1, phone_cap_exempt_numbers: '07700 900123, +441709000000' });
  db.prepare("INSERT INTO phone_calls (call_id, caller, started_at, ended_at) VALUES ('c1', '+447700900123', ?, ?)").run('2026-12-10T08:00:00Z', '2026-12-10T08:05:00Z');
  assert.equal(callAllowed(db, '+447700900123', [], NOW).ok, true);
  assert.match(callAllowed(db, '+447700900999', [], NOW).reason, /calls in the last 24 hours/);
  assert.match(callAllowed(db, '+447700900123', ['+447700900123'], NOW).reason, /already on the line/);
});

test('Phone settings save with a spend cap and order check over £10, and long word lists are kept', () => {
  const db = fresh();
  updateSettings(db, { phone_cap_spend_pence: 2500, phone_order_check_pence: 6000, phone_cap_calls_per_caller: 10 });
  const long = Array.from({ length: 30 }, (_, i) => `Word number ${i}`).join('\n');
  updateSettings(db, { phone_words_use: long });
  const s = getSettings(db);
  assert.equal(s.phone_cap_spend_pence, 2500); assert.equal(s.phone_order_check_pence, 6000);
  assert.equal(s.phone_words_use, long);
  assert.throws(() => updateSettings(db, { phone_cap_calls_per_caller: 5000 }), /whole number/);
});

test('a bacon sandwich on its own is asked through like the counter: breadcake size first, then butter, then the rest', () => {
  const db = fresh();
  const item = (mods) => ({ product_id: String(bacon(db).id), variation_id: null, quantity: 1, modifiers: mods, special_instructions: null });
  const bare = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [item([])] });
  assert.equal(bare.ask_now, 'Is that on a regular or large breadcake?');
  assert.match(bare.ask_now_note, /Bacon Sandwich: ask exactly this now/);
  const groups = bacon(db).modifier_groups;
  const regular = groups[0].modifiers.find((m) => /^Regular Breadcake/.test(m.name));
  const withBread = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [item([{ modifier_id: String(regular.id), quantity: 1 }])] });
  assert.equal(withBread.ask_now, 'Would you like Lurpack butter?');
  const butter = groups[1].modifiers.find((m) => m.name === 'Butter');
  const next = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [item([{ modifier_id: String(regular.id), quantity: 1 }, { modifier_id: String(butter.id), quantity: 1 }])] });
  assert.equal(next.valid, true);
  assert.equal(next.ask_now, 'How would you like your bacon cooked?');
});

test('more than 10 of one item gets "Nah then, are you taking the mick?" and no basket', () => {
  const db = fresh();
  const many = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [{ ...baconItem(db), quantity: 6 }, { ...baconItem(db), quantity: 5 }] });
  assert.equal(many.valid, false); assert.equal(many.basket_reference, null);
  const e = many.errors.find((x) => x.code === 'too_many');
  assert.equal(e.quantity, 11); assert.match(e.message, /Nah then, are you taking the mick\?/);
  assert.equal(run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [{ ...baconItem(db), quantity: 10 }] }).valid, true);
});

test('both prompts carry the silly-order line, with the till\'s limit', () => {
  const s = getSettings(fresh());
  const cfg = sessionConfig({ ...s, phone_voice_prompt: 'Custom voice' }, {});
  for (const t of [cfg.instructions, cfg.delegation.responses.instructions]) {
    assert.match(t, /more than 10 of any one item/);
    assert.match(t, /Nah then, are you taking the mick\? Have you got a serious order or are you just messing with me\?/);
  }
  assert.doesNotMatch(sessionConfig({ ...s, phone_max_item_quantity: 0 }, {}).instructions, /SILLY ORDERS/);
});

test('silly orders get three strikes on a call: the mick, the bike, then "Get thee sen off" and hang up', () => {
  const db = fresh();
  const silly = (callId) => runPhoneFunction(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [{ ...baconItem(db), quantity: 500 }] }, { callId, now: new Date() })
    .errors.find((e) => e.code === 'too_many');
  assert.match(silly('callA').message, /taking the mick/);
  assert.match(silly('callA').message, /get on thee bike/);
  const third = silly('callA');
  assert.match(third.message, /Get thee sen off\./); assert.match(third.message, /end_call/);
  assert.match(silly('callB').message, /taking the mick/, 'a new call starts again');
  const prompt = sessionConfig(getSettings(db), {}).instructions;
  assert.match(prompt, /2nd silly order: say exactly "Look, I haven't got time to mess about\. Either place a serious order or get on thee bike\."/);
  assert.match(prompt, /3rd silly order: say exactly "Get thee sen off\." then end the call/);
});

test('the backend starts each call with the live menu, so the first item needs no get_menu round trip', async () => {
  const { menuForPrompt } = await import('../server/phone-agent.js');
  const db = fresh();
  const menu = menuForPrompt(db);
  assert.match(menu, /Bacon Sandwich/); assert.doesNotMatch(menu, /3 rashers/, 'descriptions left out to keep it short');
  const cfg = sessionConfig(getSettings(db), {}, null, new Date(), menu);
  assert.match(cfg.delegation.responses.instructions, /THE MENU, live from the till[\s\S]*Bacon Sandwich/);
  assert.doesNotMatch(cfg.instructions, /THE MENU/, 'the voice prompt stays short');
  assert.match(cfg.instructions, /never reply "OK, got that", "no problem"/);
});

test('a bacon sandwich gives every question in one till call, in the counter order, and the backend reasons at low', () => {
  const db = fresh();
  const r = run(db, 'calculate_order', { order_type: 'collection', postcode: null, items: [{ product_id: String(bacon(db).id), variation_id: null, quantity: 1, modifiers: [], special_instructions: null }] });
  assert.deepEqual(r.questions.map((q) => q.question), ['Is that on a regular or large breadcake?', 'Would you like Lurpack butter?', 'How would you like your bacon cooked?', 'Do you want to add anything?', 'Would you like any sauce?']);
  assert.deepEqual(r.questions.map((q) => q.required), [true, true, false, false, false]);
  assert.ok(r.questions[0].options.some((o) => /Large Breadcake/.test(o.name)), 'options and ids come with each question');
  assert.match(r.questions_note, /do not call calculate_order between answers/);
  assert.equal(r.ask_now, 'Is that on a regular or large breadcake?');
  const cfg = sessionConfig({ ...getSettings(db), phone_backend_prompt: 'Custom backend' }, {});
  assert.equal(cfg.delegation.responses.reasoning.effort, 'low');
  assert.match(cfg.delegation.responses.instructions, /ITEM QUESTIONS/, 'even with a custom backend prompt');
  assert.equal(sessionConfig(getSettings(db), { OPENAI_BACKEND_REASONING: 'medium' }).delegation.responses.reasoning.effort, 'medium');
});

test('the call summary shows how long the caller waited after each thing they said', async () => {
  const db = fresh(); updateSettings(db, { phone_agent_enabled: true });
  let t = NOW.getTime();
  const bridge = createPhoneBridge(db, { env: { OPENAI_API_KEY: 'sk-test', OPENAI_WEBHOOK_SECRET: SECRET }, WebSocket: FakeWs, now: () => new Date(t), log: { error() {}, log() {} },
    fetchImpl: async () => ({ ok: true, text: async () => '' }) });
  const { raw, headers } = signed({ type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_w', sip_headers: [{ name: 'From', value: 'sip:+447700900555@x' }] } }, 'wh_w');
  await bridge.handleWebhook(raw, headers);
  const ws = FakeWs.last;
  const say = (type, delta) => ws.emit('message', Buffer.from(JSON.stringify({ type, delta })));
  say('session.input_transcript.delta', 'A bacon sandwich please'); t += 4200;
  say('session.output_transcript.delta', 'Is that on a regular or large breadcake?'); t += 3000;
  say('session.input_transcript.delta', 'Large'); t += 1500;
  say('session.output_transcript.delta', 'Would you like Lurpack butter?');
  ws.emit('close', 1006, Buffer.from(''));
  const sum = db.prepare('SELECT detail FROM phone_line_log WHERE step LIKE ?').get('What happened during the call from +447700900555%').detail;
  assert.match(sum, /Waits after the caller spoke: 4\.2s, 1\.5s \(longest 4\.2s, average 2\.9s\)/);
});

test('diagnostics feed: needs its own token, masks callers', async () => {
  const { diagAllowed, phoneDiagnostics } = await import('../server/phone-admin.js');
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update('secret-token').digest('hex');
  const req = (h) => ({ get: (k) => (k === 'authorization' ? h : undefined) });
  assert.equal(diagAllowed(req('Bearer secret-token'), { PHONE_DIAG_TOKEN_SHA256: hash }), true);
  assert.equal(diagAllowed(req('Bearer wrong'), { PHONE_DIAG_TOKEN_SHA256: hash }), false);
  assert.equal(diagAllowed(req(''), { PHONE_DIAG_TOKEN_SHA256: hash }), false);
  assert.equal(diagAllowed(req('Bearer secret-token'), { PHONE_DIAG_TOKEN_SHA256: '' }), false, "'' turns it off");
  const db = openDb(':memory:'); importMenu(db, seed);
  const app = createApp(db, undefined, undefined, { phone: { apiKey: 'k', now: () => NOW } });
  db.prepare("INSERT INTO phone_calls (call_id, caller, started_at, summary) VALUES ('d1', '+447700900123', ?, 'Waits after the caller spoke: 1.2s')").run(NOW.toISOString());
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/api/phone/diag/calls`)).status, 401, 'no token, no data (and the phone key is not asked for)');
    const d = phoneDiagnostics(db, NOW);
    assert.equal(d.calls[0].caller, '+•••••••••123');
    assert.match(d.calls[0].summary, /Waits/);
  } finally { server.close(); }
});

test('counter questions: menu labels become questions the voice can say', async () => {
  const { counterQuestion } = await import('../server/phone-agent.js');
  const g = (name, mods, min = 0) => ({ name, min_select: min, modifiers: mods.map((n) => ({ name: n })) });
  assert.equal(counterQuestion(g('Coffee Syrup', ['Vanilla', 'Hazelnut', 'Caramel'])), "Would you like any coffee syrup? We've got Vanilla, Hazelnut or Caramel.");
  assert.equal(counterQuestion(g('Milk Choice', ['Whole', 'Oat'])), "Would you like any milk? We've got Whole or Oat.");
  assert.equal(counterQuestion(g('Extra Coffee', ['Extra shot'])), 'Would you like an extra shot?');
  assert.equal(counterQuestion(g('Cream Add-on', ['Whipped cream'])), 'Would you like whipped cream?');
  assert.equal(counterQuestion(g('Portion size', ['Small', 'Large'], 1)), 'Which portion size would you like? Small or Large.');
  assert.equal(counterQuestion(g('Would you like any sauce?', ['Ketchup'])), 'Would you like any sauce?');
  assert.equal(counterQuestion(g('Regular', ['Regular breadcake', 'Large breadcake'], 1)), 'Is that on a regular or large breadcake?');
});
