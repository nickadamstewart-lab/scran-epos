// Reload the menu from data/menu.seed.json (or a file passed as an argument)
import { readFileSync } from 'node:fs';
import { openDb, importMenu } from './db.js';
const file = process.argv[2] || 'data/menu.seed.json';
const db = openDb(process.env.DB_FILE || 'data/scran.db');
importMenu(db, JSON.parse(readFileSync(file, 'utf8')));
console.log(`Menu loaded from ${file}`);
