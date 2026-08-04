/**
 * Verify one person's stored EMS credentials.
 *
 *   npm run verify -- --user alice_smith
 *
 * Runs right after someone registers. Discovering a typo'd password at 00:00
 * is worthless — this catches it while they are still sitting there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { openBrowser, profileDir, PROFILES_ROOT } from './session.js';
import { autoLogin } from './autologin.js';
import { load, getUser, save, hasMasterKey } from './users.js';
import { loadConfig } from './api.js';
import { ROOM_REQUEST_URL } from './session.js';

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

/**
 * Verify in a THROWAWAY profile, never the person's real one.
 *
 * autoLogin() short-circuits on an existing session: if the cookie jar already
 * holds a live EMS session it returns ok without ever submitting the form. Run
 * against the real profile, that means any password verifies — including a
 * wrong one — for as long as the old cookie lives. Someone could type a
 * stranger's username with garbage and be handed their account, and a genuine
 * typo would sit green until the cookie expired and the booking failed at 00:00.
 *
 * An empty profile has no cookie to fall back on, so the login form actually
 * runs and the stored password is what gets tested.
 */
const scratch = path.join(PROFILES_ROOT, `.verify-${person.profile}-${process.pid}`);
fs.rmSync(scratch, { recursive: true, force: true });

const ctx = await openBrowser({ headless: true, profilePath: scratch });
const page = ctx.pages()[0] ?? (await ctx.newPage());

let ok = false;
let reason = '';
let identity = null;
try {
  const r = await autoLogin(page, { username: person.emsUsername, log: (m) => console.log(`  ${m}`) });
  ok = r.ok;
  reason = r.reason || '';

  // EMS rejects a booking with "Complete all the required fields" unless it
  // carries the requestor's group, name and email. Those are per-person, so
  // read them off the signed-in room-request page instead of hardcoding.
  if (ok) {
    const cfg = loadConfig();
    await page
      .goto(`${ROOM_REQUEST_URL}?data=${cfg.roomRequestToken}`, { waitUntil: 'domcontentloaded' })
      .catch(() => {});
    await page.waitForTimeout(2500);

    identity = await page
      .evaluate(() => {
        const html = document.documentElement.outerHTML;
        const num = (k) => {
          const m = new RegExp(k + '"?\\s*[:=]\\s*"?(\\d{3,})').exec(html);
          return m ? Number(m[1]) : null;
        };
        return {
          groupId: num('GroupId') ?? num('groupId'),
          email: (/[\w.+-]+@[\w.-]*berkeley\.edu/.exec(html) || [])[0] || null,
          name: (/"([A-Z][a-zA-Z'-]+,\s*[A-Z][a-zA-Z'-]+)"/.exec(html) || [])[1] || null,
        };
      })
      .catch(() => null);

    if (identity?.groupId) {
      console.log(`  Found EMS identity: group ${identity.groupId}, ${identity.name || '?'}`);
    } else {
      console.log('  WARNING: could not read the EMS group id — bookings may be rejected.');
    }
  }
} catch (e) {
  reason = e.message;
} finally {
  await ctx.close().catch(() => {});
}

// The scratch profile now holds a session proven to belong to this password.
// Promote it to the real profile on success so the booking run reuses it; on
// failure discard it and leave the existing profile untouched — a wrong
// password must never overwrite a working session.
if (ok) {
  const real = profileDir(person.profile);
  try {
    fs.rmSync(real, { recursive: true, force: true });
    fs.renameSync(scratch, real);
  } catch (e) {
    // Cross-device rename can fail; the profile just re-authenticates later.
    console.log(`  Could not promote the verified profile: ${e.message}`);
  }
}
fs.rmSync(scratch, { recursive: true, force: true });

// Record the outcome so the dashboard can show a green or red chip per person.
const s2 = load();
const p2 = s2.users.find((u) => u.profile === person.profile);
if (p2) {
  p2.verified = ok;
  p2.lastVerifiedAt = new Date().toISOString();
  p2.lastVerifyReason = ok ? null : reason.slice(0, 200);
  // Per-person EMS fields the booking payload requires.
  if (identity?.groupId) {
    p2.config = { ...(p2.config || {}), groupId: identity.groupId };
    if (identity.email) p2.email = identity.email;
    if (identity.name) p2.contactName = identity.name;
  }
  save(s2);
}

console.log(ok ? '\nCredentials work.\n' : `\nSign-in FAILED: ${reason}\n`);
process.exit(ok ? 0 : 1);
