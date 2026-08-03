/**
 * Print a person's access link.
 *
 *   npm run link                 # everyone
 *   npm run link -- alice_chen   # one person
 *
 * The recovery path when the organiser loses their own link, and the easiest
 * way to hand out links in bulk. Requires shell access to the server, which is
 * the point: it is not reachable over HTTP.
 */
import { load, publicView, tokenFor, hasMasterKey } from './users.js';

if (!hasMasterKey()) {
  console.error(
    '\nROOMBOT_MASTER_KEY is not set, so tokens cannot be derived.\n' +
      'Export the same key the server runs with.\n'
  );
  process.exit(1);
}

const who = process.argv[2] || null;
const base = process.env.ROOMBOT_URL || 'http://localhost:5173';
const store = load();

if (!store.users.length) {
  console.error('\nNo one is registered yet. Add the first person in the dashboard.\n');
  process.exit(1);
}

const people = publicView(store).filter((u) => !who || u.emsUsername === who);
if (!people.length) {
  console.error(`\nNo registered user "${who}".\n`);
  process.exit(1);
}

console.log(`\nAccess links (${base}):\n`);
for (const p of people) {
  const admin = store.users[0].emsUsername === p.emsUsername ? '  [organiser]' : '';
  console.log(`  ${p.displayName}${admin}`);
  console.log(`  ${base}/me?t=${tokenFor(p.emsUsername)}\n`);
}
console.log('Send each link privately — anyone holding one can book as that person.\n');
