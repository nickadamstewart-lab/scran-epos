// Answers Scran's phone with OpenAI GPT-Live and runs the receptionist's functions on the till.
//
//   Caller → Twilio number → SIP trunk → OpenAI (sip:<project id>@sip.api.openai.com;transport=tls)
//   OpenAI → POST /api/phone/openai/webhook (live.transport.incoming, signed with OPENAI_WEBHOOK_SECRET)
//   till → POST /v1/live/sessions/<id>/accept with the voice, prompts and the 20 functions
//   till ⇄ wss://api.openai.com/v1/live/sessions/<id>/attach: function calls arrive as response.event
//         envelopes; the till runs each one (server/phone-agent.js) and sends the output back.
//   transfer_to_staff → POST /refer to the staff number; end_call → POST /hangup after the goodbye.
//
// Needs OPENAI_API_KEY and OPENAI_WEBHOOK_SECRET. Optional: OPENAI_LIVE_MODEL (default gpt-live-1),
// OPENAI_VOICE (a built-in voice like marin, the default, or your custom voice's id), OPENAI_BACKEND_MODEL
// (the model that runs the functions; OpenAI requires one, default gpt-6-luna), OPENAI_API_BASE. Prompts and the greeting are till settings, editable on the Phone screen.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import WebSocketLib from 'ws';
import { getSettings } from './db.js';
import { runPhoneFunction, startCall, menuForPrompt } from './phone-agent.js';
import { storeStatus } from './phone.js';
import { callAllowed, callCostPence } from './phone-limits.js';

export const PHONE_FUNCTIONS = JSON.parse(readFileSync(new URL('../docs/phone-agent-functions.json', import.meta.url)));

/**
 * OpenAI's webhook signature check, done exactly as OpenAI's own SDK does it (openai/lib/webhook-signature.js):
 * HMAC-SHA256 of "<id>.<timestamp>.<body>". The key is the base64 after "whsec_" when the secret starts with that,
 * otherwise the secret's own text. Signatures are space separated, each "v1,<base64>" or bare base64.
 */
