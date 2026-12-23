import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDb, importMenu, getMenu, createOrder, getOrder } from '../server/db.js';
import { createApp } from '../server/app.js';
import { receiptText, printerProblem } from '../server/printer.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const coke = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke'); // £1.50

async function withApp(db, fn) {
  const events = [];
  const app = createApp(db, (type, data) => events.push([type, data]));
  const server = createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* plain text */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  try { await fn(call, events); } finally { server.close(); }
}

// The printer's side of CloudPRNT: poll, fetch, confirm
const poll = (call) => call('/api/cloudprnt', { printerMAC: '00:11:62:aa:bb:cc', statusCode: '200%20OK', status: '23 6 0 0 0 0 0 0 0 ' });

test('a cash sale pops the drawer through CloudPRNT; a card sale does not', async () => {
  const db = fresh();
  await withApp(db, async (call, events) => {
    let r = await poll(call);
    assert.deepEqual(r.json, { jobReady: false });

    r = await call('/api/orders', { order_type: 'takeaway', customer_name: 'Sam', payment_method: 'card', lines: [{ item_id: coke(db).id, quantity: 1 }] });
    assert.equal(r.status, 201);
    assert.deepEqual((await poll(call)).json, { jobReady: false });

    r = await call('/api/orders', { order_type: 'takeaway', customer_name: 'Sam', payment_method: 'cash', cash_tendered_pence: 500, taken_by: 'nick', lines: [{ item_id: coke(db).id, quantity: 1 }] });
    assert.equal(r.status, 201);
    r = await poll(call);
    assert.equal(r.json.jobReady, true);
    assert.deepEqual(r.json.mediaTypes, ['text/plain']);
    const token = r.json.jobToken;

    r = await call(`/api/cloudprnt?mac=00:11:62:aa:bb:cc&type=text/plain&token=${token}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-star-cashdrawer'), 'start');
    assert.equal(r.headers.get('x-star-cut'), 'none');

    // Fetched: not offered again while it prints
    assert.deepEqual((await poll(call)).json, { jobReady: false });
    r = await call(`/api/cloudprnt?mac=00:11:62:aa:bb:cc&code=OK&token=${token}`, undefined, 'DELETE');
    assert.equal(r.status, 200);

    r = await call('/api/printer');
    assert.equal(r.json.online, true);
    assert.equal(r.json.recent[0].status, 'done');
    assert.equal(r.json.recent[0].reason, 'cash_sale');
    assert.equal(r.json.recent[0].by, 'nick');
    assert.ok(events.some(([t, d]) => t === 'printer.job' && d.status === 'done'));
  });
});

test('No sale, paid out and cash refunds open the drawer; the drawer setting switches it off', async () => {
  const db = fresh();
  await withApp(db, async (call) => {
    await call('/api/printer/drawer', { reason: 'no_sale', by: 'eden' });
    await call('/api/cash/open', { float_pence: 10000 });
    await call('/api/cash/movements', { kind: 'paid_out', amount_pence: 250, reason: 'Milk', by: 'nick' });
    // A refused paid out doesn't open it
    await call('/api/cash/movements', { kind: 'paid_out', amount_pence: 0, reason: 'x' });
    const o = createOrder(db, { order_type: 'takeaway', customer_name: 'Sam', payment_method: 'cash', lines: [{ item_id: coke(db).id, quantity: 2 }] });
    await call(`/api/orders/${o.id}/refunds`, { amount_pence: 150, reason: 'Spilt' });
    let r = await call('/api/printer');
    assert.deepEqual(r.json.recent.map((j) => j.reason).reverse(), ['no_sale', 'paid_out', 'cash_refund']);

    await call('/api/settings', { drawer_on_cash: false }, 'PATCH');
    await call('/api/cash/movements', { kind: 'paid_in', amount_pence: 500, reason: 'Change' });
    r = await call('/api/printer');
    assert.equal(r.json.recent.length, 3);
    // No sale still works with it off: it's a button press
    await call('/api/printer/drawer', { reason: 'no_sale' });
    assert.equal((await call('/api/printer')).json.recent.length, 4);
  });
});

test('a receipt prints as text with a cut, and the confirm-by-GET style works too', async () => {
  const db = fresh();
  await withApp(db, async (call) => {
    const o = createOrder(db, { order_type: 'eat_in', customer_name: 'Sam', table_ref: '2', payment_method: 'card', lines: [{ item_id: coke(db).id, quantity: 2 }] });
    let r = await call(`/api/orders/${o.id}/print`, {});
    assert.equal(r.json.job.kind, 'receipt');
    assert.equal(r.json.online, false);
    r = await poll(call);
    r = await call(`/api/cloudprnt?mac=00:11:62:aa:bb:cc&type=text/plain&token=${r.json.jobToken}`);
    assert.equal(r.headers.get('x-star-cashdrawer'), 'none');
    assert.match(r.headers.get('x-star-cut'), /partial/);
    assert.match(r.text, /2 x Coke +3\.00/);
    assert.match(r.text, /TOTAL +3\.00/);
    assert.match(r.text, /Table 2/);
    // Some printers confirm with GET ...&delete
    r = await call(`/api/cloudprnt?mac=00:11:62:aa:bb:cc&code=200%20OK&token=${(await call('/api/printer')).json.recent[0].id}&delete`);
    assert.equal(r.status, 200);
    assert.equal((await call('/api/printer')).json.recent[0].status, 'done');
    // Asking for a type we don't make
    await call(`/api/orders/${o.id}/print`, {});
    r = await poll(call);
    assert.equal((await call(`/api/cloudprnt?mac=x&type=image/png&token=${r.json.jobToken}`)).status, 415);
  });
});

test('a failed print is reported to the tills', async () => {
  const db = fresh();
  await withApp(db, async (call, events) => {
    await call('/api/printer/drawer', { reason: 'no_sale' });
    const { json } = await poll(call);
    await call(`/api/cloudprnt?mac=m&type=text/plain&token=${json.jobToken}`);
    await call(`/api/cloudprnt?mac=m&code=410%20Paper%20Out&token=${json.jobToken}`, undefined, 'DELETE');
    const p = events.find(([t]) => t === 'printer.problem');
    assert.ok(p);
    assert.match(p[1].message, /Out of paper/);
    assert.equal((await call('/api/printer')).json.recent[0].status, 'failed');
  });
});

test('a drawer job the printer never collected is dropped after a minute, so the drawer never pops later', async () => {
  const db = fresh();
  await withApp(db, async (call) => {
    await call('/api/printer/drawer', { reason: 'no_sale' });
    db.prepare("UPDATE print_jobs SET created_at = ?").run(new Date(Date.now() - 61000).toISOString());
    assert.deepEqual((await poll(call)).json, { jobReady: false });
    assert.equal((await call('/api/printer')).json.recent[0].status, 'expired');
  });
});

test('receipt text fits the paper width and has the VAT lines', () => {
  const db = fresh();
  const o = getOrder(db, createOrder(db, { order_type: 'takeaway', customer_name: 'Sam', payment_method: 'cash', cash_tendered_pence: 1000, lines: [{ item_id: coke(db).id, quantity: 3 }] }).id);
  const t = receiptText(o, { business_name: 'Scran', business_address: '1 High St\nRotherham', vat_number: 'GB123' }, 42);
  for (const line of t.split('\n')) assert.ok(line.length <= 42, `too wide: "${line}"`);
  assert.match(t, /VAT receipt/);
  assert.match(t, /VAT reg\. no\. GB123/);
  assert.match(t, /Change +5\.50/);
  assert.equal(printerProblem('200 OK'), null);
  assert.equal(printerProblem('420 Cover Open'), 'The cover is open');
});

test('a receipt drawn by the till prints as a PNG with no dithering; junk is refused', async () => {
  const db = fresh();
  await withApp(db, async (call) => {
    const o = createOrder(db, { order_type: 'takeaway', customer_name: 'Sam', payment_method: 'card', lines: [{ item_id: coke(db).id, quantity: 1 }] });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of the picture')]);
    let r = await call(`/api/orders/${o.id}/print`, { png: png.toString('base64') });
    assert.equal(r.status, 200);
    r = await poll(call);
    assert.deepEqual(r.json.mediaTypes, ['image/png']);
    r = await call(`/api/cloudprnt?mac=m&type=image/png&token=${r.json.jobToken}`);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('x-star-imageditherpattern'), 'none');
    assert.match(r.headers.get('x-star-cut'), /partial/);
    r = await call(`/api/orders/${o.id}/print`, { png: Buffer.from('not a png').toString('base64') });
    assert.equal(r.status, 400);
  });
});
