# Scran EPOS

Phase one of Scran's own till-to-kitchen system: a touchscreen **till** that takes orders and
publishes them on a live feed that a **kitchen display** (phase two) will subscribe to.

## Run it

Needs Node 22.13 or newer.

    npm install
    npm start            # http://localhost:3000, open on the till tablet via the machine's IP
    npm test

The first run loads `data/menu.seed.json` (a placeholder menu until Scran's real one is imported).
Reload the menu at any time with `npm run seed [file.json]` or `PUT /api/menu`.

`npm run preview` style demo: `node --no-warnings scripts/build-preview.js` writes `dist/preview.html`,
a single file that runs the till in a browser with a fake in-memory backend.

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

Order status flow: `new → preparing → ready → collected` (or `cancelled`).

### API

| Method | Path | |
|---|---|---|
| GET | `/api/menu` | Full menu with options |
| PUT | `/api/menu` | Replace the menu (seed JSON shape) |
| GET | `/api/orders?status=new,preparing&day=YYYY-MM-DD\|all` | Orders, today by default |
| POST | `/api/orders` | `{order_type, payment_method, customer_name?, cash_tendered_pence?, lines:[{item_id, quantity, modifier_ids, notes}]}` |
| PATCH | `/api/orders/:id` | `{status}` |
| WS | `/ws` | Pushes `order.created`, `order.updated`, `menu.updated` |

The server always re-prices orders from the menu and checks option rules, so the till can't send a wrong price.

## Not yet

- Real Scran menu (waiting on the ordering-site link)
- Kitchen display screen (phase two, reads `/ws` and `/api/orders`)
- Staff logins, refunds, discounts, end-of-day report, receipt printer, card-reader integration
