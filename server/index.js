import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import { openDb, importMenu } from './db.js';
import { createApp } from './app.js';
import { createCardReader } from './square.js';

const PORT = Number(process.env.PORT || 3000);
const db = openDb(process.env.DB_FILE || 'data/scran.db');

// First run: load the starter menu
if (db.prepare('SELECT COUNT(*) AS n FROM categories').get().n === 0) {
  importMenu(db, JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url))));
  console.log('Loaded starter menu from data/menu.seed.json');
}

const server = createServer();
const wss = new WebSocketServer({ server, path: '/ws' });
const broadcast = (type, data) => {
  const msg = JSON.stringify({ type, data });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
};
const reader = createCardReader();
console.log(`Card payments: ${reader.mode}`);
server.on('request', createApp(db, broadcast, reader));
server.listen(PORT, () => console.log(`Scran EPOS running on http://localhost:${PORT}`));