export function verifyWebhook(rawBody, headers, secret, nowSec = Math.floor(Date.now() / 1000)) {
  secret = cleanSecret(secret);
  if (!secret) return false;
  const id = headers['webhook-id']; const ts = headers['webhook-timestamp']; const sigs = headers['webhook-signature'];
  if (!id || !ts || !sigs) return false;
  const tsNum = Number.parseInt(ts, 10);
  if (Number.isNaN(tsNum) || Math.abs(nowSec - tsNum) > 300) return false; // replayed or badly delayed
  const key = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${rawBody.toString('utf8')}`).digest();
  return String(sigs).split(' ').some((part) => {
    const sig = part.startsWith('v1,') ? part.slice(3) : part;
    const got = Buffer.from(sig, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/** The secret as pasted into .env: without stray spaces or the quotes people sometimes put round it. */
export const cleanSecret = (v) => String(v ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();

/** +447700900123 from a SIP From header such as "sip:+447700900123@sip.twilio.com" or "<sip:07700...@...>" */
export function callerFrom(sipHeaders = []) {
  const from = sipHeaders.find((h) => String(h.name).toLowerCase() === 'from')?.value || '';
  const m = from.match(/sip:(\+?\d{6,15})@/);
  return m ? m[1] : null;
}

const toE164 = (n) => { const d = String(n).replace(/[^\d+]/g, ''); return d.startsWith('+') ? d : d.startsWith('0') ? `+44${d.slice(1)}` : `+${d}`; };

// {good_morning} becomes "Good morning" before noon UK time and "Good afternoon" from noon
export const DEFAULT_GREETING = '{good_morning}, Scran?';
const ukHour = (d) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', hourCycle: 'h23' }).format(d));
export const goodMorning = (d = new Date()) => (ukHour(d) < 12 ? 'Good morning' : 'Good afternoon');
/** The greeting for a call at this time. The old built-in "Hello, Scran?" counts as the built-in one, so it changes with the time of day too. */
export function greetingFor(settings, d = new Date()) {
  const g = String(settings.phone_greeting || '').trim();
  return (!g || g === 'Hello, Scran?' ? DEFAULT_GREETING : g).replaceAll('{good_morning}', goodMorning(d));
}
// Always added to both prompts, even custom ones from the Prompts tab: the line is for Scran's business only
export const STAY_ON_TOPIC = `STAY ON TOPIC
This line is only for Scran: orders, the menu, prices, opening hours, deliveries, table bookings, the Scran Slam, order status, feedback and anything else about the café.
You have no internet or web search, and you don't answer general questions: trivia, facts, maths, news, sport, weather, homework, jokes, stories, reciting things (like pi), or anything not about Scran. Don't answer even if you know it, and don't make anything up.
When a caller goes off topic, don't answer it. Politely and warmly bring them back, for example: "Sorry, I can only help with things to do with Scran. Can I get you an order in?" If they keep going, say once more that you can only help with Scran, then ask if there's anything else you can do for them, and end the call politely if not.

SWEARING AND RUDENESS
If a caller swears or is rude, don't be prim or lecture them. Answer in Scran's cheeky South Yorkshire way, for example "Na then, no need for that, chill your beans", then carry on helping. If they keep being abusive after that, say you'll have to leave it there, then end the call.`;
// The Yorkshire voice, from the Phone settings' word lists. Always added to both prompts, like STAY_ON_TOPIC.
const wordLines = (v) => String(v || '').split('\n').map((l) => l.trim().replace(/^[-•*]\s*/, '')).filter(Boolean).slice(0, 60).map((l) => `- ${l.slice(0, 200)}`);
export function dialectGuide(settings = {}) {
  const use = wordLines(settings.phone_words_use); const avoid = wordLines(settings.phone_words_avoid);
  return ['YORKSHIRE VOICE',
    'Sound like a friendly local behind the counter of a South Yorkshire café: short, warm, plain-spoken and a bit dry. Not a call centre, not over-polished, nothing American.',
    "Use the local words naturally, a touch here and there, never as a caricature, and always stay easy to understand.",
    ...(use.length ? ['Words and phrases to use:', ...use] : []),
    ...(avoid.length ? ['Never say these:', ...avoid] : []),
  ].join('\n');
}

// Silly orders, three strikes: Nick's lines, said word for word
export const SILLY_LINES = [
  'Nah then, are you taking the mick? Have you got a serious order or are you just messing with me?',
  "Look, I haven't got time to mess about. Either place a serious order or get on thee bike.",
  'Get thee sen off.',
];
export const MICK_LINE = SILLY_LINES[0];
/** Silly quantities: always added to both prompts, so the reply doesn't depend on the backend reaching calculate_order */
export function sillyOrderRule(settings = {}) {
  const max = settings.phone_max_item_quantity;
  if (!max) return '';
  return `\n\nSILLY ORDERS
A silly order is more than ${max} of any one item (like 500 breakfasts or 60,000 cappuccinos). Never add it or check it with the till. Count silly orders through the whole call and never say the same line twice:
1st silly order: say exactly "${SILLY_LINES[0]}" If they say it's serious, tell them it's a big one and offer a callback or to put them through to staff. If they were messing, carry on with a normal order.
2nd silly order: say exactly "${SILLY_LINES[1]}"
3rd silly order: say exactly "${SILLY_LINES[2]}" then end the call straight away (end_call), with no goodbye.`;
}

// Always added to the backend prompt, custom ones too: the quick way to take an item (one till call per item, not per answer)
export const ITEM_QUESTIONS = `ITEM QUESTIONS (keep the caller waiting as little as possible)
As soon as the caller names an item, call calculate_order once with it and any choices they've already said. It returns questions: every choice still to ask for that item, in the counter's order (for a bacon sandwich: "Is that on a regular or large breadcake?", then "Would you like Lurpack butter?", then the bacon, extras and sauce).
Ask them one at a time, straight from that list, skipping any the caller has already answered. Don't call the till between answers: the list has the options and their ids. Call calculate_order again only when the item's questions are all answered, the caller adds another item, or they change something.
Keep every reply to one short sentence or question.`;

// Always added to the voice prompt, custom ones too. OpenAI's advice for a voice that acknowledges but never
// delegates: tell it plainly WHEN to hand over, and leave the rest to the backend.
export const WHEN_TO_DELEGATE = `WHEN TO HAND OVER
Delegate to your backend straight away whenever the caller says anything about food or drink, an order, an answer to a question about an item (like "large" or "yes, butter"), a time, a booking, prices, opening or the café. Never answer those yourself and never just acknowledge them. If you say anything first, keep it to one or two words, then hand it over.
When you acknowledge the caller, say "OK", never "Right", and don't start every reply with the same word: often just ask the next question.
Don't repeat the caller's answers back to them ("Whole...", "No...", "Ketchup..."): go straight to the next question. Read the order back once, at the end, before placing it.`;

export const DEFAULT_VOICE_PROMPT = `You answer the phone at Scran, an independent café in Herringthorpe, Rotherham, South Yorkshire.
Speak natural British English with a warm South Yorkshire manner: short, friendly and efficient. Never use American words or filler such as "like" or "awesome".
Answer every call with exactly: "{greeting}"
Don't announce that this is an automated service. If a caller asks whether they're talking to a real person, answer honestly that you're Scran's automated phone assistant and offer to put them through to staff. Never claim to be a person.
Delegate to your backend straight away, every time the caller says anything about food or drink, an order, a choice for an item (like "large" or "yes, butter"), a time, a booking, prices or the café. Never answer those yourself, and never just acknowledge them: if you say anything first, it must be one or two words, then hand it over. Only say what the backend tells you.
When the caller names something to eat or drink, never reply "OK, got that", "no problem" or anything that sounds finished: an item isn't done until the backend says so. Say something short that keeps them with you, like "OK, a bacon sandwich...", and then ask the backend's next question, word for word, as soon as it comes (for a bacon sandwich it starts "Is that on a regular or large breadcake?").
Only talk about Scran. Never answer general-knowledge or off-topic questions yourself; politely steer back to whether they'd like to place an order.
When the caller has finished, ask your backend to end the call, then say a short goodbye. Never leave the line open after saying goodbye.`;

export const DEFAULT_BACKEND_PROMPT = `You are the backend intelligence for Scran's phone line, an independent café in Herringthorpe, Rotherham, South Yorkshire, England.
The till (EPOS) is the only source of truth. Use the functions for everything; never invent menu items, prices, availability, times, opening hours, booking slots or café information.

ORDERS
Collection orders are always available, so don't check before taking one. Only call get_store_status when the caller wants a delivery (deliveries get switched on and off) or asks whether we're open. If it says phone orders or deliveries are off, offer collection, a callback or staff.
The live menu is at the end of these instructions, so you don't need get_menu for ordering. Use its ids in calculate_order.
Take each item like a member of staff would at the counter (see ITEM QUESTIONS below). Never just say "OK, got that".
If they haven't added any extras, offer the extras from its groups once, for example "Do you want to add anything to it, like cheese or a hash brown?". Don't push if they say no. If calculate_order lists errors, deal with them one question at a time.
Read the whole order back with the total, then call create_order only after a clear yes, with customer_confirmed true and confirmed_total_pence equal to the total the customer agreed.
If create_order says price_changed, tell the customer the new total and get a fresh yes. Never say an order is placed unless create_order returns success true.
Phone orders are paid on collection, or to the driver on delivery, so never ask how they'll pay, and never take card details.
Don't tell the caller how long their order will take until create_order has placed it; then tell them, using the estimated wait it returns. If they ask before then, use get_estimated_wait_time.
If sandbox is true in a result, tell the caller it was only a test and nothing was placed or booked.

ORDERS FOR LATER
Orders are for as soon as possible unless the caller asks for a time or another day; don't ask. Collection, delivery and later days can all be booked.
When they want it for a time, call get_available_time_slots with the date and their time. Only offer times it returns; if theirs isn't free, offer the nearest ones.
Read the time back with the order, then pass the agreed slot_id to create_order as scheduled_slot_id (null for as soon as possible).
For a scheduled order, tell them it'll be ready for the time it was booked for (scheduled_for_spoken), not a wait.

BOOKINGS
Use check_table_availability, then book_table with a slot_id it returned, after reading the details back and getting a clear yes.
To look up, change or cancel a booking, call get_table_booking first and use the verification_reference it returns.
Customers don't need to book for the Scran Slam, but we get very busy, so recommend reserving a table.

EVERYTHING ELSE
Use get_cafe_information and get_scran_slam_information for questions. If they find no answer, offer staff or a callback.
Allergy questions, complaints, refunds and anything you can't handle: transfer_to_staff; if staff aren't available, request_callback.
If someone describes a serious allergic reaction happening now, tell them to call 999 immediately.
When the caller is finished, say a short goodbye and call end_call.

STYLE
Natural British English and South Yorkshire vocabulary. Breadcake, not bread roll or bun. Takeaway, not takeout. Pounds and pence.
Short replies, one question at a time, let the caller lead.`;

// OpenAI's own voices are plain names; a custom voice goes as { id }. Custom voice ids aren't plain lower-case words.
const voiceFor = (v) => (!v ? 'marin' : /^[a-z]+$/.test(v.trim()) ? v.trim() : { id: v.trim() });

// What the till says about ordering as the call connects, so a closed café is known before any order is taken
function orderingNote(st) {
  if (!st) return '';
  if (st.telephone_orders_enabled) return `\nRight now we ARE taking phone orders for collection${st.delivery_enabled ? ' and delivery' : ' (deliveries are off)'}.`;
  // Closed right now, but phone orders are on: they can still book an order for when we're open
  if (st.ordering_switched_on) return `\nRight now we're closed, so we can't take orders for as soon as possible: ${st.temporary_restrictions.join(' ')} The caller can still order for a later time when we're open (use get_available_time_slots). Tell them before taking any items.`;
  return `\nRight now we are NOT taking phone orders: ${st.temporary_restrictions.join(' ')} If the caller wants to order, tell them straight away, before taking any items, and offer anything else you can help with.`;
}

/** The session the till asks OpenAI to run for one call. */
export function sessionConfig(settings, env = process.env, status = null, at = new Date(), menu = '') {
  const greeting = greetingFor(settings, at);
  const responses = {
    instructions: `${settings.phone_backend_prompt || DEFAULT_BACKEND_PROMPT}\n\n${STAY_ON_TOPIC}\n\n${ITEM_QUESTIONS}\n\n${dialectGuide(settings)}${sillyOrderRule(settings)}${menu ? `\n\nTHE MENU, live from the till as this call started (product and modifier ids for calculate_order; choice_group_ids are in the order to ask). You don't need get_menu unless the caller asks about something that isn't here:\n${menu}` : ''}`,
    tools: PHONE_FUNCTIONS.map((f) => ({ type: 'function', name: f.name, description: f.description, parameters: f.parameters, strict: true })),
    tool_choice: 'auto',
    parallel_tool_calls: false,
  };
  // OpenAI refuses a Responses delegation without a backend model; gpt-6-luna is the one its guide starts with
  responses.model = env.OPENAI_BACKEND_MODEL || 'gpt-6-luna';
  // Speed: 'low' is the lowest effort a live delegation accepts: 'none' made every backend reply fail with
  // invalid_request_error (23 Dec 2026 test call). OPENAI_BACKEND_REASONING overrides it.
  // OPENAI_SERVICE_TIER=priority buys faster replies at a higher price, if the project has it.
  responses.reasoning = { effort: env.OPENAI_BACKEND_REASONING || 'low' };
  if (env.OPENAI_SERVICE_TIER) responses.service_tier = env.OPENAI_SERVICE_TIER;
  return {
    type: 'live',
    model: env.OPENAI_LIVE_MODEL || 'gpt-live-1',
    instructions: `${(settings.phone_voice_prompt || DEFAULT_VOICE_PROMPT).replaceAll('{greeting}', greeting)}\n\n${WHEN_TO_DELEGATE}\n\n${STAY_ON_TOPIC}\n\n${dialectGuide(settings)}${sillyOrderRule(settings)}`,
    audio: { output: { voice: voiceFor(env.OPENAI_VOICE) } },
    delegation: { type: 'responses', responses },
    // Without this the voice waits for the caller to speak first
    input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: `The call has just connected. Greet the caller now with exactly: "${greeting}"${orderingNote(status)}` }] }],
  };
}

