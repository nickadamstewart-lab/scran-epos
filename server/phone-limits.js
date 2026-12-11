// Spending caps for the AI phone line, so nobody can ring the number over and over and run up an OpenAI/Twilio bill.
// Checked before the till asks OpenAI to answer: a call over a limit gets a busy tone and costs (almost) nothing.
// Every limit counts the last 24 hours. 0 = no limit.
import { getSettings } from './db.js';

const DAY_MS = 86400000;

/** Minutes used and estimated spend in the last 24 hours (live calls count up to now). */
export function phoneUsage(db, now = new Date()) {
  const s = getSettings(db);
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const rows = db.prepare('SELECT caller, started_at, ended_at, cost_pence FROM phone_calls WHERE started_at >= ?').all(since);
  let ms = 0; let pence = 0;
  for (const r of rows) {
    const len = Math.max(0, Math.min((r.ended_at ? new Date(r.ended_at) : now) - new Date(r.started_at), 2 * 3600000));
    ms += len;
    // What OpenAI says the call used when we have it, otherwise its length at the estimated rate
    pence += r.cost_pence != null ? r.cost_pence : (len / 60000) * s.phone_cost_per_minute_pence;
  }
  const minutes = Math.ceil(ms / 60000);
  return {
    calls: rows.length, minutes,
    spend_pence: Math.round(pence),
    spend_cap_pence: s.phone_cap_spend_pence,
    calls_cap: s.phone_cap_calls_per_day,
  };
}

/**
 * Can this call be answered? { ok } or { ok: false, reason } in plain words for the Phone screen.
 * liveCallers: the numbers on the line right now (null = withheld). One number never gets two calls at once.
 */
// 07700 900123, +44 7700 900123 and 447700900123 all become +447700900123
const e164 = (n) => { const d = String(n || '').replace(/[^\d+]/g, ''); return !d ? '' : d.startsWith('+') ? d : d.startsWith('0') ? `+44${d.slice(1)}` : `+${d}`; };
/** Numbers the caps never count (Scran's own phones, for testing), from the comma or line separated setting */
export const capExempt = (s, caller) => !!caller && String(s.phone_cap_exempt_numbers || '').split(/[,\n;]/).map(e164).filter(Boolean).includes(e164(caller));

export function callAllowed(db, caller, liveCallers = [], now = new Date()) {
  const s = getSettings(db);
  const exempt = capExempt(s, caller);
  const u = phoneUsage(db, now);
  const liveCalls = liveCallers.length;
  if (liveCallers.includes(caller ?? null)) return { ok: false, reason: `${caller || 'A withheld number'} is already on the line` };
  if (exempt) return { ok: true }; // Scran's own test phones: never turned away by a cap
  if (s.phone_cap_live_calls && liveCalls >= s.phone_cap_live_calls) return { ok: false, reason: `${liveCalls} calls are already on the line (limit ${s.phone_cap_live_calls})` };
  if (s.phone_cap_calls_per_day && u.calls >= s.phone_cap_calls_per_day) return { ok: false, reason: `${u.calls} calls in the last 24 hours (limit ${s.phone_cap_calls_per_day})` };
  if (s.phone_cap_spend_pence && u.spend_pence >= s.phone_cap_spend_pence) {
    return { ok: false, reason: `about £${(u.spend_pence / 100).toFixed(2)} spent in the last 24 hours (limit £${(s.phone_cap_spend_pence / 100).toFixed(2)})` };
  }
  if (s.phone_cap_calls_per_caller) {
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    const n = caller
      ? db.prepare('SELECT COUNT(*) AS n FROM phone_calls WHERE caller = ? AND started_at >= ?').get(caller, since).n
      : db.prepare('SELECT COUNT(*) AS n FROM phone_calls WHERE caller IS NULL AND started_at >= ?').get(since).n;
    if (n >= s.phone_cap_calls_per_caller) return { ok: false, reason: `${caller || 'withheld numbers'} rang ${n} times in the last 24 hours (limit ${s.phone_cap_calls_per_caller})` };
  }
  return { ok: true };
}

