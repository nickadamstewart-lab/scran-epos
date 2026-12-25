// Scran online ordering: menu → basket → pay → follow the order. Talks only to api/... next to this page (server/online.js).
// The server checks every price, choice and time again, so nothing here is trusted.
{
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const gbp = (p) => `£${(p / 100).toFixed(2)}`;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(`scran.order.${k}`)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(`scran.order.${k}`, JSON.stringify(v)); } catch { /* private browsing */ } },
  };
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

  async function api(path, body) {
    let res;
    try {
      res = await fetch(`api/${path}`, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new Error('We can’t reach the café. Check your connection and try again.'); }
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(out.error || 'Something went wrong. Try again.'), { status: res.status });
    return out;
  }

  const state = {
    shop: null, menu: null, items: new Map(), times: null,
    type: store.get('type', 'collection'), when: 'asap',
    basket: store.get('basket', []), // [{ item_id, quantity, modifier_ids, notes }]
    requestId: newId(), // one per basket: changing the basket makes a new one, retrying doesn't
  };

  // ---------- Times ----------
  const day = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(d);
  const clock = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`; };
  const dayName = (date) => (date === day() ? 'Today' : date === day(new Date(Date.now() + 864e5)) ? 'Tomorrow'
    : new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' }));
  const isoClock = (iso) => clock(new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }));
  const waitText = (w) => `${w.min} to ${w.max} mins`;
  const whenText = () => (state.when === 'asap' ? `As soon as we can, ${state.times ? waitText(state.times.wait) : ''}` : state.when ? `${dayName(state.when.slice(0, 10))}, ${clock(state.when.slice(11))}` : 'No times left');

  async function loadTimes() {
    state.times = await api(`times?type=${state.type}&items=${count()}`);
    const { asap, days } = state.times;
    const still = state.when && state.when !== 'asap' && days.some((d) => d.date === state.when.slice(0, 10) && d.times.includes(state.when.slice(11)));
    if (state.when === 'asap' ? !asap : !still) state.when = asap ? 'asap' : days[0] ? `${days[0].date} ${days[0].times[0]}` : null;
  }

  // ---------- Basket ----------
  const count = () => state.basket.reduce((t, l) => t + l.quantity, 0);
  const optionsOf = (l) => { const item = state.items.get(l.item_id); return item ? item.groups.flatMap((g) => g.options).flatMap((o) => l.modifier_ids.filter((id) => id === o.id).map(() => o)) : []; };
  // The choices on a line as people read them: "1 White sugar" picked three times is "3 White sugar".
  const optionNames = (mods = []) => {
    const n = new Map(); for (const m of mods) n.set(m.name, (n.get(m.name) || 0) + 1);
    return [...n].map(([name, k]) => (k === 1 ? name : /^1 /.test(name) ? `${k} ${name.slice(2)}` : `${k} × ${name}`));
  };
  const pickedIn = (g, ids) => ids.filter((id) => g.options.some((o) => o.id === id)).length;
  const unit = (l) => (state.items.get(l.item_id)?.price_pence ?? 0) + optionsOf(l).reduce((t, o) => t + o.price_pence, 0);
  const food = () => state.basket.reduce((t, l) => t + unit(l) * l.quantity, 0);
  const charge = () => (state.type === 'delivery' ? state.shop.delivery.charge_pence : 0);
  const total = () => food() + charge();
  const short = () => (state.type === 'delivery' ? Math.max(0, state.shop.delivery.minimum_pence - food()) : 0);
  const canOrder = () => state.shop.taking_orders && !!state.when && count() > 0 && !short();

  /** Drop anything that's gone from the menu or sold out since they last looked. */
  function tidyBasket() {
    const gone = [];
    state.basket = state.basket.filter((l) => {
      const item = state.items.get(l.item_id);
      const ok = item && !item.sold_out && Number.isInteger(l.quantity) && l.quantity > 0 && Array.isArray(l.modifier_ids)
        && l.modifier_ids.every((id) => item.groups.some((g) => g.options.some((o) => o.id === id)))
        && item.groups.every((g) => { const n = pickedIn(g, l.modifier_ids); return n >= g.min && n <= g.max; });
      if (!ok) gone.push(item?.name || 'Something');
      return ok;
    });
    if (gone.length) toast(`${gone.join(', ')} ${gone.length > 1 ? 'are' : 'is'} no longer available, so we’ve taken ${gone.length > 1 ? 'them' : 'it'} out`);
  }
  function basketChanged() {
    state.requestId = newId();
    store.set('basket', state.basket);
    renderBasket(); renderCounts();
  }
  function addLine(line, at = null) {
    const same = (a) => a.item_id === line.item_id && (a.notes || '') === (line.notes || '') && [...a.modifier_ids].sort().join() === [...line.modifier_ids].sort().join();
    if (at != null) state.basket.splice(at, 1);
    const twin = state.basket.find(same);
    if (twin) twin.quantity = Math.min(state.shop.max_quantity, twin.quantity + line.quantity);
    else state.basket.splice(at ?? state.basket.length, 0, line);
    basketChanged();
  }

  function basketHtml(inDialog) {
    const lines = state.basket.map((l, i) => {
      const item = state.items.get(l.item_id);
      const extra = [...optionNames(optionsOf(l)), l.notes && `“${l.notes}”`].filter(Boolean).join(', ');
      return `<li><b>${esc(item.name)}</b><b>${gbp(unit(l) * l.quantity)}</b>${extra ? `<span class="o">${esc(extra)}</span>` : ''}
        <span class="step"><button type="button" data-less="${i}" aria-label="One less ${esc(item.name)}">−</button><span>${l.quantity}</span><button type="button" data-more="${i}" aria-label="One more ${esc(item.name)}">+</button></span>
        <button type="button" class="link ed" data-edit="${i}">Change</button></li>`;
    }).join('');
    const why = !state.shop.taking_orders ? state.shop.message : !state.when ? 'There are no times left to order for right now.'
      : short() ? `Delivery starts at ${gbp(state.shop.delivery.minimum_pence)}. ${gbp(short())} to go.` : '';
    return `<div class="bk-head"><h2>Your basket</h2>${inDialog ? '<button class="x" style="position:static" type="button" data-close aria-label="Close">×</button>' : ''}</div>
      ${lines ? `<ul class="bk-lines">${lines}</ul>` : '<p class="empty"><b>Nowt in here yet</b>Pick summat off the menu.</p>'}
      ${lines ? `<div class="bk-foot">${why ? `<p class="nudge">${esc(why)}</p>` : ''}
        ${charge() ? `<p class="sum"><span>Delivery</span><span>${gbp(charge())}</span></p>` : ''}
        <p class="sum tot"><span>Total</span><span>${gbp(total())}</span></p>
        <button type="button" class="btn big mid" data-checkout ${canOrder() ? '' : 'disabled'}>Checkout</button></div>` : ''}`;
  }
  function renderBasket() {
    $('#side').innerHTML = basketHtml(false);
    if ($('#basketDlg').open) { if (count()) $('#basketDlg').innerHTML = basketHtml(true); else $('#basketDlg').close(); }
    $('#navCount').textContent = count();
    const show = count() > 0 && !$('#shopView').hidden;
    $('#barBasket').hidden = !show; document.body.classList.toggle('has-bar', show);
    $('#barBasket').innerHTML = `<span>View basket (${count()})</span><span>${gbp(total())}</span>`;
  }
  function onBasketClick(e) {
    const b = e.target.closest('button'); if (!b) return;
    if ('close' in b.dataset) return b.closest('dialog').close();
    if ('checkout' in b.dataset) return openCheckout();
    const i = Number(b.dataset.more ?? b.dataset.less ?? b.dataset.edit);
    const l = state.basket[i]; if (!l) return;
    if ('edit' in b.dataset) return openItem(l.item_id, i);
    l.quantity += 'more' in b.dataset ? 1 : -1;
    if (l.quantity > state.shop.max_quantity) { l.quantity = state.shop.max_quantity; toast('Need more than that? Give us a ring.'); }
    if (l.quantity < 1) state.basket.splice(i, 1);
    const again = 'more' in b.dataset ? `[data-more="${i}"]` : `[data-less="${i}"]`; const root = b.closest('dialog, aside');
    basketChanged();
    $(again, root)?.focus();
  }

  // ---------- The menu ----------
  const STAR = /scranwich/i;
  const itemHtml = (i) => `<button type="button" class="item${STAR.test(i.name) ? ' star' : ''}" data-item="${i.id}" ${i.sold_out ? 'disabled' : ''}>
    <b>${esc(i.name)}</b>${i.description ? `<span class="d">${esc(i.description)}</span>` : ''}
    <span class="p">${i.sold_out ? 'Sold out' : gbp(i.price_pence)}${!i.sold_out && i.left ? `<small>Only ${i.left} left</small>` : ''}</span>
    ${i.sold_out ? '' : '<span class="add" aria-hidden="true">+</span>'}</button>`;
  function renderMenu() {
    const pop = state.menu.popular.map((id) => state.items.get(id)).filter((i) => i && !i.sold_out);
    const secs = [...(pop.length >= 4 ? [{ id: 'popular', name: 'Most ordered', items: pop }] : []), ...state.menu.categories];
    $('#cats').innerHTML = secs.map((c) => `<a href="#sec-${c.id}">${esc(c.name)}</a>`).join('');
    $('#menu').innerHTML = secs.map((c) => {
      const subs = [null, ...new Set(c.items.map((i) => i.subgroup).filter(Boolean))];
      const inner = c.id === 'popular' ? `<div class="items">${c.items.map(itemHtml).join('')}</div>`
        : subs.map((s) => { const list = c.items.filter((i) => (i.subgroup || null) === s); return list.length ? `${s ? `<h3 class="sub">${esc(s)}</h3>` : ''}<div class="items">${list.map(itemHtml).join('')}</div>` : ''; }).join('');
      return `<section class="sec" id="sec-${c.id}"><h2>${esc(c.name)}</h2>${inner}</section>`;
    }).join('');
    renderCounts(); watchSections();
  }
  function renderCounts() {
    for (const b of $$('[data-item]')) {
      const n = state.basket.filter((l) => l.item_id === Number(b.dataset.item)).reduce((t, l) => t + l.quantity, 0);
      const a = $('.add', b); if (a) { a.textContent = n || '+'; a.classList.toggle('n', n > 0); }
    }
  }
  let sectionWatch = null;
  function watchSections() {
    const links = $$('#cats a');
    const mark = (id) => links.forEach((a) => {
      const on = a.hash === `#${id}`; if (on === a.classList.contains('on')) return;
      a.classList.toggle('on', on);
      if (on) { a.setAttribute('aria-current', 'true'); $('#cats').scrollTo({ left: a.offsetLeft - links[0].offsetLeft, behavior: 'smooth' }); } else a.removeAttribute('aria-current');
    });
    sectionWatch?.disconnect();
    sectionWatch = new IntersectionObserver((es) => { const e = es.find((x) => x.isIntersecting); if (e) mark(e.target.id); }, { rootMargin: '-150px 0px -70% 0px' });
    $$('.sec').forEach((s) => sectionWatch.observe(s));
    if (links[0]) mark(links[0].hash.slice(1));
  }

  function renderHero() {
    const { shop } = state;
    $('#testbar').hidden = !shop.pretend_payments;
    const live = shop[state.type];
    $('#openLine').textContent = !shop.taking_orders ? shop.message
      : live.asap ? `We’re on. ${state.type === 'delivery' ? 'At your door' : 'Ready to collect'} in about ${waitText(state.times.wait)}.`
        : state.when ? `We’re not cooking right now, but you can get your order in for ${whenText().replace(/^(Today|Tomorrow)/, (d) => d.toLowerCase())}.` : 'We’re shut for now. Check back soon.';
    $('#how').innerHTML = `<button type="button" data-type="collection" aria-pressed="${state.type === 'collection'}"><b>Collect</b><small>From the café</small></button>
      <button type="button" data-type="delivery" aria-pressed="${state.type === 'delivery'}" ${shop.delivery.enabled ? '' : 'disabled'}><b>Delivery</b><small>${!shop.delivery.enabled ? 'Off right now' : shop.delivery.charge_pence ? gbp(shop.delivery.charge_pence) : 'Free'}</small></button>`;
    $('#whenBtn').hidden = !shop.taking_orders || !state.when;
    $('#whenText').textContent = whenText();
    const p = shop.contact_phone;
    $('#footContact').innerHTML = `${shop.hours_today ? `Open today ${esc(clock(shop.hours_today.slice(0, 5)))} to ${esc(clock(shop.hours_today.slice(6)))}` : 'Closed today'}${p ? `<br>Ring us on <a href="tel:${esc(p.replace(/\s/g, ''))}">${esc(p)}</a>` : ''}`;
  }
  async function setType(type) {
    if (type === state.type) return;
    const was = state.type; state.type = type;
    try { await loadTimes(); store.set('type', type); state.requestId = newId(); } catch (err) { state.type = was; toast(err.message); }
    renderHero(); renderBasket();
  }

  // ---------- One item and its choices ----------
  const dlg = { item: null, at: null, qty: 1 };
  const picked = () => [...$$('#itemDlg [data-opt]:checked').map((i) => Number(i.value)),
    ...$$('#itemDlg [data-count]').flatMap((c) => Array(Number(c.dataset.n)).fill(Number(c.dataset.count)))];
  // A choice you can have more than one of gets a full-width row with minus and plus; anything else is a tick or a dot
  const optionHtml = (g, o, ids) => (o.up_to
    ? `<div class="opt count" data-count="${o.id}" data-upto="${o.up_to}" data-n="${ids.filter((id) => id === o.id).length}"><span class="nm"><span>${esc(o.label)}</span>${o.price_pence ? `<em>+${gbp(o.price_pence)}</em>` : ''}</span>
      <span class="step"><button type="button" data-c="-1" aria-label="One less: ${esc(o.label)}">−</button><output></output><button type="button" data-c="1" aria-label="One more: ${esc(o.label)}">+</button></span></div>`
    : `<label class="opt"><input type="${g.max === 1 ? 'radio' : 'checkbox'}" name="g${g.id}" value="${o.id}" data-opt ${ids.includes(o.id) ? 'checked' : ''}><span>${esc(o.label)}</span>${o.price_pence ? `<em>+${gbp(o.price_pence)}</em>` : ''}</label>`);
  // One bread in several sizes: a row for the bread, and its sizes open up underneath once it's picked
  const sizesHtml = (g, ids) => {
    const sizes = g.options.filter((o) => o.size); const on = sizes.some((o) => ids.includes(o.id));
    return `<div class="nest"><label class="opt"><input type="radio" name="g${g.id}" data-sized ${on ? 'checked' : ''}><span>${esc(sizes[0].size.of)}</span></label>
      <div class="sizes" role="radiogroup" aria-label="${esc(sizes[0].size.of)} size" ${on ? '' : 'hidden'}>${sizes.map((o) => `<label><input type="radio" name="s${g.id}" value="${o.id}" data-opt ${ids.includes(o.id) ? 'checked' : ''}><b>${esc(o.size.name)}</b><small>${esc(o.size.note || 'Standard')}</small>${o.price_pence ? `<em>+${gbp(o.price_pence)}</em>` : ''}</label>`).join('')}</div></div>`;
  };
  const optionsHtml = (g, ids) => {
    const first = g.options.find((o) => o.size);
    return g.options.map((o) => (o === first ? sizesHtml(g, ids) : o.size ? '' : optionHtml(g, o, ids))).join('');
  };
  /** Picking the bread starts on its first size; picking another bread (or none) forgets the size. */
  function syncSizes() {
    for (const nest of $$('#itemDlg .nest')) {
      const on = $('[data-sized]', nest).checked; const sizes = $$('.sizes input', nest);
      $('.sizes', nest).hidden = !on;
      if (!on) sizes.forEach((i) => { i.checked = false; }); else if (!sizes.some((i) => i.checked)) sizes[0].checked = true;
    }
  }
  // One is picked to start with (bacon cooked Regular): they can change it, but not leave it empty
  const startsPicked = (g) => g.max === 1 && g.options.some((o) => o.is_default);
  function openItem(id, at = null) {
    const item = state.items.get(id); if (!item) return;
    const line = at != null ? state.basket[at] : null;
    Object.assign(dlg, { item, at, qty: line?.quantity ?? 1 });
    const start = line ? line.modifier_ids : item.groups.flatMap((g) => g.options).filter((o) => o.is_default).map((o) => o.id);
    const need = (g) => (startsPicked(g) ? '' : g.min ? 'Pick one' : g.max === 1 ? 'Optional' : `Up to ${!g.options[0].up_to ? Math.min(g.max, g.options.length) : g.options[0].up_to < g.max ? `${g.options[0].up_to} of each` : g.max}`);
    $('#itemDlg').innerHTML = `<div class="sh-head"><h2 id="itemName">${esc(item.name)}</h2>${item.description ? `<p>${esc(item.description)}</p>` : ''}<button class="x" type="button" data-close aria-label="Close">×</button></div>
      <div class="sh-body">${item.groups.map((g) => `<fieldset data-group="${g.id}"><legend>${esc(g.name)}<small data-need="${esc(need(g))}">${esc(need(g))}</small></legend>
        <div class="opts${g.options.some((o) => o.label.length > 18) ? ' long' : ''}">${optionsHtml(g, start)}</div></fieldset>`).join('')}
        <label class="f">Owt else we should know? <small>Optional</small><textarea id="itemNotes" maxlength="140" placeholder="No salt, extra crispy">${esc(line?.notes || '')}</textarea></label></div>
      <div class="sh-foot"><span class="step"><button type="button" data-q="-1" aria-label="One less">−</button><span id="itemQty"></span><button type="button" data-q="1" aria-label="One more">+</button></span><button class="btn big" type="button" id="itemAdd"></button></div>`;
    showItemTotal();
    if (!$('#itemDlg').open) $('#itemDlg').showModal();
    $('#itemDlg .sh-body').scrollTop = 0;
  }
  function showItemTotal() {
    syncSizes();
    const { item, qty, at } = dlg;
    const ids = picked();
    for (const g of item.groups) {
      const f = $(`#itemDlg [data-group="${g.id}"]`); const n = pickedIn(g, ids);
      if (g.min && n >= g.min) f.classList.remove('miss');
      const s = $('small', f); const ok = g.min > 0 && n >= g.min; s.classList.toggle('done', ok); s.textContent = ok && s.dataset.need ? 'Done' : s.dataset.need;
      $$('[data-count]', f).forEach((c) => {
        c.classList.toggle('on', c.dataset.n > 0); $('output', c).textContent = c.dataset.n;
        $('[data-c="-1"]', c).disabled = c.dataset.n === '0'; $('[data-c="1"]', c).disabled = n >= g.max || Number(c.dataset.n) >= Number(c.dataset.upto);
      });
      if (g.max > 1) $$('input', f).forEach((i) => { i.disabled = !i.checked && n >= g.max; });
    }
    $('#itemQty').textContent = qty;
    $('#itemAdd').innerHTML = `<span>${at != null ? 'Save' : 'Add'}</span><span>${gbp(unit({ item_id: item.id, modifier_ids: ids }) * qty)}</span>`;
  }
  $('#itemDlg').addEventListener('change', showItemTotal);
  // Tapping a chosen optional radio again clears it
  $('#itemDlg').addEventListener('pointerdown', (e) => { const r = e.target.closest('.opt')?.querySelector('input[type=radio]'); if (r) r.dataset.was = r.checked ? '1' : ''; });
  $('#itemDlg').addEventListener('click', (e) => {
    const r = e.target.matches('input[type=radio]') ? e.target : null;
    if (r?.dataset.was === '1') { r.dataset.was = ''; const g = dlg.item.groups.find((x) => r.name === `g${x.id}`); if (g && !g.min && !startsPicked(g)) { r.checked = false; showItemTotal(); } }
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.c) {
      const row = b.closest('[data-count]'); row.dataset.n = Math.max(0, Number(row.dataset.n) + Number(b.dataset.c)); return showItemTotal();
    }
    if (b.dataset.q) {
      const left = dlg.item.left ?? state.shop.max_quantity;
      dlg.qty = Math.max(1, Math.min(state.shop.max_quantity, left, dlg.qty + Number(b.dataset.q))); return showItemTotal();
    }
    if (b.id !== 'itemAdd') return;
    const ids = picked();
    const miss = dlg.item.groups.filter((g) => pickedIn(g, ids) < g.min);
    if (miss.length) {
      miss.forEach((g) => $(`#itemDlg [data-group="${g.id}"]`).classList.add('miss'));
      const f = $(`#itemDlg [data-group="${miss[0].id}"]`); f.scrollIntoView({ block: 'start', behavior: 'smooth' }); $('input', f).focus({ preventScroll: true });
      return toast(`Still to pick: ${miss.map((g) => g.name.replace(/\?$/, '')).join(', ')}`);
    }
    addLine({ item_id: dlg.item.id, quantity: dlg.qty, modifier_ids: ids, notes: $('#itemNotes').value.trim() }, dlg.at);
    $('#itemDlg').close();
    toast(dlg.at != null ? 'Changed' : `${dlg.item.name} added`);
  });

  // ---------- When ----------
  async function openWhen() {
    try { await loadTimes(); } catch (err) { return toast(err.message); }
    const { asap, days, wait } = state.times;
    const cur = state.when !== 'asap' && state.when ? state.when : null;
    const dates = days.map((d) => `<option value="${d.date}" ${cur?.startsWith(d.date) ? 'selected' : ''}>${esc(dayName(d.date))}</option>`).join('');
    $('#whenDlg').innerHTML = `<div class="sh-head"><h2 id="whenTitle">When d’you want it?</h2><button class="x" type="button" data-close aria-label="Close">×</button></div>
      <div class="sh-body"><fieldset><legend class="mono" hidden>When</legend><div class="opts" style="grid-template-columns:1fr">
        <label class="opt"><input type="radio" name="w" value="asap" ${asap ? '' : 'disabled'} ${state.when === 'asap' ? 'checked' : ''}><span>As soon as we can</span><em>${asap ? waitText(wait) : 'Not right now'}</em></label>
        ${days.length ? `<label class="opt"><input type="radio" name="w" value="later" ${cur ? 'checked' : ''}><span>Pick a time</span></label>` : ''}</div></fieldset>
        <div class="two" id="later" ${cur ? '' : 'hidden'}><label class="f">Day<select id="wDay">${dates}</select></label><label class="f">Time<select id="wTime"></select></label></div></div>
      <div class="sh-foot"><button class="btn big mid" type="button" id="whenSave">That’ll do</button></div>`;
    const fill = () => { const d = days.find((x) => x.date === $('#wDay').value); $('#wTime').innerHTML = (d?.times || []).map((t) => `<option value="${t}" ${cur === `${d.date} ${t}` ? 'selected' : ''}>${clock(t)}</option>`).join(''); };
    fill(); $('#wDay').onchange = fill;
    $$('[name=w]', $('#whenDlg')).forEach((r) => { r.onchange = () => { $('#later').hidden = r.value !== 'later'; }; });
    $('#whenSave').onclick = () => {
      const v = $('[name=w]:checked', $('#whenDlg'))?.value;
      if (v) state.when = v === 'asap' ? 'asap' : `${$('#wDay').value} ${$('#wTime').value}`;
      state.requestId = newId();
      $('#whenDlg').close(); renderHero(); renderBasket();
      if ($('#checkoutDlg').open) $('#coWhen').textContent = whenText();
    };
    $('#whenDlg').showModal();
  }

  // ---------- Checkout ----------
  const FIELDS = ['name', 'phone', 'email', 'address', 'postcode'];
  async function openCheckout() {
    try { [state.shop] = await Promise.all([api('shop'), loadTimes()]); } catch (err) { return toast(err.message); }
    renderHero(); renderBasket();
    if (!canOrder()) return toast(state.shop.message || 'We can’t take that order right now');
    $('#basketDlg').close();
    const me = store.get('me', {});
    const { shop, type } = state;
    const earns = Math.floor(total() / shop.loyalty.per_sausage_pence);
    const field = (id, label, attrs, small = '') => `<label class="f">${label}${small ? ` <small>${small}</small>` : ''}<input id="co-${id}" name="${id}" value="${esc(me[id] || '')}" ${attrs}></label>`;
    const counter = shop.pay_on_collection && type === 'collection';
    $('#checkoutDlg').innerHTML = `<div class="sh-head"><h2 id="coTitle">Nearly there</h2><button class="x" type="button" data-close aria-label="Close">×</button></div>
      <form id="coForm" class="sh-body" novalidate>
        <div class="box" style="display:flex;justify-content:space-between;align-items:center;gap:12px"><span>${type === 'delivery' ? 'Delivery' : 'Collection'}<br><b id="coWhen">${esc(whenText())}</b></span><button type="button" class="link" id="coChange">Change</button></div>
        ${field('name', 'Your name', 'autocomplete="given-name" maxlength="40" required')}
        ${field('phone', 'Mobile number', 'type="tel" inputmode="tel" autocomplete="tel" required', type === 'delivery' ? 'For the driver' : 'In case we need you')}
        ${type === 'delivery' ? field('address', 'House number and street', 'autocomplete="street-address" maxlength="160" required') + field('postcode', 'Postcode', 'autocomplete="postal-code" maxlength="8" autocapitalize="characters" required') : ''}
        <label class="f">Note for the kitchen <small>Optional</small><textarea id="co-notes" name="notes" maxlength="300"></textarea></label>
        ${shop.contact_phone ? `<p class="muted">Got an allergy? Ring us on ${esc(shop.contact_phone)} before you order.</p>` : '<p class="muted">Got an allergy? Speak to us before you order.</p>'}
        <div class="box yellow"><label class="tick"><input type="checkbox" id="co-loyalty" ${me.loyalty ? 'checked' : ''}><span><b>Collect Scran Sausages</b><br>A sausage for every ${gbp(shop.loyalty.per_sausage_pence).replace('.00', '')} you spend, ${shop.loyalty.sausages_for_reward} gets you ${gbp(shop.loyalty.reward_pence).replace('.00', '')} off.${earns ? ` This order earns ${earns}.` : ''}</span></label>
          <div id="co-more" ${me.loyalty ? '' : 'hidden'}>${field('email', 'Email', 'type="email" autocomplete="email"', 'Optional')}
          <label class="tick"><input type="checkbox" id="co-marketing"><span>Send me Scran news and offers by email</span></label></div></div>
        ${counter ? `<fieldset><legend>How are you paying?</legend><div class="opts">${shop.pay_online ? '<label class="opt"><input type="radio" name="pay" value="online" checked><span>Card, now</span></label>' : ''}<label class="opt"><input type="radio" name="pay" value="collection" ${shop.pay_online ? '' : 'checked'}><span>When I collect</span></label></div></fieldset>` : ''}
        <p class="err" id="coErr" role="alert" hidden></p>
      </form>
      <div class="sh-foot"><button class="btn big" type="submit" form="coForm" id="coGo"></button></div>`;
    const payBy = () => $('[name=pay]:checked', $('#coForm'))?.value || 'online';
    const label = () => { $('#coGo').innerHTML = `<span>${payBy() === 'online' ? 'Pay by card' : 'Place order'}</span><span>${gbp(total())}</span>`; };
    label();
    $('#coForm').onchange = () => { label(); $('#co-more').hidden = !$('#co-loyalty').checked; };
    $('#coChange').onclick = openWhen;
    $('#coForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(FIELDS.map((k) => [k, $(`#co-${k}`)?.value.trim() ?? me[k] ?? '']));
      const loyalty = $('#co-loyalty').checked;
      const fail = (msg, el) => { $('#coErr').textContent = msg; $('#coErr').hidden = false; (el || $('#coErr')).scrollIntoView({ block: 'center' }); el?.focus(); };
      $('#coErr').hidden = true;
      if (!f.name) return fail('Tell us your name so we can shout it', $('#co-name'));
      if (f.phone.replace(/\D/g, '').length < 10) return fail('We need a phone number, e.g. 07700 900123', $('#co-phone'));
      $('#coGo').disabled = true;
      try {
        if (type === 'delivery') {
          if (!f.address) return fail('Where are we bringing it? Add your address.', $('#co-address'));
          const p = f.postcode ? await api(`postcode/${encodeURIComponent(f.postcode)}`) : { valid: false };
          if (!p.valid) return fail('That postcode doesn’t look right', $('#co-postcode'));
          if (!p.delivers) return fail('Sorry, that’s outside our delivery area. You can still collect.', $('#co-postcode'));
        }
        store.set('me', { ...me, ...f, loyalty });
        const r = await api('orders', { request_id: state.requestId, order_type: type, when: state.when, pay: payBy(), ...f, email: loyalty ? f.email : '',
          notes: $('#co-notes').value, loyalty, marketing_ok: loyalty && $('#co-marketing').checked, expected_total_pence: total(),
          items: state.basket.map(({ item_id, quantity, modifier_ids, notes }) => ({ item_id, quantity, modifier_ids, notes })) });
        $('#checkoutDlg').close();
        openOrder(r.token);
        if (r.pay_url && r.pay_url !== 'pretend') location.assign(r.pay_url);
      } catch (err) {
        fail(err.message);
        // Something may have sold out, changed price or closed: show the truth behind the form. Same try again = same order.
        if (err.status === 400) refresh().then(() => { if ($('#checkoutDlg').open) { label(); $('#coWhen').textContent = whenText(); if (!count()) $('#checkoutDlg').close(); } }).catch(() => {});
      } finally { if ($('#coGo')) $('#coGo').disabled = false; }
    };
    $('#checkoutDlg').showModal();
  }

  // ---------- Following the order ----------
  let token = null; let view = null; let timer = null; let hits = 0;
  const setUrl = (t) => { try { history.replaceState(null, '', t ? `?o=${encodeURIComponent(t)}` : location.pathname); } catch { /* previews can't change the address */ } };
  function openOrder(t) {
    $('#toast').classList.remove('on');
    token = t; view = null; hits = 0; setUrl(t);
    $('#shopView').hidden = true; $('#orderView').hidden = false; $('#navBasket').hidden = true;
    renderBasket(); window.scrollTo(0, 0);
    $('#orderView').innerHTML = '<p class="loading">Finding your order…</p>';
    follow();
  }
  async function backToMenu() {
    clearTimeout(timer); token = null; setUrl(null);
    $('#orderView').hidden = true; $('#shopView').hidden = false; $('#navBasket').hidden = false;
    window.scrollTo(0, 0);
    if (state.menu) renderBasket();
    await refresh().catch((err) => toast(err.message));
  }
  async function follow() {
    clearTimeout(timer);
    const t = token; if (!t) return;
    try {
      const v = await api(`orders/${encodeURIComponent(t)}`);
      if (t !== token) return;
      showOrder(v);
    } catch (err) {
      if (t !== token) return;
      if (err.status === 404) { $('#orderView').innerHTML = '<div class="tick-card off"><h1>We can’t find that order</h1><p>Give us a ring and we’ll have a look.</p></div><div class="stack"><button class="btn big mid" data-menu>Back to the menu</button></div>'; return; }
      if (!view) $('#orderView').innerHTML = `<p class="loading">${esc(err.message)}</p>`;
    }
    hits++;
    if (view && ['collected', 'cancelled'].includes(view.stage)) return;
    timer = setTimeout(follow, view?.stage === 'paying' ? (hits < 40 ? 3000 : 10000) : view?.stage === 'scheduled' ? 30000 : 6000);
  }
  function showOrder(v) {
    // The basket is only finished with once the order is really in
    if (v.stage !== 'paying' && v.stage !== 'cancelled' && view?.stage !== v.stage && store.get('done', null) !== token) { store.set('done', token); state.basket = []; basketChanged(); }
    const same = view && JSON.stringify(view) === JSON.stringify(v); view = v;
    if (!same) renderOrder();
  }
  function renderOrder() {
    const v = view; const delivery = v.order_type === 'delivery';
    const pretend = state.shop?.pretend_payments;
    const card = (cls, h, p) => `<div class="tick-card ${cls}">${v.number ? `<p class="no">Order <b>${v.number}</b>${esc(v.name || '')}</p>` : ''}<h1>${esc(h)}</h1><p>${esc(p)}</p></div>`;
    const bill = `<section class="panel"><h2>What you ordered</h2><ul>${v.bill.map((l) => `<li><b>${l.qty} × ${esc(l.name)}</b><span>${gbp(l.total_pence)}</span>${l.options.length || l.notes ? `<small>${esc([...l.options, l.notes && `“${l.notes}”`].filter(Boolean).join(', '))}</small>` : ''}</li>`).join('')}</ul>
      <p class="sum tot" style="margin-top:14px"><span>${v.payment === 'paid' ? 'Paid' : v.payment === 'on_collection' && v.to_pay_pence ? 'To pay when you collect' : 'Total'}</span><span>${gbp(v.total_pence)}</span></p></section>`;

    if (v.stage === 'paying') {
      const failed = v.payment === 'failed';
      $('#orderView').innerHTML = card(failed ? 'off' : '', failed ? 'Card didn’t go through' : pretend ? 'Pretend payment' : 'Waiting for your payment',
        failed ? 'You’ve not been charged. Have another go, or change your order.' : pretend ? 'On the real page this is SumUp’s secure card page. Pick what happens.' : 'We’ll start cooking as soon as it’s gone through. If you’ve paid, hang on a sec.')
        + `<div class="stack">${pretend && !failed ? `<button class="btn big" data-pretend="1"><span>Pay</span><span>${gbp(v.total_pence)}</span></button><button class="btn big mid cream" data-pretend="0">Card declined</button>`
          : `<button class="btn big" data-pay><span>${failed ? 'Try again' : 'Go to payment'}</span><span>${gbp(v.total_pence)}</span></button>`}<button class="link" data-cancel>Back to my basket</button></div>${bill}`;
      return;
    }
    if (v.stage === 'cancelled') {
      $('#orderView').innerHTML = card('off', v.payment === 'expired' ? 'Order not placed' : 'Order cancelled', v.payment === 'expired' ? 'It wasn’t paid for, so we’ve let it go. You’ve not been charged.'
        : v.payment === 'refunded' ? 'We’ve sent your money back to your card.' : 'Give us a ring if you weren’t expecting this.') + `<div class="stack"><button class="btn big mid" data-menu>Back to the menu</button></div>${bill}`;
      return;
    }
    const chef = v.chefs.join(' and ');
    const at = v.scheduled_for ? isoClock(v.scheduled_for) : null;
    const [h, p] = {
      scheduled: [`Booked in for ${at}`, `${dayName(day(new Date(v.scheduled_for)))}. We’ll start cooking just before, so it’s fresh.`],
      placed: ['Got it. Ta very much.', at ? `It’s with the kitchen, ready for ${at}.` : 'It’s with the kitchen. We’ll get cracking shortly.'],
      started: [chef ? `${chef} ${v.chefs.length > 1 ? 'are' : 'is'} on it` : 'We’re on it', 'Your order’s being made now.'],
      cooking: ['Sizzling away', `${v.items_done} of ${v.items_total} done.`],
      ready: delivery ? ['On its way', 'Keep an ear out for the door.'] : ['Come get some', 'It’s ready. Show this screen at the counter.'],
      collected: ['Enjoy your scran', delivery ? 'Ta for ordering.' : 'Ta for coming in.'],
    }[v.stage] || ['Your order', ''];
    const n = { scheduled: 0, placed: 0, started: 1, cooking: 2, ready: 3, collected: 4 }[v.stage] ?? 0;
    const steps = [[v.scheduled_for ? `Order in, for ${at}` : 'Order in', isoClock(v.placed_at)], ['Picked up by the kitchen', chef], ['Cooking', n === 2 ? `${v.items_done} of ${v.items_total} done` : ''],
      [delivery ? 'Out for delivery' : 'Ready to collect', v.ready_at ? isoClock(v.ready_at) : '']];
    $('#orderView').innerHTML = card(v.stage === 'ready' ? 'ready' : '', h, p)
      + `<ol class="steps">${steps.map(([t, s], i) => { const c = i < n || (i === 3 && n >= 3) ? 'done' : i === n ? 'now' : ''; return `<li class="${c}"><i>${c === 'done' ? '✓' : i + 1}</i><span><b>${esc(t)}</b>${s ? `<small>${esc(s)}</small>` : ''}</span></li>`; }).join('')}</ol>
      ${delivery ? `<section class="panel"><h2>Coming to</h2>${esc(v.delivery_address)}</section>` : `<section class="panel"><h2>Collect from</h2>89 Browning Road, Herringthorpe, S65 2NW<br><a href="https://www.google.com/maps/dir/?api=1&amp;destination=89%20Browning%20Road%2C%20Rotherham%20S65%202NW" rel="noopener" target="_blank">Get directions</a></section>`}
      ${v.earns ? `<section class="panel" style="background:var(--mustard)"><h2>${plural(v.earns, 'sausage')} earned</h2>Added to your Scran Sausages.</section>` : ''}
      ${bill}<div class="stack"><button class="link" data-menu>Order summat else</button></div>`;
    if (v.stage === 'ready') document.title = 'Ready! | Scran';
  }
  $('#orderView').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if ('menu' in b.dataset) return backToMenu();
    b.disabled = true;
    const path = `orders/${encodeURIComponent(token)}`;
    try {
      if ('pretend' in b.dataset) showOrder(await api(`${path}/pretend`, { ok: b.dataset.pretend === '1' }));
      if ('cancel' in b.dataset) {
        const v = await api(`${path}/cancel`, {});
        // It had just gone through after all: show the order instead
        if (v.stage !== 'cancelled') return showOrder(v);
        state.requestId = newId(); return backToMenu();
      }
      if ('pay' in b.dataset) {
        const { pay_url } = await api(`${path}/pay`, {});
        if (pay_url && pay_url !== 'pretend') return location.assign(pay_url);
        await follow();
      }
    } catch (err) { toast(err.message); }
    b.disabled = false;
  });

  // ---------- Start ----------
  let toastTimer;
  function toast(msg) {
    // A toast behind an open dialog can't be seen, so it moves into the one on top
    const top = $$('dialog[open]').at(-1) || document.body; const t = $('#toast');
    if (t.parentNode !== top) top.append(t);
    t.textContent = msg; t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 1200 + msg.length * 45);
  }
  $$('dialog').forEach((d) => {
    d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
    d.addEventListener('close', () => { if (d.contains($('#toast'))) document.body.append($('#toast')); });
  });
  $('#menu').addEventListener('click', (e) => { const b = e.target.closest('[data-item]'); if (b) openItem(Number(b.dataset.item)); });
  $('#how').addEventListener('click', (e) => { const b = e.target.closest('[data-type]'); if (b) setType(b.dataset.type); });
  $('#whenBtn').onclick = openWhen;
  $('#side').addEventListener('click', onBasketClick);
  $('#basketDlg').addEventListener('click', onBasketClick);
  $('#barBasket').onclick = $('#navBasket').onclick = () => {
    if (!state.menu) return;
    if (matchMedia('(min-width:1001px)').matches) return $('#side').scrollIntoView({ block: 'center' });
    $('#basketDlg').innerHTML = basketHtml(true); $('#basketDlg').showModal();
  };

  async function refresh() {
    [state.shop, state.menu] = await Promise.all([api('shop'), api('menu')]);
    state.items = new Map(state.menu.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
    if (!state.shop.delivery.enabled) state.type = 'collection';
    const before = state.basket.length; tidyBasket(); if (state.basket.length !== before) state.requestId = newId();
    store.set('basket', state.basket);
    await loadTimes();
    renderHero(); renderMenu(); renderBasket();
  }
  async function start() {
    const t = new URLSearchParams(location.search).get('o');
    if (t) openOrder(t);
    try { await refresh(); if (view) renderOrder(); } catch (err) {
      $('#openLine').textContent = err.message;
      $('#menu').innerHTML = '<p class="loading">We couldn’t load the menu.</p><button class="btn" type="button" id="again">Try again</button>';
      $('#again').onclick = () => { $('#menu').innerHTML = '<p class="loading">Getting the menu…</p>'; start(); };
    }
  }
  // Back after a while: prices, stock and waits may have moved on
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (token) follow(); else if (Date.now() - hiddenAt > 120000 && !$('dialog[open]')) refresh().catch(() => {});
  });
  // Coming back from the payment page with the browser's Back button
  window.addEventListener('pageshow', (e) => { if (e.persisted && token) follow(); });
  start();
}
