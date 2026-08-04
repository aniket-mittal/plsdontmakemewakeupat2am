import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DATA = process.env.ROOMBOT_DATA || ROOT;
// Browser profiles are per-user cookie jars; they belong on the volume too.
export const PROFILES_ROOT = path.join(DATA, '.profiles');
export const EMS_BASE = 'https://haas.emscloudservice.com/web';
export const ROOM_REQUEST_URL = `${EMS_BASE}/RoomRequest.aspx`;
// RoomRequest.aspx renders for anonymous visitors as "Welcome, Guest" with no
// way to sign in. Default.aspx is the page that carries the CalNet link.
export const LOGIN_ENTRY_URL = `${EMS_BASE}/Default.aspx`;

/**
 * Read EMS's greeting line.
 *
 * EMS greets anonymous visitors as "Welcome, Guest" on pages that otherwise
 * look perfectly normal — real form fields and all — so the presence of a form
 * proves nothing. Returns one of:
 *
 *   'guest'    — definitely signed out
 *   'user'     — definitely signed in (greets a name)
 *   'unknown'  — mid-navigation, blank, or an error page
 *
 * The distinction matters: a page in flight has no "Guest" text either, and
 * treating that absence as success is how a login check reports victory over
 * an empty document.
 */
export async function emsGreeting(page) {
  return await page
    .evaluate(() => {
      const text = document.body?.innerText || '';
      if (!text.trim()) return 'unknown';

      // Anonymous visitors always get this exact phrase.
      if (/welcome,\s*guest/i.test(text)) return 'guest';

      // Signed in, EMS drops the "Welcome," prefix entirely and just shows the
      // name — so the reliable tell is the authenticated navigation, which
      // anonymous users never see.
      const signedInNav = /CREATE A RESERVATION|MY EVENTS|MY RESERVATION TEMPLATES/i.test(text);
      if (signedInNav && !/welcome,\s*guest/i.test(text)) return 'user';

      // Older/other pages may still use the "Welcome, <name>" form.
      const m = text.match(/welcome,\s*([^.\n]+)/i);
      if (m && m[1].trim() && !/guest/i.test(m[1])) return 'user';

      return 'unknown';
    })
    .catch(() => 'unknown');
}

/** Back-compat helper: true unless we positively know a real user is signed in. */
export async function isGuest(page) {
  return (await emsGreeting(page)) !== 'user';
}

/** Default user when nothing is specified — single-user mode. */
export const DEFAULT_USER = process.env.EMS_USER || 'default';

/**
 * Where one user's browser profile lives.
 *
 * Profiles are keyed by user so this scales to multiple people without a
 * rewrite: each CalNet identity gets an isolated cookie jar. Sessions must
 * never be shared between users — one profile is one person's live CalNet
 * session, and mixing them would book rooms under the wrong name.
 */
export function profileDir(user = DEFAULT_USER) {
  const safe = String(user).replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';
  return path.join(PROFILES_ROOT, safe);
}