// ---------- What each call cost ----------
// OpenAI's published rates (developers.openai.com/api/docs/pricing, Dec 2026), in US dollars:
// GPT-Live voice $0.05 a minute active, $0.02 a minute on standby; the gpt-6-luna backend $0.05 / $0.005 cached /
// $0.25 per million input / cached input / output tokens. Twilio's SIP trunk adds about half a penny a minute.
// Override with OPENAI_RATES_JSON='{"active_min":0.05,...}' if prices change.
export const RATES = {
  active_min: 0.05, standby_min: 0.02, in_m: 0.05, cached_m: 0.005, out_m: 0.25, twilio_min_gbp: 0.005, usd_gbp: 0.79,
  ...(() => { try { return JSON.parse(process.env.OPENAI_RATES_JSON || '{}'); } catch { return {}; } })(),
};

/** Seconds of the voice session from session.closed's usage, whatever its exact field names. */
export function voiceSeconds(usage) {
  const u = usage || {};
  const n = (...vals) => vals.map(Number).find((v) => Number.isFinite(v) && v >= 0);
  const active = n(u.active_seconds, u.active?.seconds, u.duration?.active_seconds);
  const standby = n(u.standby_seconds, u.standby?.seconds, u.duration?.standby_seconds) ?? 0;
  const total = n(u.seconds, u.total_seconds, u.duration_seconds, u.duration?.seconds);
  if (active != null) return { active, standby };
  if (total != null) return { active: Math.max(0, total - standby), standby };
  return null;
}

/** A call's cost in pence: voice minutes + backend tokens + Twilio. Falls back to the call's length when OpenAI sent no usage. */
export function callCostPence({ usage, tokens, seconds }) {
  const v = voiceSeconds(usage) || (seconds != null ? { active: seconds, standby: 0 } : null);
  if (!v) return null;
  const t = tokens || {};
  const usd = (v.active / 60) * RATES.active_min + (v.standby / 60) * RATES.standby_min
    + (((t.input || 0) - (t.cached || 0)) * RATES.in_m + (t.cached || 0) * RATES.cached_m + (t.output || 0) * RATES.out_m) / 1e6;
  const gbp = usd * RATES.usd_gbp + ((v.active + v.standby) / 60) * RATES.twilio_min_gbp;
  return Math.round(gbp * 1000) / 10; // pence, to a tenth
}

// ---------- OpenAI's real spend (needs an admin key) ----------
let spendCache = null;
/** This month's actual OpenAI spend in US dollars, from OpenAI's Costs API. null without OPENAI_ADMIN_KEY. */
export async function openaiSpend({ env = process.env, fetchImpl = globalThis.fetch, now = new Date() } = {}) {
  if (!env.OPENAI_ADMIN_KEY) return { available: false };
  if (spendCache && now - spendCache.at < 5 * 60000) return spendCache.value;
  const start = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000);
  const qs = new URLSearchParams({ start_time: String(start), limit: '31' });
  if (env.OPENAI_PROJECT_ID) qs.append('project_ids', env.OPENAI_PROJECT_ID);
  let total = 0; let page = null; let guard = 0;
  do {
    if (page) qs.set('page', page);
    const res = await fetchImpl(`https://api.openai.com/v1/organization/costs?${qs}`, { headers: { Authorization: `Bearer ${env.OPENAI_ADMIN_KEY}` } });
    if (!res.ok) return { available: false, error: `OpenAI said ${res.status}` };
    const body = await res.json();
    for (const b of body.data || []) for (const r of b.results || []) total += Number(r.amount?.value) || 0;
    page = body.has_more ? body.next_page : null;
  } while (page && ++guard < 5);
  const value = { available: true, month_usd: Math.round(total * 100) / 100, month_gbp: Math.round(total * RATES.usd_gbp * 100) / 100, since: new Date(start * 1000).toISOString().slice(0, 10), project: env.OPENAI_PROJECT_ID || null };
  spendCache = { at: now, value };
  return value;
}
