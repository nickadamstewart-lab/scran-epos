// Prints the MANAGER_PASS_HASH line for the management site's .env.
// Usage: npm run manager-password -- 'the password'
import { hashPassword } from '../server/management.js';

const password = process.argv[2];
if (!password || password.length < 10) {
  console.error("Usage: npm run manager-password -- 'a password of 10 or more characters'");
  process.exit(1);
}
console.log(`MANAGER_PASS_HASH=${hashPassword(password)}`);
