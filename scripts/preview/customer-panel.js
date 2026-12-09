// Preview only: a "Customer side" drawer next to the till showing the customer display, the customer's phone
// and the cafe order board, each running the real page against the preview's pretend server.
(() => {
  const DOCS = __DOCS__;
  const bridge = (extra = '') => `<script>window.fetch=(u,o)=>parent.__scranFetch(u,o);window.WebSocket=parent.WebSocket;${extra}<\/script>`;
  const doc = (name, extra) => DOCS[name].replace('<head>', `<head>${bridge(extra)}`);
  const style = document.createElement('style');
  style.textContent = `
  #csBtn { position: fixed; z-index: 50; left: 44%; bottom: 18px; background: #B81B0E; color: #fff; border: 0;
    border-radius: 999px; padding: 9px 16px; font: 700 14px system-ui, sans-serif; box-shadow: 0 4px 14px rgba(0,0,0,.4); cursor: pointer; }
  #cs { position: fixed; z-index: 60; top: 0; right: 0; bottom: 0; width: min(470px, 100vw); background: #0d0d0d; border-left: 1px solid #333;
    display: flex; flex-direction: column; font: 14px system-ui, sans-serif; color: #f4f4f4; transform: translateX(105%); transition: transform .25s; }
  #cs.open { transform: none; box-shadow: -10px 0 40px rgba(0,0,0,.6); }
  #cs header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #333; }
  #cs header b { flex: 1; font-size: 15px; }
  #cs button { font: inherit; color: inherit; background: #2a2a2a; border: 0; border-radius: 10px; padding: 8px 12px; cursor: pointer; }
  #cs .tabs { display: flex; gap: 6px; padding: 8px 12px; }
  #cs .tabs button.on { background: #B81B0E; color: #fff; font-weight: 700; }
  #cs .stage { flex: 1; min-height: 0; overflow: auto; padding: 4px 12px; display: flex; justify-content: center; align-items: flex-start; }
  #cs .frame { flex: none; border: 6px solid #2a2a2a; border-radius: 18px; overflow: hidden; background: #151515; position: relative; }
  #cs .frame iframe { border: 0; transform-origin: 0 0; position: absolute; left: 0; top: 0; }
  #cs .hint { color: #9a9a9a; padding: 0 12px 6px; margin: 0; line-height: 1.35; }
  #cs .opts { border-top: 1px solid #333; padding: 8px 12px; display: grid; grid-template-columns: 1fr; gap: 6px; }
  #cs .opts label { display: flex; gap: 8px; align-items: center; }
  #cs .opts input { accent-color: #B81B0E; width: 18px; height: 18px; }
  #cs .texts { padding: 0 12px 10px; display: grid; gap: 6px; max-height: 120px; overflow: auto; }
  #cs .sms { background: #1f3d2a; border: 1px solid #3ecf6e; border-radius: 12px; padding: 8px 10px; }
  #cs .sms small { color: #bfe8cc; display: block; }`;
  document.head.appendChild(style);

  const FRAMES = { // the device each page runs on, scaled to fit the drawer
    display: { w: 1024, h: 768, scale: 0.43, hint: 'The tablet facing the customer. After payment it shows the order number and a QR code. Tap the QR code to scan it with the “phone”.' },
    phone: { w: 390, h: 760, scale: 1, hint: 'The customer’s phone after scanning: join Scran Sausages first (or “Not now”), then the order live from the kitchen. The pretend kitchen picks orders up after 6 seconds.' },
    board: { w: 1100, h: 700, scale: 0.4, hint: 'The TV in the cafe: every order in progress, first name or number only, never items. Chef names show when the setting below is on.' },
  };
  const el = document.createElement('div');
  el.innerHTML = `<button id="csBtn">📱 Customer side</button>
  <aside id="cs" aria-label="Customer side">
    <header><b>Customer side (preview)</b><button id="csClose">Close</button></header>
    <div class="tabs"><button data-tab="display">Customer display</button><button data-tab="phone">Phone</button><button data-tab="board">Cafe board</button></div>
    <p class="hint" id="csHint"></p>
    <div class="stage" id="csStage"></div>
    <div class="opts">
      <label><input type="checkbox" data-s="chef_names_on_tracker"> Chef names on customers’ phones</label>
      <label><input type="checkbox" data-s="chef_names_on_board"> Chef names on the cafe board</label>
      <label><input type="checkbox" data-s="ready_texts"> Text loyalty members when takeaway is ready (pretend texts below)</label>
      <label><input type="checkbox" id="csPause"> Pause the pretend kitchen</label>
    </div>
    <div class="texts" id="csTexts"></div>
  </aside>`;
  document.body.append(...el.children);
  const $ = (s) => document.querySelector(s);
  const frames = {};
  let tab = 'display';
  let phoneToken = null;

  function frame(name) {
    if (frames[name]) return frames[name];
    const f = FRAMES[name];
    const box = document.createElement('div'); box.className = 'frame';
    box.style.width = `${f.w * f.scale}px`; box.style.height = `${f.h * f.scale}px`;
    const iframe = document.createElement('iframe');
    iframe.style.width = `${f.w}px`; iframe.style.height = `${f.h}px`; iframe.style.transform = `scale(${f.scale})`;
    box.appendChild(iframe);
    frames[name] = { box, iframe };
    load(name);
    return frames[name];
  }
  function load(name) {
    const { iframe } = frames[name];
    if (name === 'phone') {
      iframe.srcdoc = phoneToken ? doc('phone', `window.__TRACK_TOKEN=${JSON.stringify(phoneToken)};`)
        : '<body style="margin:0;background:#151515;color:#9a9a9a;font:17px system-ui;display:grid;place-items:center;height:100vh;text-align:center;padding:24px">Take a payment on the till, then tap the QR code on the customer display to scan it.</body>';
    } else if (name === 'display') {
      iframe.srcdoc = doc('display', 'addEventListener("click",(e)=>{if(e.target.closest("#qr"))parent.__scranOpenPhone();});');
    } else iframe.srcdoc = doc(name, 'addEventListener("DOMContentLoaded",()=>{const s=document.getElementById("start");if(s)s.hidden=true;});');
  }
  function show(name) {
    tab = name;
    document.querySelectorAll('#cs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
    $('#csHint').textContent = FRAMES[name].hint;
    const stage = $('#csStage');
    Object.values(frames).forEach((f) => { f.box.hidden = true; });
    const f = frame(name); if (f.box.parentNode !== stage) stage.appendChild(f.box);
    f.box.hidden = false;
  }
  document.querySelectorAll('#cs [data-tab]').forEach((b) => { b.onclick = () => show(b.dataset.tab); });
  const syncOpts = async () => {
    const s = await (await window.fetch('api/settings')).json();
    document.querySelectorAll('#cs [data-s]').forEach((i) => { i.checked = !!s[i.dataset.s]; });
  };
  document.querySelectorAll('#cs [data-s]').forEach((i) => { i.onchange = () => window.fetch('api/settings', { method: 'PATCH', body: JSON.stringify({ [i.dataset.s]: i.checked }) }); });
  $('#csPause').onchange = () => { window.__kitchenPaused = $('#csPause').checked; };
  $('#csBtn').onclick = () => { $('#cs').classList.add('open'); syncOpts(); show(tab); };
  $('#csClose').onclick = () => $('#cs').classList.remove('open');
  window.__scranTexted = (phone, body) => {
    const d = document.createElement('div'); d.className = 'sms';
    d.innerHTML = `<small>Text to ${phone.replace(/^(\d{5})/, '$1 ')} (pretend, nothing is sent)</small>`;
    d.append(body); $('#csTexts').prepend(d);
  };
  window.__customerSide = { openPhone(token) {
    if (!token) return;
    phoneToken = token; $('#cs').classList.add('open');
    frame('phone'); load('phone'); show('phone');
  } };
  // Opens with the customer display showing, so the QR code is seen straight after the first payment
  frame('display');
})();
