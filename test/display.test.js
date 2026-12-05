import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';

test('customer display: the till sets what each display shows, and it is pushed live', async () => {
  const events = [];
  const server = createServer(createApp(openDb(':memory:'), (type, data) => events.push({ type, data })));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await call('GET', '/api/display')).body.view, 'idle');
  const sent = await call('POST', '/api/display', { till: 'main', view: 'basket', total_pence: 450,
    lines: [{ name: 'Coke', qty: 3, total_pence: 450, mods: ['Ice'], notes: '<b>no straw</b>', price_hack: 1 }] });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body.lines, [{ name: 'Coke', qty: 3, total_pence: 450, mods: ['Ice'], notes: '<b>no straw</b>' }]);
  assert.equal(events.at(-1).type, 'display.updated');
  assert.equal((await call('GET', '/api/display?till=main')).body.total_pence, 450);
  assert.equal((await call('GET', '/api/display?till=2')).body.view, 'idle', 'each till has its own display');
  assert.equal((await call('POST', '/api/display', { view: 'nonsense' })).status, 400);
  const long = await call('POST', '/api/display', { view: 'pay', amount_pence: 450, lines: Array.from({ length: 300 }, () => ({ name: 'x'.repeat(500), qty: 1 })) });
  assert.equal(long.body.lines.length, 100); assert.equal(long.body.lines[0].name.length, 80);
  server.close();
});
