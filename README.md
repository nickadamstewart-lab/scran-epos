# Scran EPOS

Phase one of Scran's own till-to-kitchen system: a touchscreen **till** that takes orders and
publishes them on a live feed that a **kitchen display** (phase two) will subscribe to.

## Run it

Needs Node 22.13 or newer.

    npm install
    npm start            # http://localhost:3000, open on the till tablet via the machine's IP
    npm test

The first run loads `data/menu.seed.json` (Scran's menu, imported from the Square ordering site on 1 Dec 2026).
Reload the menu at any time with `npm run seed [file.json]` or `PUT /api/menu`.

`npm run preview` style demo: `node --no-warnings scripts/build-preview.js` writes `dist/preview.html`,
a single file that runs the till in a browser with a fake in-memory backend.

## Card payments

Card modes (`GET /api/config` → `card_mode`):

- `square_app`: the till runs on an iPad or iPhone and hands the amount to the **Square Point of Sale app**
  on the same device (Square's Point of Sale API). Square takes the card on a Square Reader, or with
  Tap to Pay on an iPhone, then returns to `/square-callback.html`, which releases the order to the
  kitchen. Set `SQUARE_MODE=square_app` and `SQUARE_APPLICATION_ID`, and register
  `https://<till address>/square-callback.html` as the Web callback URL under Point of Sale API in the
  Square Developer dashboard. Note: Tap to Pay works on iPhone only, not iPad.
- `terminal`: Square Terminal, below.
- `sumup`: a **SumUp Solo** driven by SumUp's Cloud API (below). Takes priority when the SumUp keys are set.
- `simulate`: fake reader for demos. `manual`: staff use the card machine themselves.

### SumUp Solo

The till sends the amount to the Solo over the internet, the customer taps, inserts or swipes, and
the order only reaches the kitchen once SumUp confirms the payment (`server/sumup.js`). If the card
fails, staff can try again, take cash, or press **Use the card machine**: they key the amount into a
separate card machine and press **Paid on card machine**, and the till records it as a card payment.
Refunds of payments the Solo took go back to the card through SumUp's Refunds API; ones taken on the
separate machine are refunded on that machine.

| Variable | |
|---|---|
| `SUMUP_API_KEY` | Secret API key (`sup_sk_...`): SumUp dashboard, Developers, API keys |
| `SUMUP_MERCHANT_CODE` | Your merchant code, shown in the SumUp dashboard |
| `SUMUP_AFFILIATE_KEY` | SumUp dashboard, Developers, Affiliate keys |
| `SUMUP_APP_ID` | The app id the affiliate key was made for |
| `SUMUP_RETURN_URL` | Optional: `https://scran.cafe/till/api/sumup/webhook`, so SumUp posts results straight to the till |
| `SUMUP_READER_ID` | Optional: normally set by pairing, below |

Pair the Solo once at **scran.cafe/management → Card reader**: on a signed-out Solo choose
Connections, API, Connect, and type the code it shows. The paired reader is remembered in the database.
For testing, a SumUp test account's API key works with SumUp's **virtual Solo**, with no hardware.

SumUp gives the card's brand and last 4 digits, but not an id that is the same every visit (unless it
sends a payment account reference, which we keep only as a hash). Returning customers are recognised
through Loyalty instead: search them by name or phone on the till before taking payment.

### Square Terminal

Card payments go through a **Square Terminal** using Square's Terminal API. The till sends the
order total to the Terminal, the customer taps or inserts their card, and the order only reaches
the kitchen once Square says the payment went through. If the card fails, staff can retry, take
cash instead, or cancel the order.

Set these environment variables (see `.env.example`):

| Variable | |
|---|---|
| `SQUARE_ACCESS_TOKEN` | From the Square Developer dashboard (sandbox or production) |
| `SQUARE_ENVIRONMENT` | `sandbox` (default) or `production` |
| `SQUARE_DEVICE_ID` | From pairing, below |
| `SQUARE_MODE=simulate` | Optional: fake reader that approves after 4 seconds, for demos |

With none set, the till runs in **manual** mode: staff key the amount into the card machine
and press Confirm, as before.

Pair a Terminal once: `SQUARE_ACCESS_TOKEN=... node scripts/square-pair.js`, then on the
Terminal sign in with "device code" and type the code it prints. It prints the `SQUARE_DEVICE_ID`.

Sandbox testing: Square provides test device IDs that approve or decline without hardware
(see "Terminal API sandbox testing" in Square's docs).

## AI phone receptionist

Scran's phone is answered by OpenAI GPT-Live. The till is the source of truth: the agent takes collection and
delivery orders, books tables, answers café and Scran Slam questions, puts callers through to staff, takes
callbacks and feedback, and only ever says what the till tells it.

```
Caller → Twilio number → SIP trunk → OpenAI (sip:<project id>@sip.api.openai.com;transport=tls)
OpenAI → POST /api/phone/openai/webhook   (live.transport.incoming, signed)
till   → accepts the call with the voice, greeting, prompts and the 20 functions
till  ⇄ wss …/live/sessions/<id>/attach    (function calls in, results out)
```

- **Code**: `server/phone-bridge.js` (answers calls, runs function calls, transfers, hangs up),
  `server/phone-agent.js` (the 20 functions), `server/phone.js` (store status, wait times, delivery area),
  `server/phone-admin.js` (the till's Phone screen). The function definitions the agent uses are
  `docs/phone-agent-functions.json`, exactly as they were set up in the OpenAI playground.
- **Setup** (`.env`): `OPENAI_API_KEY`, `OPENAI_WEBHOOK_SECRET` (from the webhook you add in OpenAI's settings for
  `live.transport.incoming`, pointing at `<till address>/api/phone/openai/webhook`), `OPENAI_VOICE` (your custom voice
  id), optionally `OPENAI_LIVE_MODEL` (default `gpt-live-1`) and `OPENAI_BACKEND_MODEL` (default `gpt-6-luna`). In Twilio, point an Elastic
  SIP trunk's origination at `sip:<OpenAI project id>@sip.api.openai.com;transport=tls` and give it the number.
- **On the till**, tap **Phone**: switches for answering the phone, **test mode** (on by default: nothing real is
  ordered or booked), phone orders and deliveries; who to ring back; today's bookings; recent calls; urgent
  feedback. **Bookings** to see any day, mark arrived / no show / cancel and add one. **Settings** for what the
  line can do, the staff number, greeting, opening hours and special days, booking capacity and delivery.
  **Answers** for what it may say about the café and the Scran Slam (empty = it offers staff instead of guessing).
  **Prompts** to replace the built-in voice and backend prompts. **Delay** on the top bar adds minutes to quoted waits.
- **Orders** come in unpaid with source `ai_telephone`, notes starting "PHONE ORDER, not paid yet", and go to the
  kitchen like any order. `create_order` re-prices against the live menu, needs `customer_confirmed` and the exact
  agreed total, and one basket on one call can only ever make one order.
- **Wait** for collection = the larger of `phone_min_wait_minutes` (10) and average prep of today's last 10 orders +
  orders in the kitchen × `phone_minutes_per_queued_order` (2), plus the kitchen delay, plus a minute per item over
  four, rounded up to 5. Delivery adds `delivery_extra_minutes` (15).
- **Bookings**: `booking_seats` (20) can be booked at once; a booking holds its seats for
  `booking_duration_minutes` (90); times every `booking_slot_minutes` (30) from opening until
  `booking_last_minutes` (60) before close; parties up to `booking_max_party` (10); up to `booking_days_ahead` (60).
  Looking up, changing or cancelling needs the name plus the phone number or booking reference.
- **Order status** needs the name and the phone number (the caller id counts) to match.
- **Not built yet**, and the agent says so: orders for a later time, and card payment links by text.
- Testing without a phone: `POST /api/phone/fn/<function name>` with the arguments as JSON and
  `Authorization: Bearer <PHONE_API_KEY>` (optional `X-Call-Id`, `X-Caller-Phone`). The older single-purpose routes
  (`/api/phone/store-status`, `menu`, `calculate-order`, …) still work.

## Online ordering

Customers order for collection or delivery at **scran.cafe/order** (`public/order/`), in the website's look. The page and
the few calls it may make (`/order/api/*`, `server/online.js`) all live under `/order`, so nothing else on the till is opened up.

- **On the till**: the **Online** button on the top bar switches it on and off (off by default). Phone → Settings has the
  phone number shown on the page and whether collections may pay at the counter. Menu, sold out, stock, **Delay**,
  opening hours, special days and delivery settings are the ones the till already has. With no hours set it uses 09:00-14:00.
- **Delivery** is only offered with deliveries on **and** delivery postcodes filled in, because nobody checks the address before they pay.
- **Paying**: SumUp's hosted card page (`server/online-pay.js`), with the same `SUMUP_API_KEY` and `SUMUP_MERCHANT_CODE` as the
  Solo. With `TEST_MODE=1` and no SumUp keys the payment is pretend. An order holds its stock while they pay, and reaches the till and
  kitchen only when SumUp says it's paid; after 35 minutes unpaid it's let go. The till checks SumUp itself every 15 seconds, so it
  doesn't matter if the customer closes the payment page. Refunds work from the till like any card order.
- **After paying** the page follows the order live from the kitchen display. Orders carry source `online` and an ONLINE badge.
- **Preview**: `node --no-warnings scripts/build-online-preview.js` writes `dist/online-preview.html`, the page with a pretend café behind it.
- **Going live** needs a route in the scran-infra Caddyfile, before the till's password, sending `/order` and `/order/*` to
  `scranepos-app:3000` **without** stripping the path. Until then it's at `/till/order/`, behind the café password.

## Customer display

Open **scran.cafe/till/display.html** on any tablet facing the customer. It shows the basket live as staff
ring it up on the till, then the amount to pay, then "Thank you" with their order number and a QR code to
follow the order on their phone. It stays up after **Next order** until the next order is rung up (or a minute
passes), then goes back to a welcome screen. It works with any card reader, needs no app, and keeps the
tablet's screen on. With two tills, open one till as `/till/?till=2` (it is remembered on that device) and its
display as `display.html?till=2`. The till sends what to show with `POST /api/display`; displays get it as
`display.updated` on the live feed.

## Follow your order (phone, cafe board, texts)

- **QR code**: after payment the customer display shows a QR code for `track.html?o=<token>`. The token is the
  order id plus a signature made with a secret kept in the database, so nobody can guess other orders' links.
  The QR uses the display's own address; set `PUBLIC_URL` (e.g. `https://scran.cafe/till/`) if phones reach the
  till at a different one.
- **Phone**: first offers to join Scran Sausages (name, mobile, optional email and marketing tick), with
  **Not now, just show my order** underneath. Joining puts this order on the new member, so it earns its sausages.
  A number that's already a member gets the order added without showing whose number it is. Members skip
  straight to the order. Then it shows, live from the kitchen display:
  1. Order placed
  2. Being worked on by Brendan (when someone picks up the ticket on the KDS)
  3. Cooking, "2 of 3 done" (as items are ticked off)
  4. Ready to collect (or "we're bringing it over" for eat in)
  It shows the customer's first name and their own items only. It refreshes every few seconds.
- **Cafe board** (`/board.html`): first name or ticket number only, never items or surnames.
- **Chef names** are settings, under ⚙ on any KDS unit → What customers see: on customers' phones (on by default)
  and on the cafe board (off by default).
- **Order-ready texts**: with **Text loyalty members when their takeaway or collection order is ready** switched on
  (off by default), a member's order sends one text when it goes ready: "Scran: Alex, your order 42 is ready to
  collect. Enjoy!" Eat in and delivery orders aren't texted, and the customer can untick it on their phone.
  **Nothing is actually sent until an SMS provider is set up**: until then each text is only logged in the
  `sms_log` table (`GET /api/sms`). For Twilio set `SMS_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`,
  `TWILIO_AUTH_TOKEN` and `TWILIO_FROM` in `.env`. Texts cost money per message.

API: `GET /api/track/:token`, `POST /api/track/:token/join`, `PATCH /api/track/:token` `{text_when_ready}`,
`GET /api/qr.svg?text=`, `GET /api/sms`. Settings `chef_names_on_tracker`, `chef_names_on_board`, `ready_texts`
(`PATCH /api/settings`). Code in `server/tracker.js` and `server/sms.js`.

## How it fits together

- `server/db.js`: SQLite (built into Node) schema and all business rules. Prices are stored in pence.
- `server/app.js`: REST API. `server/index.js`: HTTP + WebSocket server.
- `public/`: the till UI, plain HTML/CSS/JS with no build step.

### Data model

- **categories** → **items** (price, kitchen `station` such as grill/fryer/drinks)
- **modifier_groups** (e.g. "Size", choose exactly 1; "Extras", choose 0 to 5) → **modifiers** (price add-on),
  linked to items via **item_modifier_groups**
- **orders**: daily ticket number, eat in / takeaway, customer name, status, payment method, totals
- **order_lines** / **order_line_modifiers**: a snapshot of name and price at time of sale,
  so menu changes never alter past orders
- **order_events**: status history (lets the KDS measure prep times)

Eat-in orders can have a `table_ref` picked from the floor plan (edit it on the till with "Edit layout").
Linked orders share `group_id` (the id of the group's first order); set at checkout with `link_to_order_id`.

Order types: eat in, takeaway, collection (needs a name), delivery (needs name, `customer_phone`, `delivery_address`;
refused while `deliveries_enabled` is off).

Order status flow: `pending_payment` (card reader orders only) `→ new → preparing → ready → collected` (or `cancelled`).

### API

| Method | Path | |
|---|---|---|
| GET | `/api/menu` | Full menu with options |
| PUT | `/api/menu` | Replace the menu (seed JSON shape) |
| GET | `/api/orders?status=new,preparing&day=YYYY-MM-DD\|all` | Orders, today by default |
| POST | `/api/orders` | `{order_type, payment_method, customer_name?, cash_tendered_pence?, lines:[{item_id, quantity, modifier_ids, notes}]}` |
| PATCH | `/api/orders/:id` | `{status}` |
| GET/PUT | `/api/tables` | Cafe floor plan `[{label, x, y, w, h, shape, seats}]` on a 1000x600 plan; PUT broadcasts `tables.updated` |
| POST | `/api/orders/:id/link` | `{to_order_id}` link orders; changed orders broadcast as `order.updated` |
| DELETE | `/api/orders/:id/link` | Take an order out of its group |
| (POST /api/orders) | `taken_by` | Optional staff id from `GET /api/kds/staff`; the till asks who is on the till and remembers it per device |
| GET/PATCH | `/api/settings` | `{deliveries_enabled}`; PATCH broadcasts `settings.updated` |
| POST | `/api/orders/:id/square-app` | Result from the Square app hand-off |
| GET | `/api/config` | `{card_mode: terminal\|sumup\|simulate\|manual, card_provider}` |
| POST | `/api/orders/:id/card` | Send the order total to the card reader |
| GET | `/api/orders/:id/card` | Poll the reader; on approval the order goes to the kitchen |
| POST | `/api/orders/:id/card/cancel` | Cancel on the reader |
| POST | `/api/sumup/webhook` | SumUp posts payment results here; checked with SumUp before anything is marked paid |
| POST | `/api/orders/:id/cash` | `{cash_tendered_pence}` pay a pending order with cash instead |
| WS | `/ws` | Pushes `order.created`, `order.updated`, `menu.updated` |

The server always re-prices orders from the menu and checks option rules, so the till can't send a wrong price.

### Database migrations

The schema version is kept in SQLite's `PRAGMA user_version`. `MIGRATIONS` in `server/db.js` is a numbered list:
on start-up the app runs any the database hasn't had yet, each in its own transaction, then checks foreign keys.
To change the schema, add a new migration to the end of the list. Never edit or reorder one that has shipped.
A database from newer code than the running app is refused rather than guessed at.

## VAT

Menu prices include VAT. Every item has two rates, in `data/menu.seed.json` as `vat` (eating in) and `takeaway_vat`
(takeaway, collection and delivery), on the category or the item (the item wins). Rates are 20, 5 or 0.
In UK catering everything eaten in is 20%. To take away, hot food, hot drinks, soft drinks, juice and water are 20%,
and cold food (sandwiches, cakes, cookies) and milk drinks are usually 0%. **Check the rates with the accountant.**

- Each order line keeps the rate it was sold at (`order_lines.vat_rate_bp`, 2000 = 20%), like its price.
- A discount or loyalty reward is shared across the rates in proportion before the VAT is worked out.
- A refund is shared across the order's rates in the same proportion as it was paid.
- Orders return `vat` (`rates: [{rate_bp, gross_pence, vat_pence, net_pence}]`, `vat_pence`, `net_pence`).
- End of day and the management site show VAT on sales by rate, VAT on refunds, and VAT due. The management CSV has VAT per order.
- Custom items are 20% unless the till sends `custom_vat_rate_bp: 0`.
- **Receipt**: the Receipt button (after payment, and on every order in Orders) opens a printable receipt,
  `GET /api/orders/:id/receipt`. It becomes a VAT receipt, with the VAT number, once settings have `vat_number`.
  Set the details with `PATCH /api/settings` `{ "vat_number": "GB...", "business_address": "...", "business_name": "Scran" }`.
- In code: `orderVat(lines, reduction)` for one order, `vatByOrder(db, ids)` for many, `vatSummary(db, orders, refunds)` for a report.

## Bills: discounts, comps, split, void, end of day

- **Discount**: the Discount button on the basket takes 10/20/50%, £1/£2 off, or any % or £ amount. A reason is required. The server works out the discount again and stores it with the order (`discount_kind`, `discount_value`, `discount_pence`, `discount_reason`).
- **Comp**: pay method "Comp" makes the bill free and needs a reason. An unpaid bill can also be comped from Today's orders.
- **Split bill**: the order is saved as `pending_payment` and paid in parts (equally 2 to 6 ways, by item, or any amount), each part by cash or card. Payments are kept in `order_payments`. The order shows `paid_pence` and `remaining_pence`, and goes to the kitchen once it is fully paid. Close the split screen and it stays on Today's orders under "Take payment".
- **Void**: the Void button on Today's orders cancels an order and records the reason and who did it. If money was taken, it shows how much to refund and how. Card refunds are done on the card machine or in Square for now.
- **Customer name**: every order needs one. It is the last thing asked on the payment screen, after how they pay.
- **Custom item**: the "+ Custom item" tile adds anything at any price (up to £500).
- **End of day**: the button on Today's orders shows net sales, cash and card taken, discounts, comps, voids and a breakdown by order type (`GET /api/reports/day?day=YYYY-MM-DD`).

## Loyalty (sausages)

- Customers earn **1 sausage for every full £10 in a single order**: £10 earns 1, £25 earns 2 and £30 earns 3. Nothing carries over between orders, so £9 one day and £9 the next earns nothing. It's based on what they actually paid, after any discount or reward.
- **Sausages expire 3 months after they were earned.** For example, one earned on 1 Dec lasts until 1 Mar. The £5 reward always uses up the oldest sausages first. The till shows how many expire next and when, for example "2 expire 1 Mar".
- **5 sausages = £5 off** an order. When a member has 5, the till ticks "Use 5 sausages: £5 off" for you. Untick it if they want to save it for another time.
- Members are found with **Loyalty search** next to the customer name, by phone number, name or email. New members need a name and a UK phone number. Email is optional, and there's a separate tick box for whether they agree to marketing emails.
- The customer name stays free text. Picking a member fills it in, and you can still change it.
- Balances are worked out from orders, so they never drift: voided orders take back their sausages, and voiding or comping an order that used the reward gives the 5 sausages back. Unpaid, pay-later and split bills still being paid don't earn sausages yet.
- API: `GET /api/customers?q=`, `POST /api/customers`, `GET/PATCH /api/customers/:id`. Orders take `customer_id` and `use_loyalty_reward`, and return `loyalty` (balance, earned, used) and `loyalty_reward_pence`.

### Moving loyalty members over from Square

`scripts/square-loyalty-import.js` copies every Square Loyalty member onto the till. It only reads from Square.
Square's rules were the same as ours, so 1 Square point becomes 1 sausage, and a reward unlocked on Square but not
used yet gives its 5 points back. Imported sausages last a fresh 3 months from the day of the import.

- Members are matched by phone. Anyone already signed up on the till keeps their details and gets the Square sausages
  and history added. Square members with a non-UK phone can't be imported (the spreadsheet lists them).
- A Square member with no name is called "Square member" plus the last 4 digits of their phone. Fix the name on the till.
- Marketing emails are on only for people with an email who haven't unsubscribed on Square.
- Each member keeps a summary of their Square history (member since, visits, last visit, sausages earned), which the
  Welcome back card shows. Square's card fingerprints aren't carried over: a new card provider can't match them.
- Imported sausages are stored in `loyalty_adjustments` (one row per Square account, so a second run adds nothing).

On the server, with a Square **production** access token:

```sh
read -rs SQUARE_LOYALTY_TOKEN && export SQUARE_LOYALTY_TOKEN   # paste the token; it isn't shown or kept in history
# 1. Dry run: changes nothing, writes a spreadsheet of every member to /data/square-import/
docker exec -e SQUARE_LOYALTY_TOKEN scranepos-app node scripts/square-loyalty-import.js
docker cp scranepos-app:/data/square-import ./square-import   # to look at it
# 2. On switch-over evening, after turning Square Loyalty off:
docker exec -e SQUARE_LOYALTY_TOKEN scranepos-app node scripts/square-loyalty-import.js --apply
```

`--snapshot <file>` reuses Square data saved by an earlier run, `--no-history` skips the slow points history,
`--sandbox` uses Square's sandbox. The files hold customers' names and phone numbers: delete them when done.
Don't run `--apply` on a test-mode database that will be wiped before going live.

## Orders screen and refunds

The **Orders** button opens a screen with five tabs:
- **Live**: to pay, new, preparing and ready
- **Completed**
- **Voided**
- **All**
- **Transactions**: every payment and refund, with times, card, staff and reasons

It has a search box (order number, name or a card's last 4 digits) and a date picker for looking back at earlier days.

An order is what was bought. A transaction is money moving: a split bill has several payments, and a refund is its own transaction.

**Refund** works on any paid order, from today or an earlier day:
- Refund everything, chosen items, or any amount.
- Pick which payment it comes from, or let the till take it from the most recent payment first.
- A reason is always needed.
- **Card** money goes straight back to the card through Square's Refunds API (`POST /v2/refunds`) when the till took the payment (terminal mode, or square_app mode with `SQUARE_ACCESS_TOKEN`). Otherwise the till records it and tells staff to do it on the card machine or in the Square app.
- **Cash** is recorded and the till tells staff how much to give back.
- Voiding a paid order goes straight to the refund screen.

Refunds take back loyalty sausages earned on the refunded money, and show on the end-of-day report.

API:
- `POST /api/orders/:id/refunds` `{ amount_pence?, payment_id?, reason, by?, line_ids? }`
- `GET /api/transactions?day=&q=`
- `GET /api/orders?day=`

## Amending an order

Front of house can change an order that's still in the kitchen (in kitchen or ready). In **Orders**, tap **Amend** on the order. Its items load into the basket, where you can remove items, change quantities, modifiers or notes, and add new items. Then press **Save changes**.

- The kitchen display updates straight away and shows what changed on the ticket (`POST /api/orders/:id/amend`, broadcast as `order.updated` with an `amendments` list).
- If the order now costs more, the till asks you to take the difference by card or cash.
- If it costs less, the refund dialog opens with the difference filled in.
- A ready order that has had items added goes back to "in kitchen".
- An order needs at least one item. To cancel it completely, void it.

Completed orders are under **Orders → Completed**, for any day.

## Cash up (end of day)

Open **Admin → Cash up**. One screen takes you through it:

1. **Float.** Shows what last night's cash up left in the drawer. Tap **Count the float** to check it coin by coin in the morning (optional).
2. **Paid in and out.** Cash taken out for things like milk, or change put in. You can also do this any time from **Admin → Paid in / out** in the top bar. Each entry records the amount, reason, who and when.
3. **Expected in the drawer** = float + cash sales − cash refunds + paid in − paid out. The day runs from the last cash up, so nothing is missed or counted twice.
4. **Count the drawer** by note and coin. It shows counted, expected and over/short.
5. **Cards**: card sales and refunds, and an optional box for the card machine's own total to check against.
6. **Leave in the drawer for tomorrow**, coin by coin (the usual float is £100: 2 × £10, 4 × £5, 10 × £2, 20 × £1, 20 × 50p, …). Change any count, and tap **Save as the usual float** to make it the default. The total is tomorrow's opening float; the rest is what to take out to bank, also listed coin by coin.

Closing shows a numbered **Z report** with the day's sales and VAT, which can be printed. Past cash ups are under **Past cash ups**.

API: `GET /api/cash`, `POST /api/cash/open`, `POST /api/cash/movements`, `DELETE /api/cash/movements/:id`, `POST /api/cash/close`, `PUT /api/cash/float-makeup`, `GET /api/cashups`, `GET /api/cashups/:id`. Tables `cash_sessions` and `cash_movements` (migration 5).

## Who's this customer? (after payment)

When an order is paid, the done screen shows a customer card. It says **First visit** or **Welcome back**, then the visit number, their last visit, visits in the last 30 days, their usual order and their total spend.

- **Card payments** are recognised by Square's **card fingerprint**. This is an id Square gives a card that stays the same every time that card is used. It's how Square recognises returning customers too. We never see or store the card number, only the fingerprint, brand and last 4 digits, and the fingerprint never leaves the server.
  - Terminal mode reads it from `GET /v2/payments/{id}`.
  - Square app mode reads it from `GET /v2/orders/{transaction_id}`, and only if `SQUARE_ACCESS_TOKEN` is also set.
  - Simulate mode picks one of three pretend cards.
- **Loyalty members** are recognised by their membership, whatever way they pay.
- If a card has been used before on a loyalty member's order, a later payment with that card is put on their loyalty automatically, so they earn sausages without staff searching.
- Cash with no loyalty member can't be recognised, and the card says so.
- API: `GET /api/orders/:id/customer`.

## Custom items

**+ Custom item** (at the end of each category) adds something that isn't on the menu. By default it's also saved to the menu in that category (or another one picked in the pop-up), using the category's usual kitchen station and VAT rates, so next time it's a normal button on every till (`POST /api/items`). Untick "Save to the menu" for a one-off.

## Editing the menu on the till

Hold an item tile for half a second to get its menu: edit name, price or category; edit choices; mark sold out; add a new item to that category; delete it. Everything except sold out asks for the manager passcode once, then stays unlocked until the till is reloaded.

Edit choices (also the pencil on the choices sheet) lets you add, rename or remove questions and options, set prices and defaults, and add a ready-made Yes/No question such as "Chocolate powder?". A question shared by several items changes on all of them. Removed options and deleted items stay on old orders and reports.

The passcode is stored only as a scrypt hash in `server/menu-edit.js`, because this repo is public. Set `MENU_PASSCODE` on the server to use a different one. Five wrong guesses in a minute lock it for a minute.

## Stock

Hold an item → **Stock**: In stock, Out of stock, or how many are left (e.g. 9 cheesecakes). A count shows on the tile ("9 left"), goes down as orders are taken, comes back if an order is voided or amended down, and the item is sold out at 0. The till won't let you add more than are left. Sold out mode still works and clears any count.

## Subcategories

A category can have subcategories, e.g. Cold Drinks → Fizzy drinks, Juices, Energy & sports. Items without one show first; then each subcategory is a title header with its items underneath. Headers start closed: tap one to open it and tap again to close. To put an item in one (or make a new one), hold it → Edit → Subcategory; leave it blank to take it out. A new item added from inside a subcategory goes in it. Hold and drag an item onto a heading (or among the items under it) to move it into that subcategory; drag it onto a loose item to take it back out.

## Reordering items

Hold an item tile and drag it to a new spot, the same way as the categories. Let go without moving and you get the item menu (edit, choices, sold out, add, delete). The order is saved for every till. Popular and Search keep their own order.

## Types and flavours (variants)

When adding a new item from the hold menu, list its types one per line (e.g. Monster: Original, Ultra White, Mango Loco +0.20). Staff then have to pick one, like Fruit Shoot's flavour, and it shows on the order as "Monster · Mango Loco". For an item that already exists, use Edit choices → "+ Types / flavours".

## Reordering categories

Press and hold a category on the left for a moment, then drag it up or down and let go. The new order is saved on the server (`PUT /api/categories/order` with `{ ids }`) and every till updates straight away. Search and Popular always stay at the top, and a quick swipe still just scrolls the list.

## Search

The **🔍 Search** button at the top of the categories finds any item by typing part of its name or category ("bac sand" finds Bacon Sandwich). Enter adds the top result. With nothing typed, it shows the last 12 items picked from a search on this till, newest first, with a Clear link. Recent searches are kept on the till itself (browser storage), not on the server.

## Popular tab

The first tab on the till, "★ Popular", lists the most ordered items from the last 4 weeks, highest first, counted by quantity (`GET /api/popular`). Voided and unpaid orders and custom items don't count. It updates by itself after each order, and the till opens on it once at least 4 items have history.

## Test mode demo orders

With `TEST_MODE=1` the server makes up a realistic order every 15 seconds (random customer name, items with
their required options, sometimes a note, eat in at a real table, takeaway, collection or delivery, taken by a
random team member), just like the preview, so the till, kitchen display and customer board can be tried out
for real. It pauses while 15 demo orders are waiting, and ready demo orders clear themselves after 5 minutes.
`DEMO_ORDERS_EVERY=30` changes the gap (seconds, `0` starts it switched off). Switch it on or off from ⚙ on
the kitchen display, or `PUT /api/demo {enabled, every_seconds}`. It never runs outside test mode.

## Full screen

The till, kitchen display and customer board each have a full screen button (⛶) in the header (the board goes
full screen when you tap its start screen). It hides the browser's bars in Chrome, Edge, Android and iPad Safari 16.4+.
For an iPad that always opens with no browser bars: in Safari tap Share → **Add to Home Screen**, then open Scran
from the new icon. Each page has its own web app manifest (`till.webmanifest`, `kds.webmanifest`,
`board.webmanifest`), so the till, kitchen and board can each be added as their own app.

## Kitchen display (KDS)

Open `http://<till-machine-ip>:3000/kds.html` on any tablet or TV in the kitchen. It runs off the same
server and live feed as the till, so orders appear the moment they're paid (card orders waiting on
payment never show).

- **Screens**: each KDS unit shows one screen. Out of the box, **Front of house** shows Hot Drinks, Cold Drinks,
  Milkshakes, Desserts and Cookies, and **Kitchen** shows everything else (including any new category).
  Change which categories go where under ⚙; that list is saved on the server and shared by every unit.
  Set a unit's screen with the tabs, or open `/kds.html?screen=kitchen` or `/kds.html?screen=foh`.
  A screen shows only its own items, with a note of how many items on the order are for the other screen.
- **Team and morning start**: add your team under ⚙ (name and colour, shared by every unit). When a unit is
  started each day it asks which screen it is and who's working on it today. Change it later with the team button
  in the header.
- **Who's working a ticket**: each ticket goes Not started → Being worked on by (name) → Ready. Tap "Not started"
  and pick yourself, and the ticket turns your colour. If only one person is in on that screen, tickets are theirs
  (and their colour) by default. The All screen shows who has each part of the order.
- **Linked orders**: separate orders for the same table (same `table_ref`, or linked by the till with `group_id`)
  sit side by side with a "Same table as …" tag, so they can be cooked and served together.
- **Kitchen → front of house notifications**: when the kitchen starts an order, front of house gets a pop-up
  ("Brendan has started Alex's kitchen items · Table 4") and a soft tone. When the kitchen finishes its part, front of
  house gets a green "Scran's ready!" pop-up, a rising chime and the spoken "Scran's ready! Alex's kitchen items"
  (this one plays even with read-aloud off, unless the chime is off too). Ready pop-ups stay until tapped. Front of house tickets also show how the kitchen is getting on. On by default for
  every screen except Kitchen; change it per unit under ⚙.
- **Customer order board**: open `/board.html` on a TV customers can see. Two columns, Being prepared and Ready to
  collect, with ticket number and first name only (from `/api/board`, which leaves out addresses, phones and delivery
  orders). A chime plays when an order becomes ready; it leaves the board once marked collected.
- **Who took the order**: tickets show "Taken by Casey" in her colour when the till sends `taken_by` (a staff id).
- **Just Eat orders** (`source: 'just_eat'`, keyed in on the till) carry an orange JUST EAT badge with the Just Eat
  order number, and are read aloud as "New Just Eat delivery order for …".
- **Amended orders**: when front of house amends an order, each screen with affected items gets a red
  "Order changed" box on the ticket (e.g. "Large Breakfast: now 2, now "No beans" · − 2 Hash Brown · + 1 Fried Egg"),
  a pop-up, a warning tone and (voice on) "Sam's order has changed…". Added and changed items are highlighted green,
  removed ones are struck through. A changed item loses its tick so it gets made again. Tap **Got it** to clear the box.
- **Finished today** (✓ in the header): today's ready, collected and cancelled orders for this screen, newest first,
  with **Bring back** for one that's still at the pass and was marked ready by mistake.
- **Voids**: when the till voids an open order, its ticket goes and every screen that had items on it shows a red
  "STOP" pop-up with the reason, a warning tone and (voice on) "Stop. Alex's order has been cancelled".
- **Custom items** typed in at the till go to the screen that handles most of that station's menu items.
- **Tickets** run oldest first with a live timer that turns amber, then flashes red (6 and 12 minutes by default,
  change them under ⚙). Order type badges for eat in, takeaway, collection and delivery; delivery tickets
  show the address and phone number. Item notes and order notes are highlighted. Unpaid orders say NOT PAID.
- **Tap an item** to tick it off. The first tick moves the order to Preparing; the last moves it to Ready,
  which the till sees straight away. There's no separate Ready button: ticking an order's last item shows
  "✓ Ready" with a 4-second countdown and **Undo** (or tap the item again), then marks it ready, which tells
  front of house, the customer board and any order-ready text. **Recall** brings back the last finished order.
- **Ready rail** along the bottom for the pass: tap an order twice once it has gone out to mark it collected.
- **Back to the till**: the ‹ Till button top left goes back to the till on the same iPad; the till's Kitchen button now opens the KDS in the same window instead of a new tab, so it works as a home-screen app too.
- **Deliveries on/off** pill in the header, shared with the till's switch (tap twice to change).
- **Read aloud**: each new order is announced after the chime, e.g. "New eat in order for Alex. 1 Bacon and
  Sausage Sandwich, White, Butter. 1 Chips, Small." (the name on the order, never the number). Options and item notes are read too. Each screen only reads out its own items. Uses the device's built-in voice; the 🔊 button in the header turns it on or off for that unit.
- Chime on new orders and the screen stays awake (tap the start screen once after loading). On an iPad,
  also set Auto-Lock to Never.

KDS API (server/kds.js):

| Method | Path | |
|---|---|---|
| GET | `/api/kds/orders` | Open kitchen orders (new, preparing, ready), oldest first, each line with `done` and its menu `category` |
| POST | `/api/kds/orders/:id/lines` | `{line_ids?, done}` tick or untick items (all items if `line_ids` is left out). Broadcasts `kds.lines`, plus `order.updated` when the status changes |
| GET / PUT | `/api/kds/screens` | `{screens:[{id,name}], default, assign:{'Category name': screen id}}`. PUT broadcasts `kds.screens` |
| GET / PUT | `/api/kds/staff` | `[{id, name, colour}]` the team. PUT replaces it and broadcasts `kds.staff` |
| GET / PUT | `/api/kds/shift` | Today's `{screenId: [staffId]}`. PUT `{screen, staff_ids}` broadcasts `kds.shift` |
| POST | `/api/kds/orders/:id/claim` | `{screen, staff_id}` (null to unassign). Orders carry `claims: {screenId: staffId}` |
| GET | `/api/board` | Customer board: `[{id, number, name (first name), order_type, state: received\|preparing\|ready, since}]` |
| GET | `/api/kds/done` | Today's ready, collected and cancelled orders with `finished_at`, newest first |
| GET | `/api/kds/stats` | Today's `{completed, avg_minutes, max_minutes}` from order to ready |

Demo without a server: `node --no-warnings scripts/build-kds-preview.js` writes `dist/kds-preview.html`.

## Management site (scran.cafe/management)

Sales reports for managers, built for a phone: takings by hour, day or week with a
comparison (a day against the same day last week, a week against the week before),
how customers paid, eat in or take away, busiest days, top items and categories,
staff (orders taken, refunds given, bills voided), every order with its lines and
payments, refunds and voided bills, and a CSV of the orders for a spreadsheet.
It only reads the till's data; nothing can be changed from it.

It is served by the same app at `/management/` (`public/management`,
`server/management.js`), and needs a manager sign-in. The server keeps only a
hash of the password, in `MANAGER_PASS_HASH` in `.env`:

```bash
npm run manager-password -- 'the new password'   # prints MANAGER_PASS_HASH=scrypt:...
```

Put that line in `.env` on the server and run `docker compose up -d`. Changing it
signs every phone out. Without it, nobody can sign in. A sign-in lasts 30 days;
8 wrong passwords from one address locks that address out for 15 minutes.

To try it with made-up sales: `node scripts/demo-sales.js data/demo.db`, then
`DB_FILE=data/demo.db MANAGER_PASS_HASH=... npm start` and open
http://localhost:3000/management/.

## Not yet

- Staff logins, refunds, discounts, end-of-day report, receipt printer
