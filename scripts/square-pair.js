// Pair a Square Terminal with this till.
//   SQUARE_ACCESS_TOKEN=... [SQUARE_ENVIRONMENT=production] node scripts/square-pair.js
// Prints a code: on the Square Terminal choose "Sign in > Use a device code" and type it in.
// When it pairs, this prints the SQUARE_DEVICE_ID to add to the till's settings.
import { randomUUID } from 'node:crypto';

const token = process.env.SQUARE_ACCESS_TOKEN;
if (!token) { console.error('Set SQUARE_ACCESS_TOKEN first'); process.exit(1); }
const base = process.env.SQUARE_ENVIRONMENT === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com';
const call = async (method, path, body) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(json.errors?.map((e) => e.detail).join('; ') || res.status);
  return json;
};

let locationId = process.env.SQUARE_LOCATION_ID;
if (!locationId) {
  const { locations = [] } = await call('GET', '/v2/locations');
  locations.forEach((l) => console.log(`Location ${l.id}  ${l.name}`));
  locationId = locations.find((l) => l.status === 'ACTIVE')?.id;
  console.log(`Using location ${locationId} (set SQUARE_LOCATION_ID to choose another)`);
}

const { device_code: dc } = await call('POST', '/v2/devices/codes', {
  idempotency_key: randomUUID(),
  device_code: { product_type: 'TERMINAL_API', location_id: locationId, name: 'Scran till' },
});
console.log(`\nEnter this code on the Square Terminal: ${dc.code}\n(expires ${dc.pair_by})\nWaiting for it to pair...`);
for (;;) {
  await new Promise((r) => setTimeout(r, 5000));
  const { device_code: d } = await call('GET', `/v2/devices/codes/${dc.id}`);
  if (d.status === 'PAIRED') { console.log(`\nPaired. Add this to the till settings:\nSQUARE_DEVICE_ID=${d.device_id}`); break; }
  if (d.status === 'EXPIRED') { console.log('Code expired, run this again.'); process.exit(1); }
}
