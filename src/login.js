/**
 * One-time interactive login. Run this yourself, awake, at a sane hour.
 *
 *   npm run login          (or the dashboard's "Log in to CalNet" button)
 *
 * Opens a real visible browser against the persistent profile. You sign in
 * through CalNet, complete 2-Step, and — this is the part that matters —
 * click "Yes, Trust Browser" so CalNet remembers this browser for 30 days.
 * Every unattended run afterward reuses the cookies this seeds.
 *
 * There is no "press Enter" step: the dashboard spawns this with stdin closed,
 * so instead it watches the page and detects sign-in on its own.
 */
import {
  openBrowser,
  ensureAuthenticated,
  emsGreeting,
  markLogin,
  profileDir,
  LOGIN_ENTRY_URL,
  DEFAULT_USER,
} from './session.js';

const userIdx = process.argv.indexOf('--user');
const USER = userIdx !== -1 ? process.argv[userIdx + 1] : DEFAULT_USER;

const WINDOW_MS = 5 * 60 * 1000; // how long you get to finish signing in
const POLL_MS = 2000;

console.log(`
┌─────────────────────────────────────────────────────────────┐
│  One-time CalNet login                                      │
├─────────────────────────────────────────────────────────────┤
│  A browser window is opening at the EMS room request page.  │
│                                                             │
│  1. Click "CalNet Login to EMS" on the page.                │
│  2. Sign in with your CalNet ID and passphrase.             │
│  3. Complete 2-Step (Duo) on your phone.                    │
│  4. IMPORTANT: check "Yes, Trust Browser" when offered.     │
│     Without it every scheduled run needs a phone tap.       │
│                                                             │
│  Nothing to press here — this detects when you are done     │
│  and closes the browser itself.                             │
└─────────────────────────────────────────────────────────────┘
`);

const ctx = await openBrowser({ headless: false, slowMo: 50, user: USER });
const page = ctx.pages()[0] ?? (await ctx.newPage());

let closedEarly = false;
ctx.on('close', () => {
  closedEarly = true;
});

// Default.aspx, not RoomRequest.aspx — the latter shows "Welcome, Guest" with
// no sign-in link at all, which is a dead end.
await page.goto(LOGIN_ENTRY_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});

// Open the EMS sign-in panel (the local username/password form). This path
// does NOT go through Duo, unlike "CalNet Login to EMS", so the session it
// creates can be refreshed unattended.
await page
  .locator('#usernameid, a:has-text("Sign In")')
  .first()
  .click({ timeout: 5000 })
  .catch(() => {});

console.log('Waiting for you to finish signing in...\n');

const deadline = Date.now() + WINDOW_MS;
let ok = false;
let lastNote = '';

while (Date.now() < deadline) {
  if (closedEarly) break;

  let url = '';
  try {
    url = page.url();
  } catch {
    break; // page/context went away
  }

  // Require positive proof of a signed-in page. A page mid-navigation has no
  // "Guest" text either, so absence of it is not success.
  const greeting = await emsGreeting(page);
  const onEms = url.includes('emscloudservice.com');

  // Duo offers a "Trust this browser" button. Clicking it is what stops the
  // push from being required on every future run, so take it automatically.
  if (!onEms) {
    for (const sel of [
      'button:has-text("Yes, trust browser")',
      'button:has-text("Trust browser")',
      '#trust-browser-button',
      'input[type="checkbox"][name*="remember" i]',
    ]) {
      const el = page.locator(sel).first();
      if (await el.count().catch(() => 0)) {
        await el.click({ timeout: 2000 }).catch(() => {});
        console.log('  → clicked Duo "trust this browser"');
        break;
      }
    }
  }

  const duo = !onEms && /Check for a Duo Push|Verify it/i.test(
    await page.evaluate(() => document.body?.innerText || '').catch(() => '')
  );

  const note = duo
    ? 'Duo push sent — approve it on your phone...'
    : !onEms
      ? 'On the CalNet / Duo sign-in pages...'
      : greeting === 'guest'
        ? 'On EMS as Guest — sign in to continue...'
        : greeting === 'user'
          ? 'Signed in to EMS.'
          : 'Loading...';
  if (note !== lastNote) {
    console.log(note);
    lastNote = note;
  }

  if (onEms && greeting === 'user' && !/Error\.aspx/i.test(url)) {
    ok = true;
    break;
  }

  await new Promise((r) => setTimeout(r, POLL_MS));
}

if (closedEarly) {
  console.log('\nBrowser was closed before sign-in completed. Nothing saved.');
  console.log('Run login again and leave the window open until it says authenticated.\n');
  process.exit(1);
}

// Final authoritative check through the same path a booking run uses.
if (ok) {
  console.log('\nSign-in detected. Verifying the session the way a booking run will...');
  const status = await ensureAuthenticated(page);
  ok = status.ok;
  if (!ok) console.log(`  ${status.reason}`);
}

if (ok) {
  markLogin(USER);
  console.log('\nAUTHENTICATED.\n');
  console.log(`Session stored in: ${profileDir(USER)}`);
  console.log('CalNet trusts this browser for ~30 days.\n');
  console.log('Next: run a dry-run booking, then "Inspect form" to capture the');
  console.log('real field IDs and any API calls.\n');
} else {
  console.log('\nNOT AUTHENTICATED.\n');
  console.log('Either the sign-in did not complete within 5 minutes, or EMS did not');
  console.log('load a usable page. Try again and make sure you reach the room');
  console.log('request form before the window closes.\n');
}

await ctx.close().catch(() => {});
process.exit(ok ? 0 : 1);
