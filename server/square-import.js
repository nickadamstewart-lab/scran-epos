// Moves Square Loyalty members into the till's own loyalty (sausages).
//
// Square's rules were the same as ours (1 point per full £10 in one order, 5 points = £5 off), so 1 Square point
// becomes 1 sausage. A reward already unlocked on Square but not used yet gives its points back as sausages.
// Imported sausages last 3 months from the day of the import, like freshly earned ones.
//
// Three steps, so it can be checked before anything changes:
//   fetchSquareLoyalty()  reads from Square only (Loyalty and Customers APIs); it never changes anything on Square
//   planImport()          works out what each member becomes on the till; changes nothing
//   applyImport()         writes the plan into the till's database, in one transaction. Running it again skips
//                         members already imported (each Square account is imported once, by its id).
import { LOYALTY, normalisePhone, sausageExpiry } from './db.js';

const BASES = { production: 'https://connect.squareup.com', sandbox: 'https://connect.squareupsandbox.com' };

/** A Square API caller that waits and retries when Square says to slow down. */
export function squareClient({ token, environment = 'production', fetchImpl = globalThis.fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const base = BASES[environment] || BASES.production;
  return async function call(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(base + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 5) { await wait(1000 * 2 ** attempt); continue; }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Square ${method} ${path}: ${json.errors?.map((e) => e.detail || e.code).join('; ') || `HTTP ${res.status}`}`);
      return json;
    }
  };
}

/** Every page of a Square search: `key` is the list in each answer. */
async function allPages(call, path, body, key) {
  const out = [];
  let cursor;
  do {
    const page = await call('POST', path, { ...body, ...(cursor ? { cursor } : {}) });
    out.push(...(page[key] || []));
    cursor = page.cursor;
  } while (cursor);
  return out;
}

/**
 * Reads everything the import needs from Square. Read-only.
 * history: false skips the points history (visits and last visit), which is the slowest part.
 */
export async function fetchSquareLoyalty(call, { history = true, log = () => {} } = {}) {
  const { program } = await call('GET', '/v2/loyalty/programs/main');
  log('Reading loyalty accounts…');
  const accounts = await allPages(call, '/v2/loyalty/accounts/search', { limit: 200 }, 'loyalty_accounts');
  log(`${accounts.length} loyalty accounts. Reading unused rewards…`);
  const rewards = (await allPages(call, '/v2/loyalty/rewards/search', { limit: 30 }, 'rewards')).filter((r) => r.status === 'ISSUED');
  log(`${rewards.length} unused rewards. Reading customer profiles…`);
  const ids = [...new Set(accounts.map((a) => a.customer_id).filter(Boolean))];
  const customers = {};
  for (let i = 0; i < ids.length; i += 100) {
    const { responses = {} } = await call('POST', '/v2/customers/bulk-retrieve', { customer_ids: ids.slice(i, i + 100) });
    for (const [id, r] of Object.entries(responses)) if (r.customer) customers[id] = r.customer;
  }
  let events = null;
  if (history) {
    log('Reading points history (this can take a few minutes)…');
    events = (await allPages(call, '/v2/loyalty/events/search', { limit: 30 }, 'events'))
      .filter((e) => e.type === 'ACCUMULATE_POINTS')
      .map((e) => ({ loyalty_account_id: e.loyalty_account_id, created_at: e.created_at, points: e.accumulate_points?.points ?? 0 }));
  }
  return { fetched_at: new Date().toISOString(), program, accounts, rewards, customers, events };
}

/** Does Square's programme match ours? Returns warnings (empty when it matches). */
export function checkProgram(program) {
  const warnings = [];
  if (!program) return ['Could not read the Square loyalty programme'];
  const spend = (program.accrual_rules || []).filter((r) => r.accrual_type === 'SPEND');
  const ok = spend.length === 1 && spend[0].points === 1 && spend[0].spend_data?.amount_money?.amount === LOYALTY.min_spend_pence;
  if (!ok) warnings.push(`Square's points rule isn't "1 point per £${LOYALTY.min_spend_pence / 100}": ${JSON.stringify(program.accrual_rules)}`);
  const tiers = (program.reward_tiers || []).map((t) => t.points);
  if (!tiers.includes(LOYALTY.sausages_for_reward)) warnings.push(`No Square reward costs ${LOYALTY.sausages_for_reward} points (rewards cost: ${tiers.join(', ') || 'none'})`);
  return warnings;
}

const nameOf = (c, phone) => {
  const full = [c?.given_name, c?.family_name].map((s) => (s || '').trim()).filter(Boolean).join(' ');
  return (full || c?.nickname?.trim() || c?.company_name?.trim() || `Square member ${phone.slice(-4)}`).slice(0, 40);
};

/**
 * What each Square member becomes on the till. `existing` is the till's members ({id, name, phone, email}).
 * Each row: action create | merge (same phone already on the till) | skip, with the reason for a skip.
 */
export function planImport(data, existing = [], now = new Date()) {
  const byPhone = new Map(existing.map((c) => [c.phone, c]));
  const pending = new Map();
  for (const r of data.rewards || []) pending.set(r.loyalty_account_id, (pending.get(r.loyalty_account_id) || 0) + (r.points || 0));
  const history = new Map();
  for (const e of data.events || []) {
    const h = history.get(e.loyalty_account_id) || { visits: 0, last: null };
    if (e.points > 0) { h.visits++; if (!h.last || e.created_at > h.last) h.last = e.created_at; }
    history.set(e.loyalty_account_id, h);
  }
  const seen = new Set();
  const rows = (data.accounts || []).map((a) => {
    const c = data.customers?.[a.customer_id] || null;
    const rawPhone = a.mapping?.phone_number || c?.phone_number || '';
    const phone = normalisePhone(rawPhone);
    const balance = Math.max(0, a.balance || 0);
    const held = pending.get(a.id) || 0;
    const h = data.events ? history.get(a.id) || { visits: 0, last: null } : null;
    const email = (c?.email_address || '').trim().toLowerCase() || null;
    const row = {
      square_loyalty_id: a.id,
      square_customer_id: a.customer_id || null,
      name: nameOf(c, phone || rawPhone || '????'),
      named: !!(c?.given_name || c?.family_name || c?.nickname || c?.company_name),
      phone,
      square_phone: rawPhone,
      email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
      // Only people who can be emailed on Square: they have an email and haven't unsubscribed
      marketing_ok: !!email && c?.preferences?.email_unsubscribed === false,
      square_balance: a.balance || 0,
      square_unused_reward_points: held,
      sausages: balance + held,
      expires: null,
      square_since: a.enrolled_at || a.created_at || null,
      square_sausages_earned: a.lifetime_points ?? null,
      square_visits: h ? h.visits : null,
      square_last_visit: h ? h.last : null,
      action: 'create',
      reason: '',
      till_customer_id: null,
    };
    if (!/^0\d{9,10}$/.test(phone) || phone.startsWith('00')) return { ...row, action: 'skip', reason: `Not a UK phone number (${rawPhone || 'none'})` };
    if (seen.has(phone)) return { ...row, action: 'skip', reason: 'Another Square account has the same phone number' };
    seen.add(phone);
    const mine = byPhone.get(phone);
    if (mine) return { ...row, action: 'merge', reason: `Already on the till as ${mine.name}; sausages and history are added to them`, till_customer_id: mine.id, name: mine.name };
    return row;
  });
  for (const r of rows) if (r.action !== 'skip' && r.sausages > 0) r.expires = expiryDay(now);
  return rows;
}

const expiryDay = (now) => sausageExpiry(now).slice(0, 10);

export function summarise(rows) {
  const n = (f) => rows.filter(f).length;
  return {
    accounts: rows.length,
    create: n((r) => r.action === 'create'),
    merge: n((r) => r.action === 'merge'),
    skip: n((r) => r.action === 'skip'),
    sausages: rows.filter((r) => r.action !== 'skip').reduce((t, r) => t + r.sausages, 0),
    reward_ready: n((r) => r.action !== 'skip' && r.sausages >= LOYALTY.sausages_for_reward),
    unused_rewards_returned: n((r) => r.action !== 'skip' && r.square_unused_reward_points > 0),
    no_name: n((r) => r.action !== 'skip' && !r.named),
    marketing_ok: n((r) => r.action === 'create' && r.marketing_ok),
  };
}

const CSV_COLS = ['action', 'reason', 'name', 'phone', 'square_phone', 'email', 'marketing_ok', 'square_balance', 'square_unused_reward_points', 'sausages', 'expires',
  'square_since', 'square_sausages_earned', 'square_visits', 'square_last_visit', 'square_loyalty_id', 'square_customer_id'];
const cell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop a spreadsheet treating a name as a formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (rows) => [CSV_COLS.join(','), ...rows.map((r) => CSV_COLS.map((k) => cell(r[k])).join(','))].join('\n') + '\n';

/** Writes the plan into the till's database. Returns how many were created, merged, and already done. */
export function applyImport(db, rows, now = new Date()) {
  const at = now.toISOString();
  const done = { created: 0, merged: 0, already: 0, skipped: 0 };
  const has = db.prepare('SELECT 1 FROM loyalty_adjustments WHERE source_ref = ?');
  const byPhone = db.prepare('SELECT id FROM customers WHERE phone = ?');
  const insert = db.prepare(`INSERT INTO customers (name, phone, email, marketing_ok, created_at, square_customer_id, square_since, square_sausages_earned, square_visits, square_last_visit)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const history = db.prepare(`UPDATE customers SET square_customer_id = ?, square_since = ?, square_sausages_earned = ?, square_visits = ?, square_last_visit = ?,
    email = COALESCE(email, ?) WHERE id = ?`);
  const adjust = db.prepare('INSERT INTO loyalty_adjustments (customer_id, sausages, at, reason, source_ref) VALUES (?, ?, ?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rows) {
      if (r.action === 'skip') { done.skipped++; continue; }
      const ref = `square:${r.square_loyalty_id}`;
      if (has.get(ref)) { done.already++; continue; }
      let id = byPhone.get(r.phone)?.id;
      if (id) {
        history.run(r.square_customer_id, r.square_since, r.square_sausages_earned, r.square_visits, r.square_last_visit, r.email, id);
        done.merged++;
      } else {
        id = Number(insert.run(r.name, r.phone, r.email, r.marketing_ok ? 1 : 0, at, r.square_customer_id, r.square_since, r.square_sausages_earned, r.square_visits, r.square_last_visit).lastInsertRowid);
        done.created++;
      }
      // Recorded even when it's 0 sausages, so the account counts as imported
      adjust.run(id, r.sausages, at, r.square_unused_reward_points ? `Imported from Square (${r.square_balance} points + ${r.square_unused_reward_points} from an unused reward)` : 'Imported from Square', ref);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return done;
}
