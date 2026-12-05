// Card payments through a Square Terminal using the Square Terminal API.
// https://developer.squareup.com/docs/terminal-api/overview
//
// Three modes, picked from environment variables:
//   terminal: SQUARE_ACCESS_TOKEN + SQUARE_DEVICE_ID set. The till sends the amount to the
//             Square Terminal, the customer taps/inserts their card, the order is released
//             to the kitchen only once Square says the payment is approved.
//   simulate: SQUARE_MODE=simulate. A fake reader that approves after a few seconds (demo/testing).
//   square_app: SQUARE_MODE=square_app + SQUARE_APPLICATION_ID. The till (on an iPad/iPhone) hands the
//             amount to the Square Point of Sale app on the same device, which takes the card on a
//             Square Reader (or Tap to Pay on iPhone) and returns to the till. No server calls to Square.
//   sumup:    SUMUP_API_KEY + SUMUP_MERCHANT_CODE set: a SumUp Solo through SumUp's Cloud API (server/sumup.js).
//   manual:   nothing set. Staff key the amount into the card machine themselves and press
//             "Confirm" on the till (how it worked before).
import { randomUUID } from 'node:crypto';
import { sumupFromEnv } from './sumup.js';


export function createCardReader(env = process.env, fetchImpl = globalThis.fetch) {
  // SumUp Solo (server/sumup.js) when its keys are set: it takes priority over the Square settings
  const sumup = sumupFromEnv(env, fetchImpl);
  if (sumup) return sumup;
  if (env.SQUARE_MODE === 'simulate') return simulatedReader(Number(env.SIMULATE_DELAY_MS ?? 4000));
  if (env.SQUARE_MODE === 'square_app') {
    if (!env.SQUARE_APPLICATION_ID) throw new Error('SQUARE_MODE=square_app needs SQUARE_APPLICATION_ID');
    const app = { mode: 'square_app', applicationId: env.SQUARE_APPLICATION_ID };
    // Optional: with an access token we can look up which card paid, to recognise returning customers
    if (env.SQUARE_ACCESS_TOKEN) {
      const api = squareApi({ token: env.SQUARE_ACCESS_TOKEN, version: env.SQUARE_VERSION, base: baseUrl(env), fetchImpl });
      // The Point of Sale app returns a transaction id, which is the Square order id; its card tender has the card
      app.cardOf = async (transactionId) => {
        const { order } = await api('GET', `/v2/orders/${encodeURIComponent(transactionId)}`);
        const tender = order?.tenders?.find((t) => t.card_details?.card);
        // A tender's id is the Square payment id, which refunds need
        return tender ? cardFrom(tender.card_details.card, tender.payment_id || tender.id) : null;
      };
      app.refund = squareRefund(api);
    }
    return app;
  }
  if (env.SQUARE_ACCESS_TOKEN && env.SQUARE_DEVICE_ID) {
    return squareTerminal({
      token: env.SQUARE_ACCESS_TOKEN,
      deviceId: env.SQUARE_DEVICE_ID,
      version: env.SQUARE_VERSION, // optional; Square uses the app's default API version if unset
      base: baseUrl(env),
      fetchImpl,
    });
  }
  return { mode: 'manual' };
}