/** List users that have a seeded profile on disk. */
export function listUsers() {
  if (!fs.existsSync(PROFILES_ROOT)) return [];
  return fs
    .readdirSync(PROFILES_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
}

/**
 * Open a user's persistent browser profile.
 *
 * Everything hinges on this directory. CalNet's SSO cookie and Duo's
 * "Yes, Trust Browser" device cookie live inside it, which is what lets a
 * 2am run authenticate without a human tapping a phone. Delete this directory
 * and you are back to doing 2-Step by hand.
 */
export async function openBrowser({ headless = true, slowMo = 0, user = DEFAULT_USER, profilePath = null } = {}) {
  // profilePath overrides the per-user directory. Verification uses it to get a
  // guaranteed-empty cookie jar, so a stale session cannot stand in for a
  // password it never checked.
  const dir = profilePath || profileDir(user);
  fs.mkdirSync(dir, { recursive: true });

  const ctx = await chromium.launchPersistentContext(dir, {
    // MUST be Chromium's new headless mode, not the old headless shell.
    // Verified against the live site: the shell gets served Error.aspx with no
    // login form at all, while this mode gets the real page. A 2am cron run
    // has to be invisible AND functional, so this is the only workable option.
    channel: headless ? 'chromium' : undefined,
    headless,
    slowMo,
    viewport: { width: 1440, height: 900 },
    // Duo and EMS both fingerprint the browser. A stock headless UA can
    // invalidate trust and silently demand a fresh push at 2am.
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    args: ['--disable-blink-features=AutomationControlled'],
  });

  // Strip the navigator.webdriver flag for the same reason.
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  return ctx;
}

/**
 * When this profile was last successfully authenticated, and how much of the
 * 30-day CalNet browser-trust window is left. Lets the dashboard warn you
 * while you are awake instead of failing at 2am.
 */
const TRUST_DAYS = 30;

export function trustStatus(user = DEFAULT_USER) {
  const stamp = path.join(profileDir(user), '.last-login');
  if (!fs.existsSync(stamp)) return { seeded: false };

  const at = new Date(fs.readFileSync(stamp, 'utf8').trim());
  if (Number.isNaN(at.getTime())) return { seeded: false };

  const ageDays = (Date.now() - at.getTime()) / 86400000;
  const daysLeft = Math.max(0, TRUST_DAYS - ageDays);
  return {
    seeded: true,
    lastLogin: at.toISOString(),
    daysLeft: Number(daysLeft.toFixed(1)),
    expiring: daysLeft <= 5,
    expired: daysLeft <= 0,
  };
}

export function markLogin(user = DEFAULT_USER) {
  const dir = profileDir(user);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.last-login'), new Date().toISOString());
}

const LOGIN_HOST_HINTS = ['auth.berkeley.edu', 'shibboleth', 'duosecurity', 'cas.berkeley'];

/** True when the current URL belongs to CalNet/Duo rather than EMS. */
export function isLoginPage(url) {
  const u = (url || '').toLowerCase();
  return LOGIN_HOST_HINTS.some((h) => u.includes(h));
}

/**
 * Ensure the page holds a live, authenticated EMS session.
 *
 * Returns { ok: true } when authenticated, or { ok: false, reason }
 * when a human needs to re-run `npm run login`. Never blocks waiting for
 * a Duo push: an unattended run must fail loudly instead of hanging.
 */
export async function ensureAuthenticated(page, { timeout = 45000 } = {}) {
  // Check against Default.aspx, not RoomRequest.aspx. The latter is only
  // reachable with a ?data= token minted by clicking through the UI, so a
  // direct hit always returns the error page and looks like a dead session.
  await page.goto(LOGIN_ENTRY_URL, { waitUntil: 'domcontentloaded', timeout });

  // CalNet may bounce through several redirects before settling.
  await page.waitForLoadState('networkidle', { timeout }).catch(() => {});

  if (isLoginPage(page.url())) {
    return {
      ok: false,
      reason:
        'Redirected to CalNet sign-in. The 30-day Duo browser trust has expired ' +
        'or the profile was cleared. Run `npm run login` to re-authenticate.',
    };
  }

  const body = (await page.textContent('body').catch(() => '')) || '';
  if (/problem attempting to complete the action/i.test(body)) {
    return {
      ok: false,
      reason: 'EMS returned its generic error page — session likely expired server-side.',
    };
  }

  // The critical check. EMS serves RoomRequest.aspx to anonymous visitors as
  // "Welcome, Guest" — a page that looks fine but cannot book anything. Without
  // this, an unattended run would proceed happily and fail at the form.
  if (await isGuest(page)) {
    return {
      ok: false,
      reason:
        'EMS says "Welcome, Guest" — not signed in. Run login and complete ' +
        'CalNet sign-in (the link is on Default.aspx, not RoomRequest.aspx).',
    };
  }

  return { ok: true };
}
