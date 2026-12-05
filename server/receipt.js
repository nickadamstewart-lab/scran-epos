// A printable receipt for one order, with the VAT breakdown a VAT receipt needs: the business name, address and
// VAT number, the date of the sale, what was bought, and the VAT and amount before VAT at each rate.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const gbp = (p) => `${p < 0 ? '−' : ''}£${(Math.abs(p) / 100).toFixed(2)}`;
const pct = (bp) => `${bp / 100}%`;
const TYPE = { eat_in: 'Eat in', takeaway: 'Takeaway', collection: 'Collection', delivery: 'Delivery' };

export function receiptHtml(o, settings) {
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(o.paid_at || o.created_at));
  const lines = o.lines.filter((l) => !l.removed_at);
  const vatReceipt = !!settings.vat_number;
  const row = (label, value, cls = '') => `<tr class="${cls}"><td>${label}</td><td class="r">${value}</td></tr>`;
  return `<!DOCTYPE html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Receipt #${o.number}</title>
<style>
  body { font: 14px/1.4 ui-monospace, Menlo, Consolas, monospace; margin: 0; padding: 16px; color: #000; background: #fff; }
  .slip { max-width: 320px; margin: 0 auto; }
  h1 { font-size: 20px; text-align: center; margin: 0 0 4px; }
  .c { text-align: center; margin: 0; white-space: pre-line; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0; }
  td, th { padding: 2px 0; vertical-align: top; text-align: left; font-weight: normal; }
  .r { text-align: right; white-space: nowrap; padding-left: 8px; }
  .sub { color: #444; font-size: 12px; padding-left: 12px; }
  .total td { font-weight: bold; font-size: 16px; border-top: 1px dashed #000; padding-top: 4px; }
  hr { border: 0; border-top: 1px dashed #000; margin: 8px 0; }
  .void { text-align: center; font-weight: bold; font-size: 18px; border: 2px solid #000; padding: 4px; margin: 8px 0; }
  .vat th { font-size: 12px; border-bottom: 1px solid #000; }
  .actions { text-align: center; margin: 16px 0; }
  .actions button { font: inherit; padding: 10px 20px; margin: 0 4px; }
  @media print { .actions { display: none; } body { padding: 0; } }
</style></head>
<body><div class="slip">
  <h1>${esc(settings.business_name || 'Scran')}</h1>
  ${settings.business_address ? `<p class="c">${esc(settings.business_address)}</p>` : ''}
  ${vatReceipt ? `<p class="c">VAT reg. no. ${esc(settings.vat_number)}</p>` : ''}
  <hr>
  <p class="c"><b>${vatReceipt ? 'VAT receipt' : 'Receipt'}</b> · Order #${o.number}</p>
  <p class="c">${esc(when)} · ${TYPE[o.order_type] || esc(o.order_type)}${o.table_ref ? ` · Table ${esc(o.table_ref)}` : ''}</p>
  ${o.status === 'cancelled' ? '<div class="void">VOID</div>' : ''}
  <table>
    ${lines.map((l) => `<tr><td>${l.quantity} × ${esc(l.name)}${o.vat.rates.length > 1 ? ` <small>(${pct(l.vat_rate_bp)})</small>` : ''}${l.modifiers.length ? `<div class="sub">${l.modifiers.map((m) => esc(m.name)).join(', ')}</div>` : ''}</td><td class="r">${gbp(l.line_total_pence)}</td></tr>`).join('')}
  </table>
  <table>
    ${o.discount_pence || o.loyalty_reward_pence ? row('Subtotal', gbp(o.subtotal_pence)) : ''}
    ${o.discount_pence ? row(o.discount_kind === 'comp' ? 'Complimentary' : 'Discount', gbp(-o.discount_pence)) : ''}
    ${o.loyalty_reward_pence ? row('Loyalty reward', gbp(-o.loyalty_reward_pence)) : ''}
    ${row('Total', gbp(o.total_pence), 'total')}
  </table>
  <table class="vat">
    <tr><th>VAT rate</th><th class="r">Net</th><th class="r">VAT</th><th class="r">Total</th></tr>
    ${o.vat.rates.map((r) => `<tr><td>${pct(r.rate_bp)}</td><td class="r">${gbp(r.net_pence)}</td><td class="r">${gbp(r.vat_pence)}</td><td class="r">${gbp(r.gross_pence)}</td></tr>`).join('')}
    <tr><td><b>Total</b></td><td class="r">${gbp(o.vat.net_pence)}</td><td class="r"><b>${gbp(o.vat.vat_pence)}</b></td><td class="r">${gbp(o.total_pence)}</td></tr>
  </table>
  <hr>
  <table>
    ${o.payments.map((p) => row(p.method === 'card' ? `Card${p.card_brand ? ` ${esc(p.card_brand)}` : ''}${p.card_last4 ? ` ···${esc(p.card_last4)}` : ''}` : 'Cash', gbp(p.amount_pence))
      + (p.method === 'cash' && p.cash_tendered_pence != null && p.cash_tendered_pence > p.amount_pence ? row('<span class="sub">Tendered / change</span>', `${gbp(p.cash_tendered_pence)} / ${gbp(p.cash_tendered_pence - p.amount_pence)}`) : '')).join('')}
    ${!o.payments.length ? row(o.payment_method === 'comp' ? 'Complimentary' : o.payment_method === 'unpaid' ? 'To pay' : esc(o.payment_method), gbp(o.total_pence)) : ''}
    ${o.refunds.map((r) => row(`Refund (${esc(r.method)})`, gbp(-r.amount_pence))).join('')}
  </table>
  <p class="c">Thank you!</p>
  <div class="actions"><button onclick="window.print()">Print</button><button onclick="window.close()">Close</button></div>
</div></body></html>`;
}
