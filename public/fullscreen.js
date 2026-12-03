// Full screen button for the till, kitchen display and customer board.
// Put <button data-fullscreen></button> anywhere; this script fills it in and wires it up.
// Browsers that can go full screen (Chrome, Edge, Android, iPad Safari 16.4+) hide their bars on tap.
// Where that isn't possible (iPhone, older iPads) the button explains "Add to Home Screen", which opens
// the page as an app with no browser bars at all (see the *.webmanifest files).
(() => {
  const doc = document;
  const el = doc.documentElement;
  const request = el.requestFullscreen || el.webkitRequestFullscreen;
  const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
  const current = () => doc.fullscreenElement || doc.webkitFullscreenElement;
  // Already opened from the home screen as an app: no browser bars to hide
  const standalone = matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches || navigator.standalone === true;

  function tip(text) {
    const t = doc.createElement('div');
    t.textContent = text;
    t.style.cssText = 'position:fixed;left:50%;top:76px;transform:translateX(-50%);z-index:10000;max-width:min(520px,92vw);'
      + 'background:#f4f4f4;color:#111;font:600 15px/1.4 system-ui,sans-serif;padding:12px 16px;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.5)';
    doc.body.append(t); setTimeout(() => t.remove(), 7000);
  }
  function label(b) {
    const on = !!current();
    b.innerHTML = on ? '⤡ <span class="lbl">Exit full screen</span>' : '⛶ <span class="lbl">Full screen</span>';
    b.title = on ? 'Exit full screen (Esc)' : 'Full screen: hide the browser bars';
    b.setAttribute('aria-pressed', on);
  }
  async function toggle() {
    if (current()) { try { await exit.call(doc); } catch { /* already out */ } return; }
    if (request) {
      try { await request.call(el, { navigationUI: 'hide' }); return; } catch { /* refused: fall through to the tip */ }
    }
    tip(/iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) && 'ontouchend' in doc
      ? 'To get rid of the browser bars on this iPad: tap Share, then "Add to Home Screen", and open Scran from the new icon.'
      : 'This browser can\'t go full screen here. Try your browser\'s menu, or add this page to the home screen.');
  }
  function setup() {
    for (const b of doc.querySelectorAll('[data-fullscreen]')) {
      if (standalone) { b.hidden = true; continue; } // already full screen as an app
      label(b);
      b.addEventListener('click', toggle);
    }
  }
  const relabel = () => doc.querySelectorAll('[data-fullscreen]').forEach(label);
  doc.addEventListener('fullscreenchange', relabel);
  doc.addEventListener('webkitfullscreenchange', relabel);
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', setup); else setup();
  window.scranFullscreen = toggle; // lets a page go full screen from its own start button
})();
