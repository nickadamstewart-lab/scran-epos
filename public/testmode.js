// Shows a "TEST MODE" strip on the till and kitchen screens when the server
// runs with TEST_MODE=1, so nobody mistakes test orders or pretend card
// payments for real ones.
fetch('api/config').then((r) => r.json()).then((c) => {
  if (!c.test_mode) return;
  const el = document.createElement('div');
  el.textContent = c.card_mode === 'simulate'
    ? 'TEST MODE · card payments are pretend · orders are test data'
    : 'TEST MODE · orders are test data';
  el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:9999;pointer-events:none;'
    + 'padding:3px 8px;text-align:center;font:700 12px/1.4 system-ui,sans-serif;letter-spacing:.06em;color:#111;'
    + 'background:repeating-linear-gradient(45deg,#ffd400 0 14px,#ffe866 14px 28px);opacity:.92';
  document.body.appendChild(el);
}).catch(() => {});
