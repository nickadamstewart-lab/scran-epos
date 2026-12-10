// Spending caps for the AI phone line, so nobody can ring the number over and over and run up an OpenAI/Twilio bill.
// Checked before the till asks OpenAI to answer: a call over a limit gets a busy tone and costs (almost) nothing.
// Every limit counts the last 24 hours. 0 = no limit.
import { getSettings } from './db.js';

const DAY_MS = 86400000;

/** Minutes used and estimated spend in the last 24 hours (live calls count up to now). */
export function phoneUsage(db, now = new Date()) {
  const s = getSettings(db);
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const rows = db.prepare('SELECT caller, started_at, ended_at FROM phone_calls WHERE started_at >= ?').all(since);
  const ms = rows.reduce((t, r) => {
    const end = r.ended_at ? new Date(r.ended_at) : now;
    return t + Math.max(0, Math.min(end - new Date(r.started_at), 2 * 3600000));
  }, 0);
  const minutes = Math.ceil(ms / 60000);
  return {
    calls: rows.length, minutes,
    spend_pence: minutes * s.phone_cost_per_minute_pence,
    spend_cap_pence: s.phone_cap_spend_pence,
    calls_cap: s.phone_cap_calls_per_day,
  };
}

/**
 * Can this call be answered? { ok } or { ok: false, reason } in plain words for the Phone screen.
 * liveCallers: the numbers on the line right now (null = withheld). One number never gets two calls at once.
 */
export function callAllowed(db, caller, liveCallers = [], now = new Date()) {
  const s = getSettings(db);
  const u = phoneUsage(db, now);
  const liveCalls = liveCallers.length;
  if (liveCallers.includes(caller ?? null)) return { ok: false, reason: `${caller || 'A withheld number'} is already on the line` };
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
