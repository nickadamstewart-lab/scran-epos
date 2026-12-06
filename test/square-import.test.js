import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, createOrder, createCustomer, getCustomer, customerInsight, sausageLedger } from '../server/db.js';
import { squareClient, fetchSquareLoyalty, checkProgram, planImport, summarise, toCsv, applyImport } from '../server/square-import.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); return db; }
const coke = (db) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === 'Coke');
const IMPORT_DAY = new Date('2026-12-10T21:00:00Z');

const PROGRAM = {
  id: 'prog1',
  accrual_rules: [{ accrual_type: 'SPEND', points: 1, spend_data: { amount_money: { amount: 1000, currency: 'GBP' } } }],
  reward_tiers: [{ id: 't1', points: 5, name: '£5 off' }],
};

// A pretend Square account: 4 loyalty members across two pages, rewards and points history
function fakeSquare() {
  const calls = [];
  const accounts = [
    { id: 'LA1', customer_id: 'C1', mapping: { phone_number: '+447700900111' }, balance: 3, lifetime_points: 23, enrolled_at: '2024-03-02T10:00:00Z' },
    { id: 'LA2', customer_id: 'C2', mapping: { phone_number: '+447700900222' }, balance: 2, lifetime_points: 12, enrolled_at: '2025-01-05T10:00:00Z' }, // + an unused 5-point reward
    { id: 'LA3', customer_id: 'C3', mapping: { phone_number: '+12025550123' }, balance: 4, lifetime_points: 4 }, // US phone
    { id: 'LA4', customer_id: 'C4', mapping: { phone_number: '+447700900444' }, balance: 0, lifetime_points: 1, enrolled_at: '2026-06-01T10:00:00Z' }, // no name
  ];
  const customers = {
    C1: { id: 'C1', given_name: 'Dave', family_name: 'Jones', email_address: 'Dave@Example.com', preferences: { email_unsubscribed: false } },
    C2: { id: 'C2', given_name: 'Sue', family_name: 'Smith', email_address: 'sue@example.com', preferences: { email_unsubscribed: true } },
    C3: { id: 'C3', given_name: 'Al' },
    C4: { id: 'C4' },
  };
  const events = [
    { type: 'ACCUMULATE_POINTS', loyalty_account_id: 'LA1', created_at: '2026-11-28T12:00:00Z', accumulate_points: { points: 2 } },
    { type: 'CREATE_REWARD', loyalty_account_id: 'LA2', created_at: '2026-11-20T12:00:00Z' },
    { type: 'ACCUMULATE_POINTS', loyalty_account_id: 'LA1', created_at: '2026-10-01T12:00:00Z', accumulate_points: { points: 1 } },
    { type: 'ACCUMULATE_POINTS', loyalty_account_id: 'LA2', created_at: '2026-09-01T12:00:00Z', accumulate_points: { points: 3 } },
  ];
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  let throttled = false;
  const fetchImpl = async (url, opts) => {
    const path = url.replace('https://connect.squareup.com', '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ method: opts.method, path, body, auth: opts.headers.Authorization });
    if (path === '/v2/loyalty/programs/main') return json({ program: PROGRAM });
    if (path === '/v2/loyalty/accounts/search') {
      if (!throttled) { throttled = true; return json({ errors: [{ code: 'RATE_LIMITED' }] }, 429); }
      return body.cursor ? json({ loyalty_accounts: accounts.slice(2) }) : json({ loyalty_accounts: accounts.slice(0, 2), cursor: 'p2' });
    }
    if (path === '/v2/loyalty/rewards/search') return json({ rewards: [
      { id: 'R1', loyalty_account_id: 'LA2', status: 'ISSUED', points: 5 },
      { id: 'R0', loyalty_account_id: 'LA1', status: 'REDEEMED', points: 5 },
    ] });
    if (path === '/v2/customers/bulk-retrieve') return json({ responses: Object.fromEntries(body.customer_ids.map((id) => [id, { customer: customers[id] }])) });
    if (path === '/v2/loyalty/events/search') return body.cursor ? json({ events: events.slice(2) }) : json({ events: events.slice(0, 2), cursor: 'e2' });
    return json({ errors: [{ detail: `unexpected ${path}` }] }, 404);
  };
  return { calls, fetchImpl };
}

async function squareData() {
  const sq = fakeSquare();
  const call = squareClient({ token: 'TOKEN', fetchImpl: sq.fetchImpl, wait: async () => {} });
  return { sq, data: await fetchSquareLoyalty(call) };
}

test('reads accounts, customers, unused rewards and history from Square, every page, and only reads', async () => {
  const { sq, data } = await squareData();
  assert.equal(data.accounts.length, 4);
  assert.deepEqual(data.rewards.map((r) => r.id), ['R1']); // only rewards not yet used
  assert.equal(data.customers.C1.given_name, 'Dave');
  assert.equal(data.events.length, 3); // points earned only
  assert.ok(sq.calls.every((c) => c.auth === 'Bearer TOKEN'));
  // Searches are POSTs but none of them changes anything on Square
  assert.deepEqual([...new Set(sq.calls.map((c) => c.path))].sort(), ['/v2/customers/bulk-retrieve', '/v2/loyalty/accounts/search', '/v2/loyalty/events/search', '/v2/loyalty/programs/main', '/v2/loyalty/rewards/search']);
  assert.equal(sq.calls.filter((c) => c.path === '/v2/loyalty/accounts/search').length, 3); // slowed down once, then two pages
  assert.deepEqual(checkProgram(data.program), []);
  assert.equal(checkProgram({ ...PROGRAM, accrual_rules: [{ accrual_type: 'VISIT', points: 1 }] }).length, 1);
});

test('the plan: 1 point = 1 sausage, unused rewards come back, non-UK phones skipped, existing members merged', async () => {
  const { data } = await squareData();
  const rows = planImport(data, [{ id: 9, name: 'Susan S', phone: '07700900222', email: null }], IMPORT_DAY);
  const by = Object.fromEntries(rows.map((r) => [r.square_loyalty_id, r]));
  assert.deepEqual([by.LA1.action, by.LA1.name, by.LA1.phone, by.LA1.sausages, by.LA1.email, by.LA1.marketing_ok, by.LA1.square_visits, by.LA1.square_last_visit],
    ['create', 'Dave Jones', '07700900111', 3, 'dave@example.com', true, 2, '2026-11-28T12:00:00Z']);
  assert.deepEqual([by.LA2.action, by.LA2.name, by.LA2.sausages, by.LA2.marketing_ok, by.LA2.till_customer_id], ['merge', 'Susan S', 7, false, 9]);
  assert.equal(by.LA3.action, 'skip');
  assert.match(by.LA3.reason, /UK phone/);
  assert.deepEqual([by.LA4.name, by.LA4.named, by.LA4.marketing_ok], ['Square member 0444', false, false]);
  assert.equal(by.LA1.expires, '2027-03-10'); // a fresh 3 months from the import
  assert.deepEqual(summarise(rows), { accounts: 4, create: 2, merge: 1, skip: 1, sausages: 10, reward_ready: 1, unused_rewards_returned: 1, no_name: 1, marketing_ok: 1 });
  const csv = toCsv(rows);
  assert.match(csv.split('\n')[0], /^action,reason,name,phone/);
  assert.equal(csv.trim().split('\n').length, 5);
  assert.match(toCsv([{ name: '=HYPERLINK("x")' }]), /"'=HYPERLINK\(""x""\)"/); // not run as a formula
});

test('importing gives members their sausages for 3 months, keeps their Square history, and only happens once', async () => {
  const { data } = await squareData();
  const db = fresh();
  const sue = createCustomer(db, { name: 'Susan S', phone: '07700 900222' });
  const rows = planImport(data, [sue], IMPORT_DAY);
  assert.deepEqual(applyImport(db, rows, IMPORT_DAY), { created: 2, merged: 1, already: 0, skipped: 1 });
  assert.deepEqual(applyImport(db, rows, IMPORT_DAY), { created: 0, merged: 0, already: 3, skipped: 1 });

  const dave = getCustomer(db, db.prepare("SELECT id FROM customers WHERE phone = '07700900111'").get().id, IMPORT_DAY);
  assert.deepEqual([dave.name, dave.email, dave.marketing_ok, dave.sausages, dave.square_since, dave.square_sausages_earned, dave.square_visits],
    ['Dave Jones', 'dave@example.com', true, 3, '2024-03-02T10:00:00Z', 23, 2]);
  assert.deepEqual(dave.next_expiry, { count: 3, at: '2027-03-10T21:00:00.000Z' });
  const sueNow = getCustomer(db, sue.id, IMPORT_DAY);
  assert.deepEqual([sueNow.name, sueNow.email, sueNow.sausages, sueNow.reward_ready], ['Susan S', 'sue@example.com', 7, true]);
  // Gone 3 months later
  assert.equal(getCustomer(db, dave.id, new Date('2027-03-11T00:00:00Z')).sausages, 0);

  // Sue spends her reward on the new till: the imported sausages are used first, oldest first
  const order = createOrder(db, { customer_name: 'Sue', customer_id: sue.id, use_loyalty_reward: true, order_type: 'takeaway', payment_method: 'cash',
    lines: [{ item_id: coke(db).id, quantity: 4 }] }, new Date('2026-12-11T10:00:00Z'));
  assert.equal(order.loyalty_reward_pence, 500);
  assert.equal(getCustomer(db, sue.id, new Date('2026-12-11T11:00:00Z')).sausages, 2);
});

test('adjustments in the ledger: added sausages expire like earned ones, taken ones come off the oldest', () => {
  const r = sausageLedger([], new Date('2026-12-20T00:00:00Z'), [
    { sausages: 2, at: '2026-10-01T00:00:00Z' }, { sausages: 3, at: '2026-12-01T00:00:00Z' }, { sausages: -1, at: '2026-12-05T00:00:00Z' },
  ]);
  assert.deepEqual([r.sausages, r.next_expiry], [4, { count: 1, at: '2027-01-01T00:00:00.000Z' }]);
});

test('Welcome back for an imported member on their first visit to the new till', async () => {
  const { data } = await squareData();
  const db = fresh();
  applyImport(db, planImport(data, [], IMPORT_DAY), IMPORT_DAY);
  const id = db.prepare("SELECT id FROM customers WHERE phone = '07700900111'").get().id;
  const o = createOrder(db, { customer_name: 'Dave', customer_id: id, order_type: 'takeaway', payment_method: 'cash', lines: [{ item_id: coke(db).id }] }, new Date('2026-12-11T10:00:00Z'));
  const i = customerInsight(db, o.id);
  assert.equal(i.first_visit, false);
  assert.deepEqual(i.square, { since: '2024-03-02T10:00:00Z', sausages_earned: 23, visits: 2, last_visit_at: '2026-11-28T12:00:00Z' });
  assert.equal(i.last_visit_at, '2026-11-28T12:00:00Z');
  assert.equal(i.visits, 1);
});
