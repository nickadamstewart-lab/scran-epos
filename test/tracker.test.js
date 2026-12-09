import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, createCustomer, getOrder } from '../server/db.js';
import { createApp } from '../server/app.js';
import { trackToken } from '../server/tracker.js';
import { createSms, readyText, toE164 } from '../server/sms.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
const item = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);

async function setup() {
  const db = openDb(':memory:'); importMenu(db, seed);
  const texts = [];
  const sms = { provider: 'fake', async send(to, body) { texts.push({ to, body }); return { id: 'SM1', status: 'sent' }; } };
  const events = [];
  const server = createServer(createApp(db, (type, data) => events.push({ type, data }), { mode: 'manual' }, { sms }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.text(), type };
  };
  const order = (extra = {}) => createOrder(db, { customer_name: 'Alex Smith', order_type: 'takeaway', payment_method: 'cash', ...extra,
    lines: [{ item_id: item(db, 'Hash Brown').id, quantity: 2 }, { item_id: item(db, 'Latte').id }] });
  return { db, server, call, order, texts, events };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test('after payment the customer display gets a tracker token; the tracker follows the KDS', async () => {
  const { db, server, call, order } = await setup();
  const o = order();
  const d = await call('POST', '/api/display', { view: 'paid', order_id: o.id, order_number: o.number, customer_name: 'Alex Smith' });
  assert.equal(d.body.track_token, trackToken(db, o.id));
  // A display post can't get a token for a different order than the number it shows
  assert.equal((await call('POST', '/api/display', { view: 'paid', order_id: o.id, order_number: o.number + 1 })).body.track_token, null);

  const t = d.body.track_token;
  let v = (await call('GET', `/api/track/${t}`)).body;
  assert.equal(v.stage, 'placed'); assert.equal(v.number, o.number); assert.equal(v.name, 'Alex');
  assert.equal(v.items_total, 2); assert.equal(v.can_join, true); assert.equal(v.member, null);
  assert.equal(JSON.stringify(v).includes('Smith'), false, 'first name only');

  await call('POST', `/api/kds/orders/${o.id}/claim`, { screen: 'kitchen', staff_id: 'brendan' });
  v = (await call('GET', `/api/track/${t}`)).body;
  assert.equal(v.stage, 'started'); assert.deepEqual(v.chefs, ['Brendan']);

  await call('POST', `/api/kds/orders/${o.id}/lines`, { line_ids: [o.lines[0].id], done: true });
  v = (await call('GET', `/api/track/${t}`)).body;
  assert.equal(v.stage, 'cooking'); assert.equal(v.items_done, 1);

  // Staff can keep their names off customers' phones
  await call('PATCH', '/api/settings', { chef_names_on_tracker: false });
  assert.deepEqual((await call('GET', `/api/track/${t}`)).body.chefs, []);

  await call('POST', `/api/kds/orders/${o.id}/lines`, { done: true });
  v = (await call('GET', `/api/track/${t}`)).body;
  assert.equal(v.stage, 'ready'); assert.ok(v.ready_at);
  server.close();
});

test('tracker links can not be guessed or altered', async () => {
  const { db, server, call, order } = await setup();
  const a = order(); const b = order();
  const ta = trackToken(db, a.id);
  assert.equal((await call('GET', `/api/track/${b.id}-${ta.split('-')[1]}`)).status, 404);
  assert.equal((await call('GET', `/api/track/${a.id}`)).status, 404);
  assert.equal((await call('GET', `/api/track/${ta.slice(0, -1)}x`)).status, ta.endsWith('x') ? 200 : 404);
  assert.equal((await call('GET', `/api/track/${ta}`)).status, 200);
  server.close();
});

test('joining loyalty from the phone puts the order on the new member; an existing number is added without naming them', async () => {
  const { db, server, call, order, events } = await setup();
  const o = order(); const t = trackToken(db, o.id);
  assert.equal((await call('POST', `/api/track/${t}/join`, { name: 'Alex', phone: '123' })).status, 400);
  const j = await call('POST', `/api/track/${t}/join`, { name: 'Alex', phone: '07700 900123', marketing_ok: true });
  assert.equal(j.status, 200); assert.equal(j.body.joined, 'new');
  assert.equal(j.body.member.first_name, 'Alex'); assert.equal(j.body.can_join, false);
  assert.ok(getOrder(db, o.id).customer_id);
  assert.equal(events.at(-1).type, 'order.updated');
  assert.equal((await call('POST', `/api/track/${t}/join`, { name: 'Alex', phone: '07700 900123' })).status, 400, 'once per order');

  createCustomer(db, { name: 'Jordan Private', phone: '07700 900999' });
  const o2 = order(); const t2 = trackToken(db, o2.id);
  const j2 = await call('POST', `/api/track/${t2}/join`, { name: 'Someone', phone: '07700900999' });
  assert.equal(j2.body.joined, 'existing');
  assert.equal(JSON.stringify(j2.body).includes('Jordan'), false, 'never reveals who a number belongs to');
  server.close();
});

test('order-ready texts: only loyalty members, takeaway or collection, setting on, once, and they can opt out', async () => {
  const { db, server, call, order, texts } = await setup();
  const m = createCustomer(db, { name: 'Alex', phone: '07700 900123' });
  const a = order({ customer_id: m.id });
  await call('POST', `/api/kds/orders/${a.id}/lines`, { done: true });
  await settle();
  assert.equal(texts.length, 0, 'off until switched on');

  await call('PATCH', '/api/settings', { ready_texts: true });
  const b = order({ customer_id: m.id });
  assert.equal((await call('GET', `/api/track/${trackToken(db, b.id)}`)).body.texts.on, true);
  await call('POST', `/api/kds/orders/${b.id}/lines`, { done: true });
  await settle();
  assert.deepEqual(texts, [{ to: '07700900123', body: readyText('Alex', b.number) }]);
  // Back to preparing and ready again: still one text
  await call('POST', `/api/kds/orders/${b.id}/lines`, { line_ids: [b.lines[0].id], done: false });
  await call('POST', `/api/kds/orders/${b.id}/lines`, { done: true });
  await settle();
  assert.equal(texts.length, 1);
  assert.equal((await call('GET', `/api/track/${trackToken(db, b.id)}`)).body.texts.sent, true);

  const eatIn = order({ customer_id: m.id, order_type: 'eat_in' });
  const noMember = order();
  const optedOut = order({ customer_id: m.id, order_type: 'collection' });
  await call('PATCH', `/api/track/${trackToken(db, optedOut.id)}`, { text_when_ready: false });
  for (const o of [eatIn, noMember, optedOut]) await call('POST', `/api/kds/orders/${o.id}/lines`, { done: true });
  await settle();
  assert.equal(texts.length, 1);
  server.close();
});

test('without an SMS provider nothing is sent, only logged', async () => {
  const sms = createSms({});
  assert.equal(sms.provider, 'none');
  assert.equal((await sms.send('07700900123', 'hi')).status, 'not_sent');
  assert.equal(toE164('07700900123'), '+447700900123');
  assert.ok(readyText('Alex', 42).length <= 160);
  // Twilio only with every key set; the request goes to Twilio's Messages API
  const calls = [];
  const tw = createSms({ SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM: 'Scran' },
    async (url, opts) => { calls.push({ url, opts }); return { ok: true, json: async () => ({ sid: 'SMx' }) }; });
  assert.equal(tw.provider, 'twilio');
  assert.deepEqual(await tw.send('07700900123', 'Ready'), { id: 'SMx', status: 'sent' });
  assert.match(calls[0].url, /Accounts\/AC1\/Messages\.json$/);
  assert.equal(calls[0].opts.body.get('To'), '+447700900123');
});

test('the cafe board shows chef names only when switched on, and never surnames', async () => {
  const { server, call, order } = await setup();
  const o = order();
  await call('POST', `/api/kds/orders/${o.id}/claim`, { screen: 'kitchen', staff_id: 'brendan' });
  let tile = (await call('GET', '/api/board')).body.find((x) => x.id === o.id);
  assert.equal(tile.chefs, undefined); assert.equal(tile.name, 'Alex');
  await call('PATCH', '/api/settings', { chef_names_on_board: true });
  tile = (await call('GET', '/api/board')).body.find((x) => x.id === o.id);
  assert.deepEqual(tile.chefs, ['Brendan']);
  server.close();
});

test('QR codes are SVG, for web addresses only', async () => {
  const { server, call } = await setup();
  const r = await call('GET', `/api/qr.svg?text=${encodeURIComponent('https://scran.cafe/till/track.html?o=1-abcdefghijkl')}`);
  assert.equal(r.status, 200); assert.match(r.type, /image\/svg\+xml/); assert.match(r.body, /^<svg/);
  assert.equal((await call('GET', '/api/qr.svg?text=javascript:alert(1)')).status, 400);
  server.close();
});