// The caller asking for a moment: "bear with me", "hang on", "can you wait a minute", "give me a sec", "one moment"
const WAIT = /\bbear with (me|us)\b|\b(hang|hold) on\b|\bwait a (minute|min|sec|second|mo|moment|bit)\b|\bgive (me|us) a (minute|min|sec|second|mo|moment|bit)\b|\b(one|just a) (minute|min|sec|second|mo|moment)\b/i;

// The end of a goodbye in what the voice said: "bye", "goodbye", "ta-ra", "see you soon", "take care"
const GOODBYE = /\b(good)?bye( now| then| for now)?\b|\bta[- ]?ra\b|\bsee (you|ya)( soon| later| then)?\b|\btake care\b/i;

export const TRANSCRIPT_KEEP_MS = 2 * 3600000;

export function createPhoneBridge(db, {
  env = process.env, fetchImpl = globalThis.fetch, WebSocket = WebSocketLib, broadcast = () => {}, now = () => new Date(),
  hangupDelayMs = 6000, byeHangupDelayMs = 4000, argsGraceMs = 1500, transferDelayMs = 4000, watchdogMs = 20000,
  silenceMs = 30000, waitSilenceMs = 120000, silenceCheckMs = 5000, log = console,
} = {}) {
  const base = (env.OPENAI_API_BASE || 'https://api.openai.com/v1').replace(/\/$/, '');
  const auth = { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' };
  const calls = new Map(); // session id → { ws, pending }
  const answering = new Map(); // session id → caller, while OpenAI is picking up
  // What happened to each call attempt, for the till's Phone screen (no keys, no caller audio; just the step and why)
  db.exec(`CREATE TABLE IF NOT EXISTS phone_line_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, ok INTEGER NOT NULL, step TEXT NOT NULL, detail TEXT)`);
  const note = (ok, step, detail = null) => {
    try {
      db.prepare('INSERT INTO phone_line_log (at, ok, step, detail) VALUES (?, ?, ?, ?)').run(now().toISOString(), ok ? 1 : 0, step, detail ? String(detail).slice(0, 1500) : null);
      db.prepare('DELETE FROM phone_line_log WHERE id <= (SELECT MAX(id) - 100 FROM phone_line_log)').run();
      broadcast('phone.call', { line: true });
    } catch (e) { log.error('Phone line log', e.message); }
    const out = (ok ? log.log : log.error) || (() => {});
    out.call(log, `Phone line: ${step}${detail ? ` (${String(detail).slice(0, 400)})` : ''}`);
  };
  const seen = new Set(); // webhook ids already handled (OpenAI retries)
  // Transcripts are kept for 2 hours only (Nick's rule), checked every 5 minutes and whenever the Phone screen loads
  const purge = () => { try { db.prepare('DELETE FROM phone_transcript WHERE at < ?').run(new Date(now().getTime() - TRANSCRIPT_KEEP_MS).toISOString()); } catch { /* table made by initPhoneAgent */ } };
  purge();
  setInterval(purge, 5 * 60000).unref?.();

  const post = async (path, body) => {
    const res = await fetchImpl(`${base}${path}`, { method: 'POST', headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) throw new Error(`OpenAI ${path} said ${res.status}: ${await res.text().catch(() => '')}`);
  };

  function attach(sessionId, caller) {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/live/sessions/${sessionId}/attach`, { headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` } });
    const call = { caller: caller ?? null, tokens: { input: 0, cached: 0, output: 0 }, counted: new Set(), ws, pending: [], ending: false, n: 0, said: '', started: new Map(), answered: new Set() };
    calls.set(sessionId, call);
    // Longest a call may run (spending cap): hang up when it's reached
    const capMin = getSettings(db).phone_cap_call_minutes;
    if (capMin > 0) {
      call.capTimer = setTimeout(() => {
        if (call.handedOver || calls.get(sessionId) !== call) return;
        call.ending = true;
        post(`/live/sessions/${sessionId}/hangup`).then(() => note(false, `The till hung up a call that reached the ${capMin} minute limit`))
          .catch((e) => { note(false, "The till couldn't hang up a call over the time limit, so it closed the session", e.message); send({ type: 'session.close' }); });
      }, capMin * 60000);
      call.capTimer.unref?.();
    }
    // Silent line: hang up after 30 seconds with nobody speaking, or 2 minutes if the caller asked us to hang on
    call.lastHeard = now().getTime();
    if (silenceCheckMs) {
      call.silenceTimer = setInterval(() => {
        if (call.ending || call.handedOver || calls.get(sessionId) !== call) return;
        const quiet = now().getTime() - call.lastHeard;
        if (quiet >= (call.askedToWait ? waitSilenceMs : silenceMs)) {
          clearInterval(call.silenceTimer);
          call.ending = true;
          db.prepare("UPDATE phone_calls SET outcome = COALESCE(outcome, 'silent') WHERE call_id = ?").run(sessionId);
          post(`/live/sessions/${sessionId}/hangup`).then(() => note(true, `The till hung up after ${Math.round(quiet / 1000)} seconds of silence`))
            .catch((e) => { note(false, "The till couldn't hang up a silent call, so it closed the session", e.message); send({ type: 'session.close' }); });
        }
      }, silenceCheckMs);
      call.silenceTimer.unref?.();
    }
    const send = (msg) => ws.readyState === 1 && ws.send(JSON.stringify({ event_id: `till_${sessionId}_${++call.n}`, ...msg }));
    const ctx = {
      callId: sessionId, callerPhone: caller, broadcast,
      transfer: (number) => setTimeout(() => post(`/live/sessions/${sessionId}/refer`, { target_uri: `tel:${toE164(number)}` })
        .catch((e) => log.error('Phone transfer failed', e.message)), transferDelayMs),
      hangup: (why = 'after the goodbye') => {
        if (call.ending) return;
        call.ending = true;
        call.hangupTimer = setTimeout(() => post(`/live/sessions/${sessionId}/hangup`).then(() => note(true, `The till hung up ${why}`))
          .catch((e) => { note(false, "The till couldn't hang up, so it closed the session instead", e.message); send({ type: 'session.close' }); }), hangupDelayMs);
      },
    };
    // Which kinds of event OpenAI sent during the call (names only, never what was said), so a silent call shows
    // whether the caller was heard, whether the backend was asked, and whether it answered
    const seenTypes = new Map();
    // How long the caller waited each time: from their last words to the first word back, in seconds
    const waits = [];
    const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
    const waitLine = () => (waits.length ? `Waits after the caller spoke: ${waits.map(secs).join(', ')} (longest ${secs(Math.max(...waits))}, average ${secs(waits.reduce((a, b) => a + b, 0) / waits.length)}). ` : '');
    const summary = () => `${waitLine()}${trail.length ? `Backend: ${trail.join(' · ')}. ` : ''}Events: ${[...seenTypes].map(([t, n]) => (n > 1 ? `${t} ×${n}` : t)).join(', ') || 'none'}`;
    call.summarise = () => { if (!call.summarised) { call.summarised = true; note(true, `What happened during the call from ${caller || 'a withheld number'}`, summary()); } };
    // Each backend item in order, e.g. "function_call get_store_status → sent", so a stall shows exactly where it stopped
    const trail = [];
    // Each step is stamped with the seconds since the caller last spoke, so the slow link shows
    const step = (s) => { if (trail.length < 60) trail.push(call.callerAt ? `${s} +${secs(now().getTime() - call.callerAt)}` : s); };
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      const t = msg.type === 'response.event' && msg.event?.type ? `backend:${msg.event.type}` : msg.type;
      if (t && !/transcript\.delta$/.test(t)) seenTypes.set(t, (seenTypes.get(t) || 0) + 1);
      // The voice often says goodbye without asking the backend to end the call. Listen to its own transcript:
      // once it says bye, hang up a few seconds later, unless the caller starts talking again.
      if (msg.type === 'session.output_transcript.delta' && typeof msg.delta === 'string') {
        call.said = (call.said + msg.delta).slice(-200);
        if (!call.ending && !call.byeTimer && GOODBYE.test(call.said)) {
          call.byeTimer = setTimeout(() => { call.byeTimer = null; ctx.hangup('after the goodbye'); }, byeHangupDelayMs);
        }
      }
      // Anyone speaking, or the backend working on something, counts as the line not being silent
      if (/transcript\.delta$|speech_started|^response\.event$/.test(msg.type || '')) call.lastHeard = now().getTime();
      // "Bear with me" gives them 2 minutes; once they're back talking (a new turn without it), it's 30 seconds again
      if (msg.type === 'session.output_transcript.delta') {
        call.newTurn = true;
        if (call.waitingSince) { waits.push(now().getTime() - call.waitingSince); call.waitingSince = null; }
      }
      if (msg.type === 'session.input_transcript.delta') { call.callerAt = now().getTime(); call.waitingSince = call.callerAt; }
      if (msg.type === 'session.input_transcript.delta' && typeof msg.delta === 'string') {
        if (call.newTurn) { call.heard = ''; call.newTurn = false; }
        call.heard = ((call.heard || '') + msg.delta).slice(-200);
        if (WAIT.test(call.heard)) call.askedToWait = true;
        else if (call.heard.trim().split(/\s+/).length >= 3) call.askedToWait = false;
      }
      if (msg.type === 'session.input_transcript.delta' && call.byeTimer) { clearTimeout(call.byeTimer); call.byeTimer = null; call.said = ''; }
      // Keep the conversation for the till's Phone screen: one line per turn, shown live while the call is on
      if (/^session\.(input|output)_transcript\.delta$/.test(msg.type) && typeof msg.delta === 'string' && msg.delta) {
        const who = msg.type.includes('input') ? 'caller' : 'ai';
        try {
          if (call.line?.who === who) db.prepare('UPDATE phone_transcript SET text = text || ? WHERE id = ?').run(msg.delta, call.line.id);
          else call.line = { who, id: Number(db.prepare('INSERT INTO phone_transcript (call_id, who, text, at) VALUES (?, ?, ?, ?)').run(sessionId, who, msg.delta, now().toISOString()).lastInsertRowid) };
          broadcast('phone.transcript', { call_id: sessionId, line_id: call.line.id, who, delta: msg.delta });
        } catch (e) { log.error('Phone transcript', e.message); }
      }
      if (msg.type === 'error' || msg.event?.type === 'error') {
        const e = msg.error || msg.event?.error || {};
        step(`error ${[e.code || e.type, e.param, e.message && String(e.message).slice(0, 160)].filter(Boolean).join(': ')}`.trim());
      }
      if (msg.type === 'error' || /\.failed$/.test(msg.type || '') || msg.event?.type === 'error') {
        const err = msg.error || msg.event?.error || {};
        note(false, msg.type === 'transport.failed' ? 'The call dropped' : 'OpenAI reported a problem during the call', [err.code, err.message].filter(Boolean).join(': ') || JSON.stringify(msg).slice(0, 300));
      }
      if (msg.type === 'session.closed') {
        const why = msg.reason || msg.session?.status_details || msg.status_details || msg.details;
        note(true, call.ending ? 'The call ended after the goodbye' : 'The call ended', why ? (typeof why === 'string' ? why : JSON.stringify(why)) : 'OpenAI closed the session (caller hung up, or the line dropped)');
        call.summarise(); clearTimeout(call.byeTimer); clearTimeout(call.hangupTimer);
        db.prepare("UPDATE phone_calls SET ended_at = COALESCE(ended_at, ?), outcome = COALESCE(outcome, 'caller_hung_up') WHERE call_id = ?").run(now().toISOString(), sessionId);
        try {
          const row = db.prepare('SELECT started_at, ended_at FROM phone_calls WHERE call_id = ?').get(sessionId);
          const usage = msg.usage || msg.session?.usage || null;
          const cost = callCostPence({ usage, tokens: call.tokens, seconds: (new Date(row.ended_at) - new Date(row.started_at)) / 1000 });
          db.prepare('UPDATE phone_calls SET usage = ?, cost_pence = ? WHERE call_id = ?').run(JSON.stringify({ voice: usage, backend_tokens: call.tokens }).slice(0, 4000), cost, sessionId);
        } catch (e) { log.error('Phone call cost', e.message); }
        broadcast('phone.call', { ended: true, call_id: sessionId });
        ws.close(); clearTimeout(call.capTimer); clearInterval(call.silenceTimer); calls.delete(sessionId); return;
      }
      if (msg.type !== 'response.event' || !msg.event) return;
      const ev = msg.event;
      // Backend tokens for the call's cost: each response once, by its id
      if (ev.type === 'response.completed' && ev.response?.usage && !call.counted.has(ev.response.id)) {
        call.counted.add(ev.response.id);
        const u = ev.response.usage;
        call.tokens.input += u.input_tokens || 0; call.tokens.output += u.output_tokens || 0;
        call.tokens.cached += u.input_tokens_details?.cached_tokens || 0;
      }
      // The backend model failing is otherwise silent: the voice says its first line, then nothing more happens
      if (/^response\.(completed|done|incomplete|failed)$/.test(ev.type) && ev.response && ['failed', 'incomplete', 'cancelled'].includes(ev.response.status)) {
        note(false, 'The backend model could not answer', JSON.stringify(ev.response.status_details || ev.response.error || ev.response.status).slice(0, 300));
      }
      if (ev.type === 'response.output_item.done') {
        step(`${ev.item?.type || '?'}${ev.item?.name ? ` ${ev.item.name}` : ''}${ev.item?.status && ev.item.status !== 'completed' ? ` (${ev.item.status})` : ''}`);
        if (ev.item?.type === 'function_call' && !call.answered.has(ev.item.call_id)) call.pending.push(ev.item);
      }
      // Safety net: if a function call's arguments finish but its output_item.done never comes, answer it anyway
      if (ev.type === 'response.output_item.added' && ev.item?.type === 'function_call') call.started.set(ev.item.id, { ...ev.item });
      if (ev.type === 'response.function_call_arguments.done') {
        const it = call.started.get(ev.item_id);
        if (it) {
          it.arguments = ev.arguments ?? it.arguments; it.name = ev.name || it.name;
          setTimeout(() => {
            if (call.answered.has(it.call_id) || call.pending.some((p) => p.call_id === it.call_id)) return;
            step(`function_call ${it.name} (answered from its arguments)`);
            call.pending.push(it); flush();
          }, argsGraceMs);
        } else step(`arguments for an unknown call ${ev.item_id || ''}`.trim());
      }
      if (/^response\.(created|completed|done|incomplete|failed)$/.test(ev.type)) step(ev.type.replace('response.', 'reply ') + (ev.response?.status && ev.type !== 'response.created' ? ` ${ev.response.status}` : ''));
      // OpenAI forwards the backend's lifecycle as response.completed (not response.done). Only one function call
      // comes per backend reply (parallel_tool_calls is off), so answer it straight away rather than waiting.
      if (call.pending.length && (ev.type === 'response.output_item.done' || /^response\.(completed|done|incomplete|failed)$/.test(ev.type))) flush();
    });
    function flush() {
      {
        const items = call.pending.splice(0).filter((it) => !call.answered.has(it.call_id));
        if (!items.length) return;
        for (const item of items) {
          call.answered.add(item.call_id);
          seenTypes.set(`fn:${item.name}`, (seenTypes.get(`fn:${item.name}`) || 0) + 1);
          let args = {}; try { args = JSON.parse(item.arguments || '{}'); } catch { /* bad JSON: the function says what's missing */ }
          const result = runPhoneFunction(db, item.name, args, { ...ctx, now: now() });
          send({ type: 'response.item.create', item: { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(result) } });
          step(`→ till answered ${item.name}${result?.success === false ? ` (${result.error})` : ''}`);
        }
        send({ type: 'response.create' });
      }
    }
    ws.on('open', () => note(true, 'Connected to the call; the till is answering its questions'));
    ws.on('close', (code, reason) => {
      if (calls.get(sessionId) !== call) return; // closed normally after session.closed
      clearTimeout(call.capTimer); clearInterval(call.silenceTimer); calls.delete(sessionId);
      call.summarise();
      note(false, 'The till lost its connection to the call', `code ${code}${reason?.length ? `: ${reason.toString().slice(0, 200)}` : ''}`);
    });
    ws.on('error', (e) => note(false, "Couldn't connect to the call to answer its questions", e.message));
    return call;
  }

  /** Handle one webhook delivery. Returns the HTTP status to answer with. */
  async function handleWebhook(rawBody, headers) {
    if (!env.OPENAI_WEBHOOK_SECRET) { note(false, 'A call came in but OPENAI_WEBHOOK_SECRET is not set on the server'); return 401; }
    if (!verifyWebhook(rawBody, headers, env.OPENAI_WEBHOOK_SECRET)) {
      const ts = Number(headers['webhook-timestamp']);
      note(false, 'A call came in but its signature did not match',
        !headers['webhook-signature'] ? 'no signature on the request' : Math.abs(Date.now() / 1000 - ts) > 300 ? "the request's clock is more than 5 minutes out"
          : `check OPENAI_WEBHOOK_SECRET is the signing secret of this exact webhook in OpenAI (the one on the server ${cleanSecret(env.OPENAI_WEBHOOK_SECRET).startsWith('whsec_') ? 'starts with whsec_' : "doesn't start with whsec_"}, ${cleanSecret(env.OPENAI_WEBHOOK_SECRET).length} characters)`);
      return 401;
    }
    if (seen.has(headers['webhook-id'])) return 200;
    seen.add(headers['webhook-id']); if (seen.size > 1000) seen.delete(seen.values().next().value);
    let event; try { event = JSON.parse(rawBody.toString('utf8')); } catch { return 400; }
    if (event.type !== 'live.transport.incoming' || !event.data?.session_id) return 200;
    const sessionId = event.data.session_id;
    const s = getSettings(db);
    if (!s.phone_agent_enabled || !env.OPENAI_API_KEY) {
      note(false, 'A call came in and was turned away', !s.phone_agent_enabled ? '"Answer the phone" is off on the till' : 'OPENAI_API_KEY is not set on the server');
      // Busy tone: the phone provider can fail over to the cafe's own phone
      await post(`/live/sessions/${sessionId}/reject`, { status_code: 486 }).catch((e) => log.error('Phone reject failed', e.message));
      return 200;
    }
    const caller = callerFrom(event.data.sip_headers);
    const busy = async (step, why) => {
      note(false, step, why);
      await post(`/live/sessions/${sessionId}/reject`, { status_code: 486 }).catch((e) => log.error('Phone reject failed', e.message));
      return 200;
    };
    if (caller && db.prepare('SELECT 1 FROM phone_blocked WHERE number = ?').get(caller)) return busy(`A call from ${caller} was turned away: the number is blocked`);
    // Withheld numbers go straight to a person: answer, say we're putting them through, and transfer
    if (!caller && s.phone_withheld_to_staff) {
      if (!s.staff_phone_number) return busy('A call from a withheld number was turned away', 'No Scran phone number is set to put it through to');
      startCall(db, sessionId, null, now());
      db.prepare("UPDATE phone_calls SET outcome = 'withheld_to_staff' WHERE call_id = ?").run(sessionId);
      db.prepare("INSERT INTO phone_transfers (call_id, reason, summary, status, at) VALUES (?, 'staff_takeover', 'Withheld number, sent straight to the Scran phone', 'initiated', ?)").run(sessionId, now().toISOString());
      try {
        const cfg = sessionConfig(s, env, null, now());
        cfg.input = [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: `Say exactly: "${goodMorning(now())}, Scran. I'll just put you through." Then say nothing else.` }] }];
        await post(`/live/sessions/${sessionId}/accept`, { session: cfg });
        // Transfer once the short line has been said (in the background, so OpenAI's webhook isn't kept waiting)
        setTimeout(() => post(`/live/sessions/${sessionId}/refer`, { target_uri: `tel:${toE164(s.staff_phone_number)}` })
          .then(() => note(true, 'A call from a withheld number was put straight through to the Scran phone'))
          .catch((e) => { note(false, "A withheld call couldn't be put through to the Scran phone", e.message); post(`/live/sessions/${sessionId}/hangup`).catch(() => {}); }),
        transferDelayMs);
      } catch (e) {
        note(false, "A withheld call couldn't be answered", e.message);
      }
      db.prepare('UPDATE phone_calls SET ended_at = COALESCE(ended_at, ?) WHERE call_id = ?').run(now().toISOString(), sessionId);
      broadcast('phone.call', { transferred: true });
      return 200;
    }
    const allowed = callAllowed(db, caller, [...calls.values()].map((c) => c.caller ?? null).concat([...answering.values()]), now());
    if (!allowed.ok) {
      note(false, `A call from ${caller || 'a withheld number'} was turned away by a spending cap`, allowed.reason);
      await post(`/live/sessions/${sessionId}/reject`, { status_code: 486 }).catch((e) => log.error('Phone reject failed', e.message));
      return 200;
    }
    startCall(db, sessionId, caller, now());
    note(true, `Call from ${caller || 'a withheld number'} reached the till`);
    answering.set(sessionId, caller ?? null); // counts as on the line while OpenAI picks up
    try {
      await post(`/live/sessions/${sessionId}/accept`, { session: sessionConfig(s, env, storeStatus(db, now()), now(), menuForPrompt(db)) });
      note(true, 'OpenAI answered the call');
      attach(sessionId, caller);
      broadcast('phone.call', { started: true });
    } catch (e) {
      note(false, 'OpenAI would not answer the call', e.message);
      db.prepare("UPDATE phone_calls SET ended_at = ?, outcome = 'not_answered' WHERE call_id = ?").run(now().toISOString(), sessionId);
    } finally { answering.delete(sessionId); }
    return 200;
  }

  /**
   * Staff watching a live transcript take the call: the line is put straight through to the Scran phone.
   * The AI stops: no goodbye hang-up, and the transfer is logged like any other.
   */
  async function sendToStaff(sessionId) {
    // A call the till lost track of (restart mid-call) can still be put through by OpenAI
    const call = calls.get(sessionId) || (db.prepare('SELECT ended_at FROM phone_calls WHERE call_id = ?').get(sessionId)?.ended_at === null ? {} : null);
    if (!call) throw Object.assign(new Error('That call has already ended.'), { status: 404 });
    const s = getSettings(db);
    if (!s.staff_phone_number) throw Object.assign(new Error('Set the Scran phone number in Phone settings first.'), { status: 400 });
    if (call.handedOver) return { ok: true, already: true };
    call.handedOver = true; call.ending = true;
    clearTimeout(call.byeTimer); clearTimeout(call.hangupTimer);
    db.prepare('INSERT INTO phone_transfers (call_id, reason, summary, status, at) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, 'staff_takeover', 'Sent to the Scran phone from the till', 'initiated', now().toISOString());
    try {
      await post(`/live/sessions/${sessionId}/refer`, { target_uri: `tel:${toE164(s.staff_phone_number)}` });
      note(true, `Staff sent the call to the Scran phone (${s.staff_phone_number})`);
    } catch (e) {
      call.handedOver = false; call.ending = false;
      note(false, "The call couldn't be put through to the Scran phone", e.message);
      throw Object.assign(new Error("Couldn't put the call through. Try again, or ring the caller back."), { status: 502 });
    }
    broadcast('phone.call', { transferred: true });
    return { ok: true };
  }

  /** Staff watching a live transcript end the call from the till. */
  async function endCall(sessionId) {
    const call = calls.get(sessionId);
    // After a restart (a deploy mid-call) the till no longer holds the call's connection, but OpenAI can still hang it up
    const row = db.prepare('SELECT ended_at FROM phone_calls WHERE call_id = ?').get(sessionId);
    if (!call && (!row || row.ended_at)) throw Object.assign(new Error('That call has already ended.'), { status: 404 });
    if (call?.endedByStaff) return { ok: true, already: true };
    if (call) {
      call.endedByStaff = true; call.ending = true;
      clearTimeout(call.byeTimer); clearTimeout(call.hangupTimer); clearTimeout(call.capTimer);
    }
    db.prepare("UPDATE phone_calls SET outcome = COALESCE(outcome, 'ended_by_staff') WHERE call_id = ?").run(sessionId);
    // (hang up via OpenAI; for a call the till lost track of, a failure means it had already ended)
    try {
      await post(`/live/sessions/${sessionId}/hangup`);
      note(true, 'Staff ended the call from the till');
    } catch (e) {
      note(false, call ? "The till couldn't hang up, so it closed the session instead" : "The till couldn't hang up the call", e.message);
    }
    // Close our side of the session too, so the call can't carry on even if the hang-up was slow
    if (call?.ws?.readyState === 1) call.ws.send(JSON.stringify({ event_id: `till_${sessionId}_end`, type: 'session.close' }));
    if (!call) {
      // OpenAI wouldn't hang it up and the till has no connection to it: it has almost always already ended, so clear it
      db.prepare('UPDATE phone_calls SET ended_at = COALESCE(ended_at, ?) WHERE call_id = ?').run(now().toISOString(), sessionId);
    }
    broadcast('phone.call', { ended_by_staff: true });
    return { ok: true };
  }

  /**
   * Watchdog for the longest-call cap. It works from the database, not this process's memory, so it also ends calls
   * that were already on the line when the till restarted (a deploy mid-call), which nothing else would stop.
   */
  const failedHangups = new Set();
  async function enforceCallLimit() {
    const s = getSettings(db);
    if (!s.phone_cap_call_minutes || !env.OPENAI_API_KEY) return;
    const t = now().getTime();
    const over = db.prepare(`SELECT call_id, caller, started_at FROM phone_calls WHERE ended_at IS NULL AND started_at >= ? AND started_at < ?
      AND call_id NOT IN (SELECT call_id FROM phone_transfers WHERE reason = 'staff_takeover')`)
      .all(new Date(t - 2 * 3600000).toISOString(), new Date(t - s.phone_cap_call_minutes * 60000).toISOString());
    for (const c of over) {
      const call = calls.get(c.call_id);
      if (call?.handedOver || call?.capHangup) continue;
      if (call) { call.capHangup = true; call.ending = true; }
      try {
        await post(`/live/sessions/${c.call_id}/hangup`);
        note(false, `The till hung up a call from ${c.caller || 'a withheld number'} that went over the ${s.phone_cap_call_minutes} minute limit`);
      } catch (e) {
        if (call) call.capHangup = false;
        if (!failedHangups.has(c.call_id)) { failedHangups.add(c.call_id); note(false, `The till couldn't hang up a call over the time limit (${c.caller || 'withheld'})`, e.message); }
        if (call?.ws?.readyState === 1) { call.ws.send(JSON.stringify({ type: 'session.close' })); }
        // The till has no connection to this call (it began before a restart) and OpenAI won't hang it up, almost always
        // because it already ended. Stop showing it as live, so it doesn't keep counting against the spending cap.
        if (!call || / said 404/.test(e.message)) db.prepare("UPDATE phone_calls SET ended_at = ?, outcome = COALESCE(outcome, 'time_limit') WHERE call_id = ?").run(now().toISOString(), c.call_id);
        continue;
      }
      if (!call) db.prepare("UPDATE phone_calls SET ended_at = ?, outcome = COALESCE(outcome, 'time_limit') WHERE call_id = ?").run(now().toISOString(), c.call_id);
      else db.prepare("UPDATE phone_calls SET outcome = COALESCE(outcome, 'time_limit') WHERE call_id = ?").run(c.call_id);
      broadcast('phone.call', { ended: true, call_id: c.call_id });
    }
  }
  if (watchdogMs) { const w = setInterval(() => enforceCallLimit().catch((e) => log.error('Phone watchdog', e.message)), watchdogMs); w.unref?.(); }

  return { handleWebhook, sendToStaff, endCall, enforceCallLimit, calls, configured: !!(env.OPENAI_API_KEY && env.OPENAI_WEBHOOK_SECRET) };
}

export function mountPhoneBridge(app, db, opts = {}) {
  const bridge = createPhoneBridge(db, opts);
  // Signed by OpenAI (not the phone key); needs the raw body, which app.js keeps for this path
  app.post('/api/phone/openai/webhook', async (req, res, next) => {
    try { res.status(await bridge.handleWebhook(req.rawBody || Buffer.from(''), req.headers)).end(); } catch (e) { next(e); }
  });
  // Till Phone screen (staff side, behind the till's sign-in): end a live call
  app.post('/api/phone-admin/calls/:id/end', async (req, res) => {
    try { res.json(await bridge.endCall(req.params.id)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });
  // Till Phone screen (staff side, behind the till's sign-in): put a live call through to the Scran phone
  app.post('/api/phone-admin/calls/:id/send-to-staff', async (req, res) => {
    try { res.json(await bridge.sendToStaff(req.params.id)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });
  return bridge;
}
