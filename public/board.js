// Customer order board for a TV front of house. Shows ticket number, first name and progress only;
// the server (/api/board) strips everything else and leaves delivery orders off.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let orders = [];
const seenReady = new Set();
let first = true;

async function load() {
  const res = await fetch('api/board');
  if (!res.ok) return;
  const list = await res.json();
  const fresh = list.filter((o) => o.state === 'ready' && !seenReady.has(o.id));
  fresh.forEach((o) => seenReady.add(o.id));
  if (!first && fresh.length) ding();
  orders = list; render(first ? new Set() : new Set(fresh.map((o) => o.id)));
  first = false;
}

function tile(o, isNew) {
  const by = o.chefs?.length ? ` by ${o.chefs.join(' & ')}` : ''; // only when chef names are switched on
  const st = o.state === 'ready' ? 'Ready to collect' : o.state === 'preparing' ? `Being made${by}` : 'Order received';
  return `<div class="tile ${o.state} ${isNew ? 'new' : ''}"><span class="num">${o.number}</span>
    ${o.name ? `<span class="name">${esc(o.name)}</span>` : ''}<span class="st">${esc(st)}</span></div>`;
}
function render(newIds = new Set()) {
  const prep = orders.filter((o) => o.state !== 'ready').sort((a, b) => (a.state === 'preparing' ? 0 : 1) - (b.state === 'preparing' ? 0 : 1) || a.number - b.number);
  const ready = orders.filter((o) => o.state === 'ready').sort((a, b) => b.since.localeCompare(a.since)); // newest first
  const cap = (list, n) => list.slice(0, n).map((o) => tile(o, newIds.has(o.id))).join('') + (list.length > n ? `<div class="tile more">+ ${list.length - n} more</div>` : '');
  $('#prep').innerHTML = prep.length ? cap(prep, 16) : '<p class="empty">Nothing cooking right now.</p>';
  $('#ready').innerHTML = ready.length ? cap(ready, 12) : '<p class="empty">Your order will show here when it\'s ready.</p>';
}

// Live updates: any order change re-reads the board (debounced)
let timer;
const refresh = () => { clearTimeout(timer); timer = setTimeout(() => load().catch(() => {}), 150); };
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, "")}ws`);
  ws.onopen = () => { $('#conn').classList.add('on'); refresh(); };
  ws.onclose = () => { $('#conn').classList.remove('on'); setTimeout(connect, 2000); };
  ws.onmessage = (e) => { const { type } = JSON.parse(e.data); if (/^order\.|^kds\.(lines|screens|staff)|^settings\./.test(type)) refresh(); };
}

let audio;
function ding() {
  if (!audio) return;
  const t = audio.currentTime;
  [[784, 0], [1047, 0.2]].forEach(([f, d]) => {
    const o = audio.createOscillator(); const g = audio.createGain();
    o.frequency.value = f; g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.35, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.6);
    o.connect(g).connect(audio.destination); o.start(t + d); o.stop(t + d + 0.7);
  });
}
$('#start').onclick = async () => {
  try { audio = new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch { /* silent board */ }
  try { await navigator.wakeLock?.request('screen'); } catch { /* keep the TV awake in its own settings */ }
  if (!document.fullscreenElement && !document.webkitFullscreenElement) window.scranFullscreen?.();
  $('#start').hidden = true;
};

connect();
setInterval(() => refresh(), 30000); // safety net
