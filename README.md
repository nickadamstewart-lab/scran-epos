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
- `simulate`: fake reader for demos. `manual`: staff use the card machine themselves.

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
| GET/PATCH | `/api/settings` | `{deliveries_enabled}`; PATCH broadcasts `settings.updated` |
| POST | `/api/orders/:id/square-app` | Result from the Square app hand-off |
| GET | `/api/config` | `{card_mode: terminal\|simulate\|manual}` |
| POST | `/api/orders/:id/card` | Send the order total to the card reader |
| GET | `/api/orders/:id/card` | Poll the reader; on approval the order goes to the kitchen |
| POST | `/api/orders/:id/card/cancel` | Cancel on the reader |
| POST | `/api/orders/:id/cash` | `{cash_tendered_pence}` pay a pending order with cash instead |
| WS | `/ws` | Pushes `order.created`, `order.updated`, `menu.updated` |

The server always re-prices orders from the menu and checks option rules, so the till can't send a wrong price.

## Not yet

- Kitchen display screen (phase two, reads `/ws` and `/api/orders`)
- Staff logins, refunds, discounts, end-of-day report, receipt printer