const baseUrl = (env) => (env.SQUARE_ENVIRONMENT === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com');
// Square's card object → what we keep. fingerprint is the same every time the same card is used.
const cardFrom = (c, paymentId = null) => (c?.fingerprint ? { fingerprint: c.fingerprint, brand: c.card_brand ?? null, last4: c.last_4 ?? null, payment_id: paymentId } : null);

// Give money back to the card it was paid with: POST /v2/refunds. Returns { id, status } (pending or completed).
function squareRefund(call) {
  return async (paymentId, amountPence, reason) => {
    const { refund } = await call('POST', '/v2/refunds', {
      idempotency_key: randomUUID(),
      payment_id: paymentId,
      amount_money: { amount: amountPence, currency: 'GBP' },
      reason: String(reason || '').slice(0, 192),
    });
    if (['REJECTED', 'FAILED'].includes(refund?.status)) throw Object.assign(new Error(`Square refused the refund (${refund.status.toLowerCase()})`), { status: 502 });
    return { id: refund?.id ?? null, status: (refund?.status || 'PENDING').toLowerCase() };
  };
}

function squareApi({ token, base, fetchImpl, version }) {
  return async function call(method, path, body) {
    const res = await fetchImpl(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(version ? { 'Square-Version': version } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = json.errors?.map((e) => e.detail || e.code).join('; ') || `HTTP ${res.status}`;
      const err = new Error(`Square: ${detail}`);
      err.status = 502;
      throw err;
    }
    return json;
  };
}

// Normalised checkout: { id, status: 'pending' | 'in_progress' | 'completed' | 'cancelled', payment_id?, reason? }
function normalise(c) {
  const map = { PENDING: 'pending', IN_PROGRESS: 'in_progress', CANCEL_REQUESTED: 'in_progress', COMPLETED: 'completed', CANCELED: 'cancelled' };
  return {
    id: c.id,
    status: map[c.status] ?? 'pending',
    amount_pence: c.amount_money?.amount,
    payment_id: c.payment_ids?.[0] ?? null,
    reason: c.cancel_reason ?? null, // BUYER_CANCELED | SELLER_CANCELED | TIMED_OUT
  };
}

export function squareTerminal({ token, deviceId, base, fetchImpl, version }) {
  const call = squareApi({ token, base, fetchImpl, version });
  return {
    mode: 'terminal',
    // Which card paid: GET /v2/payments/{id} → card_details.card (fingerprint, brand, last 4)
    async cardOf(paymentId) {
      if (!paymentId) return null;
      const { payment } = await call('GET', `/v2/payments/${encodeURIComponent(paymentId)}`);
      return cardFrom(payment?.card_details?.card, paymentId);
    },
    refund: squareRefund(call),
    async start(order) {
      const { checkout } = await call('POST', '/v2/terminals/checkouts', {
        idempotency_key: randomUUID(),
        checkout: {
          amount_money: { amount: order.total_pence, currency: 'GBP' },
          reference_id: `scran-${order.business_day}-${order.number}`,
          note: `Scran order ${order.number}`,
          device_options: { device_id: deviceId, skip_receipt_screen: false },
        },
      });
      return normalise(checkout);
    },
    async get(checkoutId) {
      const { checkout } = await call('GET', `/v2/terminals/checkouts/${encodeURIComponent(checkoutId)}`);
      return normalise(checkout);
    },
    async cancel(checkoutId) {
      const { checkout } = await call('POST', `/v2/terminals/checkouts/${encodeURIComponent(checkoutId)}/cancel`);
      return normalise(checkout);
    },
  };
}

// Three pretend cards, so the demo shows returning customers
export const DEMO_CARDS = [
  { fingerprint: 'sq-0-demo-visa', brand: 'VISA', last4: '4242' },
  { fingerprint: 'sq-0-demo-mc', brand: 'MASTERCARD', last4: '5100' },
  { fingerprint: 'sq-0-demo-amex', brand: 'AMERICAN_EXPRESS', last4: '0005' },
];
export function simulatedReader(delayMs) {
  const checkouts = new Map();
  return {
    mode: 'simulate',
    async cardOf(paymentId) {
      const c = [...checkouts.values()].find((x) => `simpay_${x.id.slice(4, 12)}` === paymentId);
      return c ? { ...c.card, payment_id: paymentId } : null;
    },
    async refund() { return { id: `simrefund_${randomUUID().slice(0, 8)}`, status: 'completed' }; },
    async start(order) {
      const c = { id: `sim_${randomUUID()}`, startedAt: Date.now(), amount_pence: order.total_pence, cancelled: false,
        card: DEMO_CARDS[Math.floor(Math.random() * DEMO_CARDS.length)] };
      checkouts.set(c.id, c);
      return this.get(c.id);
    },
    async get(id) {
      const c = checkouts.get(id);
      if (!c) throw Object.assign(new Error('Unknown checkout'), { status: 404 });
      if (c.cancelled) return { id, status: 'cancelled', amount_pence: c.amount_pence, payment_id: null, reason: 'SELLER_CANCELED' };
      const done = Date.now() - c.startedAt >= delayMs;
      return { id, status: done ? 'completed' : 'in_progress', amount_pence: c.amount_pence, payment_id: done ? `simpay_${id.slice(4, 12)}` : null, reason: null };
    },
    async cancel(id) {
      const c = checkouts.get(id);
      if (c && Date.now() - c.startedAt < delayMs) c.cancelled = true;
      return this.get(id);
    },
  };
}
