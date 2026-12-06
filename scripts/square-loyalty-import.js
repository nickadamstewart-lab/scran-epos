// Move Square Loyalty members, balances and history into the till's loyalty (sausages).
// Only reads from Square: nothing on Square is changed.
//
// 1. Dry run (changes nothing): reads Square, then writes a spreadsheet of what every member would become
//      SQUARE_LOYALTY_TOKEN=... node scripts/square-loyalty-import.js
// 2. Check the spreadsheet. 3. On switch-over evening, once Square Loyalty is turned off:
//      SQUARE_LOYALTY_TOKEN=... node scripts/square-loyalty-import.js --apply
//
// Options:
//   --apply             write into the till's database (otherwise it's a dry run)
//   --snapshot <file>   use Square data saved by an earlier run instead of reading Square again
//   --no-history        skip the points history (visit counts and last visit), which is the slowest part
//   --sandbox           use Square's sandbox instead of the live account
//   --force             import even if Square's programme isn't 1 point per £10 with a 5-point reward
// The token is a Square production access token (SQUARE_ACCESS_TOKEN is used if SQUARE_LOYALTY_TOKEN isn't set).
// The database is DB_FILE (data/scran.db by default). Files go in a square-import folder next to it: they hold
// customers' names and phone numbers, so delete them once the import is done.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.js';
import { squareClient, fetchSquareLoyalty, checkProgram, planImport, summarise, toCsv, applyImport } from '../server/square-import.js';

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const apply = flag('--apply');
const dbFile = process.env.DB_FILE || 'data/scran.db';
const outDir = join(dirname(dbFile), 'square-import');
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

let data;
const snapshot = opt('--snapshot');
if (snapshot) {
  data = JSON.parse(readFileSync(snapshot, 'utf8'));
  console.log(`Using Square data saved at ${data.fetched_at} from ${snapshot}`);
} else {
  const token = process.env.SQUARE_LOYALTY_TOKEN || process.env.SQUARE_ACCESS_TOKEN;
  if (!token) { console.error('Set SQUARE_LOYALTY_TOKEN to a Square production access token first'); process.exit(1); }
  const call = squareClient({ token, environment: flag('--sandbox') ? 'sandbox' : 'production' });
  data = await fetchSquareLoyalty(call, { history: !flag('--no-history'), log: (m) => console.log(m) });
  const file = join(outDir, `square-loyalty-${stamp}.json`);
  writeFileSync(file, JSON.stringify(data));
  console.log(`Saved what Square sent to ${file}`);
}

const warnings = checkProgram(data.program);
for (const w of warnings) console.warn(`WARNING: ${w}`);

// The till's members now, so anyone already signed up is matched by phone instead of added twice
let existing = [];
if (existsSync(dbFile)) {
  const ro = new DatabaseSync(dbFile, { readOnly: true });
  existing = ro.prepare('SELECT id, name, phone, email FROM customers').all();
  ro.close();
}
const rows = planImport(data, existing);
const csv = join(outDir, `square-loyalty-${apply ? 'import' : 'dry-run'}-${stamp}.csv`);
writeFileSync(csv, toCsv(rows));
const s = summarise(rows);
console.log(`
Square loyalty accounts:        ${s.accounts}
  new members on the till:      ${s.create}
  already on the till (merged): ${s.merge}
  can't be imported:            ${s.skip}${s.skip ? '  (see the reason column)' : ''}
Sausages carried over:          ${s.sausages}
  members with a reward ready:  ${s.reward_ready}
  unused Square rewards given back as sausages: ${s.unused_rewards_returned}
Members with no name on Square: ${s.no_name}  (named "Square member" + last 4 digits of their phone; fix them on the till)
New members who get marketing emails: ${s.marketing_ok}
Every member: ${csv}`);

if (!apply) { console.log('\nDry run: nothing was changed. Run again with --apply to import.'); process.exit(0); }
if (warnings.length && !flag('--force')) { console.error('\nNot imported because of the warnings above. Add --force to import 1 point = 1 sausage anyway.'); process.exit(1); }
const db = openDb(dbFile);
const done = applyImport(db, rows);
db.close();
console.log(`\nImported: ${done.created} new members, ${done.merged} merged, ${done.already} already imported before, ${done.skipped} skipped.`);
