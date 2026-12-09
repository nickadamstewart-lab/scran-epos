// Card payments through a SumUp Solo reader, using SumUp's Cloud API.
// https://developer.sumup.com/terminal-payments/cloud-api
//
// The till sends the amount to the Solo over the internet; the customer taps, inserts or swipes;
// SumUp reports the result. The order only goes to the kitchen once SumUp says the payment went through.
//
// Settings (environment variables):
//   SUMUP_API_KEY        secret API key (sup_sk_...) from the SumUp dashboard (Developers > API keys)
//   SUMUP_MERCHANT_CODE  merchant code (e.g. MH4H92C7), shown in the SumUp dashboard / profile
//   SUMUP_AFFILIATE_KEY  affiliate key from the SumUp dashboard (Developers > Affiliate keys)
//   SUMUP_APP_ID         the app identifier the affiliate key was made for
//   SUMUP_READER_ID      optional: the paired Solo (rdr_...). Normally set by pairing on the management site.
//   SUMUP_RETURN_URL     optional: public HTTPS address SumUp posts results to, e.g.
//                        https://scran.cafe/till/api/sumup/webhook. Without it the till simply polls.
import { randomUUID, createHash } from 'node:crypto';

const BASE = 'https://api.sumup.com';

export function sumupApi({ apiKey, base = BASE, fetchImpl = globalThis.fetch }) {
  return async function call(method, path, body) {
    const res = await fetchImpl(base + path, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const json = text ? (() => { try { return JSON.parse(text); } catch { return {}; } })() : {};
    if (!res.ok) {
      const detail = json.detail || json.title || json.message || json.error_message || `HTTP ${res.status}`;
      const err = new Error(`SumUp: ${detail}`);
      // SumUp's 4xx messages (reader offline, bad pairing code...) are worth showing to staff as they are
      err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
      err.httpStatus = res.status;
      throw err;
    }
    return json;
  };
}

// The card that paid. SumUp gives brand and last 4 digits. When it also sends a payment account reference
// (one per card account, the same every visit) we keep a hash of it so returning cards can still be
// recognised; we never see or store the card number.
export function cardFromSumup(txn) {
  const c = txn?.card;
  if (!c) return null;
  const par = c.payment_account_reference;
  return {
    fingerprint: par ? 'sumup-par-' + createHash('sha256').update(String(par)).digest('hex').slice(0, 32) : null,
    brand: c.type ?? null,
    last4: c.last_4_digits ?? null,
    payment_id: txn.id ?? null,
  };
}

const toPence = (amount) => (amount == null ? null : Math.round(Number(amount) * 100));

export function sumupSolo({ apiKey, merchantCode, affiliateKey, appId, readerId = null, returnUrl = null, base = BASE, fetchImpl = globalThis.fetch }) {
  const call = sumupApi({ apiKey, base, fetchImpl });
  const m = `/merchants/${encodeURIComponent(merchantCode)}`;
  // What we know about each checkout this run: amount, and whether it was cancelled or reported failed
  const local = new Map();

  async function transaction(query) {
    try {
      return await call('GET', `/v2.1${m}/transactions?${new URLSearchParams(query)}`);
    } catch (err) {
      if (err.httpStatus === 404) return null; // the customer hasn't presented a card yet
      throw err;
    }
  }

  const reader = {
    mode: 'sumup',
    provider: 'SumUp',
    readerId,

    async start(order) {
      if (!reader.readerId) throw Object.assign(new Error('No SumUp reader is paired yet. Pair the Solo on the management site.'), { status: 400 });
      const body = {
        total_amount: { currency: 'GBP', minor_unit: 2, value: order.total_pence },
        description: `Scran order ${order.number}`,
        ...(returnUrl ? { return_url: returnUrl } : {}),
        ...(affiliateKey ? { affiliate: { app_id: appId || 'scran-epos', key: affiliateKey, foreign_transaction_id: `scran-${order.business_day}-${order.number}-${randomUUID().slice(0, 8)}` } } : {}),
      };
      const r = await call('POST', `/v0.1${m}/readers/${encodeURIComponent(reader.readerId)}/checkout`, body);
      const id = r?.data?.client_transaction_id;
      if (!id) throw Object.assign(new Error('SumUp did not accept the payment'), { status: 502 });
      local.set(id, { amount_pence: order.total_pence, startedAt: Date.now(), cancelled: false, failed: false });
      return { id, status: 'pending', amount_pence: order.total_pence, payment_id: null, reason: null };
    },

    // Normalised: { id, status: pending | in_progress | completed | cancelled, amount_pence, payment_id, reason }
    async get(id) {
      const l = local.get(id) || {};
      const t = await transaction({ client_transaction_id: id });
      const amount_pence = toPence(t?.amount) ?? l.amount_pence ?? null;
      if (t?.status === 'SUCCESSFUL' || t?.status === 'REFUNDED') {
        return { id, status: 'completed', amount_pence, payment_id: t.id, reason: null, transaction: t };
      }
      if (t?.status === 'FAILED' || t?.status === 'CANCELLED') {
        return { id, status: 'cancelled', amount_pence, payment_id: null, reason: l.cancelled ? 'SELLER_CANCELED' : 'DECLINED' };
      }
      // No result yet. Cancelled from the till, or SumUp reported it failed, before a card was presented
      if (!t && (l.cancelled || l.failed)) return { id, status: 'cancelled', amount_pence, payment_id: null, reason: l.cancelled ? 'SELLER_CANCELED' : 'DECLINED' };
      // A checkout has 60 seconds to start on the reader; well after that with nothing recorded, it never ran
      if (!t && l.startedAt && Date.now() - l.startedAt > 3 * 60_000) return { id, status: 'cancelled', amount_pence, payment_id: null, reason: 'TIMED_OUT' };
      return { id, status: t ? 'in_progress' : 'pending', amount_pence, payment_id: null, reason: null };
    },

    async cancel(id) {
      const l = local.get(id) || { amount_pence: null };
      local.set(id, { ...l, cancelled: true });
      try {
        await call('POST', `/v0.1${m}/readers/${encodeURIComponent(reader.readerId)}/terminate`);
      } catch (err) {
        // 422: nothing waiting on the reader (already paid, or already gone); the status check below decides
        if (err.httpStatus !== 422) throw err;
      }
      return reader.get(id);
    },

    // SumUp posted a result to SUMUP_RETURN_URL. Not trusted on its own: callers check the transaction with SumUp.
    noteResult(id, status) {
      if (String(status).toLowerCase() === 'failed' && local.has(id)) local.set(id, { ...local.get(id), failed: true });
    },

    async cardOf(paymentId) {
      if (!paymentId) return null;
      const t = await transaction({ id: paymentId });
      return cardFromSumup(t);
    },

    // Money back to the card: POST /v1.0/merchants/{code}/payments/{transaction id}/refunds (amount in pence)
    async refund(paymentId, amountPence) {
      await call('POST', `/v1.0${m}/payments/${encodeURIComponent(paymentId)}/refunds`, { amount: amountPence });
      return { id: `sumup-${paymentId}-${Date.now()}`, status: 'pending' };
    },

    // ----- Pairing (management site) -----
    async pair(pairingCode, name = 'Scran till') {
      const code = String(pairingCode || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{8,9}$/.test(code)) throw Object.assign(new Error('The pairing code is 8 or 9 letters and numbers, as shown on the Solo'), { status: 400 });
      const r = await call('POST', `/v0.1${m}/readers`, { pairing_code: code, name });
      reader.readerId = r.id;
      return r;
    },
    async readers() {
      const r = await call('GET', `/v0.1${m}/readers`);
      return r.items ?? r.data ?? (Array.isArray(r) ? r : []);
    },
    async status() {
      if (!reader.readerId) return null;
      const r = await call('GET', `/v0.1${m}/readers/${encodeURIComponent(reader.readerId)}/status`);
      return r.data ?? r;
    },
  };
  return reader;
}

/** Reads the SUMUP_* settings. Returns null when SumUp isn't set up. */
export function sumupFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
  if (!env.SUMUP_API_KEY) return null;
  if (!env.SUMUP_MERCHANT_CODE) throw new Error('SUMUP_API_KEY is set but SUMUP_MERCHANT_CODE is missing');
  return sumupSolo({
    apiKey: env.SUMUP_API_KEY,
    merchantCode: env.SUMUP_MERCHANT_CODE,
    affiliateKey: env.SUMUP_AFFILIATE_KEY || null,
    appId: env.SUMUP_APP_ID || null,
    readerId: env.SUMUP_READER_ID || null,
    returnUrl: env.SUMUP_RETURN_URL || null,
    base: env.SUMUP_API_BASE || BASE,
    fetchImpl,
  });
}
