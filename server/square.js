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
//   manual:   nothing set. Staff key the amount into the card machine themselves and press
//             "Confirm" on the till (how it worked before).
import { randomUUID } from 'node:crypto';


export function createCardReader(env = process.env, fetchImpl = globalThis.fetch) {
  if (env.SQUARE_MODE === 'simulate') return simulatedReader(Number(env.SIMULATE_DELAY_MS ?? 4000));
  if (env.SQUARE_MODE === 'square_app') {
    if (!env.SQUARE_APPLICATION_ID) throw new Error('SQUARE_MODE=square_app needs SQUARE_APPLICATION_ID');
    return { mode: 'square_app', applicationId: env.SQUARE_APPLICATION_ID };
  }
  if (env.SQUARE_ACCESS_TOKEN && env.SQUARE_DEVICE_ID) {
    return squareTerminal({
      token: env.SQUARE_ACCESS_TOKEN,
      deviceId: env.SQUARE_DEVICE_ID,
      version: env.SQUARE_VERSION, // optional; Square uses the app's default API version if unset
      base: env.SQUARE_ENVIRONMENT === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com',
      fetchImpl,
    });
  }
  return { mode: 'manual' };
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
  async function call(method, path, body) {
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
  }
  return {
    mode: 'terminal',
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

export function simulatedReader(delayMs) {
  const checkouts = new Map();
  return {
    mode: 'simulate',
    async start(order) {
      const c = { id: `sim_${randomUUID()}`, startedAt: Date.now(), amount_pence: order.total_pence, cancelled: false };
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
