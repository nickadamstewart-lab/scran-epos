// Card payments for online orders (server/online.js), on the provider's own payment page: card details never touch the till.
//   sumup:    SUMUP_API_KEY + SUMUP_MERCHANT_CODE, the same keys as the Solo reader. SumUp Hosted Checkout.
//             https://developer.sumup.com/online-payments/checkouts/hosted-checkout/
//   simulate: TEST_MODE=1 with no SumUp keys. A pretend payment page, so the whole journey can be tried.
//   null:     neither. Online orders can then only be paid on collection, if that's switched on.
// Settings: ONLINE_ORDER_URL is where customers reach the page (default https://scran.cafe/order/).
//
// Each provider has: start(order, token) → { id, url }, get(id) → { status: waiting | paid | failed, amount_pence, payment_id },
// cancel(id) (never throws because it's already finished) and refund(payment_id, pence).
import { randomUUID } from 'node:crypto';
import { sumupApi } from './sumup.js';

const DEFAULT_URL = 'https://scran.cafe/order/';
const toPence = (amount) => Math.round(Number(amount) * 100);

export function sumupOnline({ apiKey, merchantCode, pageUrl = DEFAULT_URL, base, fetchImpl }) {
  const call = sumupApi({ apiKey, ...(base ? { base } : {}), ...(fetchImpl ? { fetchImpl } : {}) });
  return {
    mode: 'sumup',
    async start(order, token) {
      const r = await call('POST', '/v0.1/checkouts', {
        checkout_reference: `scran-online-${order.id}-${randomUUID().slice(0, 8)}`,
        merchant_code: merchantCode, amount: order.total_pence / 100, currency: 'GBP',
        description: 'Scran order',
        redirect_url: `${pageUrl}?o=${encodeURIComponent(token)}`,
        return_url: new URL('api/payment-update', pageUrl).href,
        hosted_checkout: { enabled: true },
      });
      if (!r.id || !r.hosted_checkout_url) throw new Error('SumUp gave no payment page');
      return { id: r.id, url: r.hosted_checkout_url };
    },
    async get(id) {
      const r = await call('GET', `/v0.1/checkouts/${encodeURIComponent(id)}`);
      const t = (r.transactions || []).find((x) => x.status === 'SUCCESSFUL');
      if (t) return { status: 'paid', amount_pence: toPence(t.amount), payment_id: t.id };
      return { status: ['FAILED', 'EXPIRED'].includes(r.status) ? 'failed' : 'waiting', amount_pence: null, payment_id: null };
    },
    async cancel(id) {
      try { await call('DELETE', `/v0.1/checkouts/${encodeURIComponent(id)}`); } catch (err) {
        // Already paid, failed or closed: whoever called asks for the result next
        if (![404, 409].includes(err.httpStatus)) throw err;
      }
    },
    async refund(paymentId, amountPence) {
      await call('POST', `/v1.0/merchants/${encodeURIComponent(merchantCode)}/payments/${encodeURIComponent(paymentId)}/refunds`, { amount: amountPence });
    },
  };
}

export function pretendOnline() {
  const checkouts = new Map();
  return {
    mode: 'simulate',
    async start(order) {
      const id = `pretend_${randomUUID()}`;
      checkouts.set(id, { status: 'waiting', amount_pence: order.total_pence, payment_id: null });
      return { id, url: 'pretend' }; // the page shows its own pretend payment screen
    },
    // Forgotten after a restart: the order is let go like any unpaid one
    async get(id) { return checkouts.get(id) || { status: 'failed', amount_pence: null, payment_id: null }; },
    async cancel(id) { const c = checkouts.get(id); if (c?.status === 'waiting') c.status = 'failed'; },
    async refund() {},
    finish(id, ok) { const c = checkouts.get(id); if (c?.status === 'waiting') Object.assign(c, ok ? { status: 'paid', payment_id: `simpay_${id.slice(8, 16)}` } : { status: 'failed' }); },
  };
}

export function onlinePaymentsFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
  if (env.SUMUP_API_KEY && env.SUMUP_MERCHANT_CODE) {
    return sumupOnline({ apiKey: env.SUMUP_API_KEY, merchantCode: env.SUMUP_MERCHANT_CODE, pageUrl: env.ONLINE_ORDER_URL || DEFAULT_URL, base: env.SUMUP_API_BASE, fetchImpl });
  }
  return env.TEST_MODE === '1' ? pretendOnline() : null;
}
