/**
 * Verify one person's stored EMS credentials.
 *
 *   npm run verify -- --user alice_smith
 *
 * Runs right after someone registers. Discovering a typo'd password at 00:00
 * is worthless — this catches it while they are still sitting there.
 */
import { openBrowser } from './session.js';
import { autoLogin } from './autologin.js';
import { load, getUser, save, hasMasterKey } from './users.js';

const idx = process.argv.indexOf('--user');
const PROFILE = idx !== -1 ? process.argv[idx + 1] : null;

if (!PROFILE) {
  console.error('Usage: npm run verify -- --user <profile>');
  process.exit(1);
}
if (!hasMasterKey()) {
  console.error('ROOMBOT_MASTER_KEY is not set — cannot read stored credentials.');
  process.exit(1);
}

const store = load();
const person =
  store.users.find((u) => u.profile === PROFILE) || getUser(store, PROFILE) || null;

if (!person) {
  console.error(`No registered user matching "${PROFILE}".`);
  process.exit(1);
}

console.log(`Verifying EMS sign-in for ${person.displayName} (${person.emsUsername})...`);

const ctx = await openBrowser({ headless: true, user: person.profile });
const page = ctx.pages()[0] ?? (await ctx.newPage());

let ok = false;
let reason = '';
try {
  const r = await autoLogin(page, { username: person.emsUsername, log: (m) => console.log(`  ${m}`) });
  ok = r.ok;
  reason = r.reason || '';
} catch (e) {
  reason = e.message;
} finally {
  await ctx.close().catch(() => {});
}

// Record the outcome so the dashboard can show a green or red chip per person.
const s2 = load();
const p2 = s2.users.find((u) => u.profile === person.profile);
if (p2) {
  p2.verified = ok;
  p2.lastVerifiedAt = new Date().toISOString();
  p2.lastVerifyReason = ok ? null : reason.slice(0, 200);
  save(s2);
}

console.log(ok ? '\nCredentials work.\n' : `\nSign-in FAILED: ${reason}\n`);
process.exit(ok ? 0 : 1);
