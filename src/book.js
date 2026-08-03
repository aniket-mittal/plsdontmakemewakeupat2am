/**
 * Book a room via the EMS JSON API.
 *
 *   npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --dry-run
 *   npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --room 378
 *   npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --at 00:00
 *
 * Calls ServerApi.aspx directly instead of clicking through the UI — far
 * faster when clubs are racing for the same room the moment it opens.
 *
 * --dry-run searches and checks availability but never commits.
 * --at parks until that local time, pre-warming the session first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, ensureAuthenticated, ROOM_REQUEST_URL, DEFAULT_USER } from './session.js';
import {
  loadConfig,
  browseRooms,
  checkAvailability,
  isRoomFree,
  addToCart,
  saveReservation,
} from './api.js';
import { autoLogin } from './autologin.js';
import { resolveRoom, loadRooms, extractRooms } from './rooms.js';
import { load as loadUsers, getUser, hasMasterKey } from './users.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Screenshots go on the data volume, not /app — the container runs as an
// unprivileged user and /app is read-only, so writing here threw EACCES and
// crashed the whole booking.
const SHOTS = path.join(process.env.ROOMBOT_DATA || ROOT, 'screenshots');

function parseArgs(argv) {
  const out = { dryRun: false, user: DEFAULT_USER };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--headed') out.headed = true;
    else if (a === '--date') out.date = argv[++i];
    else if (a === '--start') out.start = argv[++i];
    else if (a === '--end') out.end = argv[++i];
    else if (a === '--room') out.room = argv[++i];
    else if (a === '--at') out.at = argv[++i];
    else if (a === '--user') out.user = argv[++i];
    else if (a === '--event') out.event = argv[++i];
    else if (a === '--phone') out.phone = argv[++i];
  }
  return out;
}

const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);

/**
 * Dig the reservation id out of a SaveReservation response.
 *
 * EMS returns { Success: true, SuccessMessage: "<json string>" } and buries
 * ReservationId inside that inner string — it is NOT a top-level field.
 * Reading only the top level makes a successful booking look like a failure
 * and triggers a pointless retry, which is how reservation 720609 got made
 * while the run reported that nothing was booked.
 */
function successBody(saved) {
  if (!saved || typeof saved !== 'object') return null;
  const msg = saved.SuccessMessage ?? saved.successMessage;
  if (typeof msg === 'string') {
    try {
      return JSON.parse(msg);
    } catch {
      return null;
    }
  }
  return typeof msg === 'object' ? msg : null;
}

function reservationIdFrom(saved) {
  const direct = saved?.ReservationId ?? saved?.reservationId;
  if (direct > 0) return direct;
  const inner = successBody(saved);
  const id = inner?.ReservationId ?? inner?.reservationId;
  return id > 0 ? id : null;
}

function summaryLinkFrom(saved) {
  const inner = successBody(saved);
  const link = inner?.ReservationSummaryLink;
  return link ? `https://haas.emscloudservice.com/web/${link}` : null;
}

/**
 * Save a debug screenshot. Never throws.
 *
 * A screenshot is diagnostic, not part of booking a room — but an unhandled
 * mkdir EACCES here crashed an entire run and the UI reported it as "every
 * room was taken", which was simply false.
 */
async function shot(page, name) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true });
    const p = path.join(SHOTS, `${Date.now()}-${name}.png`);
    await page.screenshot({ path: p, fullPage: true }).catch(() => {});
    return p;
  } catch (e) {
    log(`(could not save screenshot: ${e.code || e.message})`);
    return null;
  }
}

function nextOccurrence(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const t = new Date();
  t.setHours(h, m, 0, 0);
  if (t <= new Date()) t.setDate(t.getDate() + 1);
  return t;
}

/** Coarse wait that stops `leadMs` before the target, so we can pre-warm. */
async function waitUntilBefore(target, leadMs) {
  const wakeAt = new Date(target.getTime() - leadMs);
  if (wakeAt <= new Date()) return;
  log(`Target ${target.toLocaleString()}. Pre-warming at ${wakeAt.toLocaleTimeString()}.`);
  while (true) {
    const ms = wakeAt - new Date();
    if (ms <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(ms, 60_000)));
    const left = Math.round((target - new Date()) / 60000);
    if (left > 0 && left % 15 === 0) log(`${left} minutes to go.`);
  }
}

/** Precise final wait — fire within milliseconds of the release. */
async function waitExact(target) {
  while (true) {
    const ms = target - new Date();
    if (ms <= 0) return;
    await new Promise((r) => setTimeout(r, ms > 50 ? ms - 50 : 1));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.date || !args.start || !args.end) {
    console.error(
      '\nUsage: npm run book -- --date YYYY-MM-DD --start HH:MM --end HH:MM\n' +
        '                       [--room ID] [--at HH:MM] [--event NAME] [--phone NUM]\n' +
        '                       [--dry-run] [--headed]\n'
    );
    process.exit(1);
  }

  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    log(e.message);
    process.exit(1);
  }

  // With several people registered, identity comes from the user record, not
  // the single-user config — otherwise every booking lands under one name.
  let account = cfg.emsUsername;
  let profile = args.user;
  try {
    if (hasMasterKey()) {
      const store = loadUsers();
      const person =
        getUser(store, args.user) || store.users.find((u) => u.profile === args.user) || null;
      if (person) {
        account = person.emsUsername;
        profile = person.profile;
        if (person.config) Object.assign(cfg, person.config);
        cfg.defaultEventName = person.eventName || cfg.defaultEventName;
        cfg.defaultPhone = person.phone || cfg.defaultPhone;
        // EMS wants its own "Last, First" form and the account's real email —
        // a display name typed by the member is not interchangeable. Both are
        // read off the signed-in page during verification.
        cfg.contactName = person.contactName || person.displayName || cfg.contactName;
        cfg.contactEmail = person.email || cfg.contactEmail;
      }
    }
  } catch {
    // No multi-user store configured; single-user config stands.
  }
  cfg.emsUsername = account;
  args.user = profile || args.user;

  const eventName = args.event || cfg.defaultEventName;
  const phone = args.phone || cfg.defaultPhone;
  if (!eventName || !phone) {
    log('Event name and contact phone are required by EMS. Pass --event and --phone.');
    process.exit(1);
  }

  // EMS rejects the save with "Complete all the required fields" if the
  // requestor's group or email is absent. Catch it here rather than burning
  // the booking window on a request that cannot succeed.
  if (!cfg.groupId || !cfg.contactEmail) {
    log(
      `Missing EMS account details (group=${cfg.groupId ?? 'none'}, ` +
        `email=${cfg.contactEmail ?? 'none'}). Sign in again so they can be read ` +
        `from your EMS account.`
    );
    process.exitCode = 8;
    return;
  }

  const target = args.at ? nextOccurrence(args.at) : null;
  if (target) await waitUntilBefore(target, 90_000);

  const ctx = await openBrowser({ headless: !args.headed, user: args.user });
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  try {
    log('Checking session...');
    let status = await ensureAuthenticated(page);

    // EMS sessions die on browser close, but the EMS-direct login form skips
    // Duo — so a scheduled run can re-establish its own session rather than
    // failing at midnight.
    if (!status.ok && cfg.emsUsername) {
      log('Session not live — attempting unattended sign-in...');
      const auto = await autoLogin(page, { username: cfg.emsUsername, log });
      if (auto.ok) {
        log(`Signed in (${auto.method}).`);
        status = await ensureAuthenticated(page);
      } else {
        log(`Auto sign-in failed: ${auto.reason}`);
      }
    }

    if (!status.ok) {
      log(`AUTH FAILED: ${status.reason}`);
      await shot(page, 'auth-failed');
      process.exitCode = 2;
      return;
    }
    log(`Session live. Booking "${eventName}" for ${args.date} ${args.start}-${args.end}.`);

    // RoomRequest.aspx is only reachable with a ?data= token. The token
    // encodes the reservation template rather than the session, so the one
    // captured during recording keeps working — going straight there skips
    // several clicks and page loads, which matters in a midnight race.
    if (!cfg.roomRequestToken) {
      log('No roomRequestToken in booking-config.json — re-run `npm run learn`.');
      process.exitCode = 1;
      return;
    }

    await page
      .goto(`${ROOM_REQUEST_URL}?data=${cfg.roomRequestToken}`, { waitUntil: 'domcontentloaded' })
      .catch(() => {});
    await page.waitForTimeout(1500);

    const onRequestPage = await page
      .evaluate(() => !!document.querySelector('#booking-date, #start-time-input'))
      .catch(() => false);
    if (!onRequestPage) {
      log('Room request page did not load — the saved token may be stale. Re-record.');
      await shot(page, 'no-request-page');
      process.exitCode = 3;
      return;
    }

    if (target) {
      // Re-authenticate while we still have time to spare.
      //
      // A session opened at 23:58 can keep returning 200 OK with a room list
      // that simply does not contain the date released at midnight. That looks
      // like success, so the retry loop below never triggers and the run
      // reports "room unavailable" against a room that was actually free.
      // Signing in fresh a few seconds before the tick guarantees the session
      // is newer than the release. It costs ~4s of the 90s pre-warm and
      // touches nothing on the fire-time path.
      const secondsOut = (target - new Date()) / 1000;
      if (secondsOut > 12 && cfg.emsUsername) {
        log('Refreshing the session so it is newer than the release...');
        const fresh = await autoLogin(page, { username: cfg.emsUsername, log });
        if (fresh.ok) {
          await page
            .goto(`${ROOM_REQUEST_URL}?data=${cfg.roomRequestToken}`, {
              waitUntil: 'domcontentloaded',
            })
            .catch(() => {});
          await page.waitForTimeout(600);
          log('Session refreshed.');
        } else {
          log(`Could not refresh (${fresh.reason}) — continuing with the existing session.`);
        }
      }

      const lead = ((target - new Date()) / 1000).toFixed(1);
      if (target > new Date()) {
        log(`Pre-warmed. Firing in ${lead}s at ${target.toLocaleTimeString()}.`);
        await waitExact(target);
      } else {
        log(`WARNING: pre-warm ran ${Math.abs(lead)}s past the release. Firing now.`);
      }
      log('FIRING.');
    }

    const t0 = Date.now();

    /**
     * Search, recovering from the session drops and 500s that come with
     * hundreds of students hitting EMS the moment rooms open. A dropped
     * session is fatal only if we give up on it: signing back in costs ~4s
     * and the rooms are usually still there.
     */
    // Names the member actually asked for, used to spot a stale room list.
    const wantedNames = String(args.room || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    // 20 attempts, not 4. These only run when something already went wrong —
    // a good response exits on attempt 1 at ~0.5s and none of this costs
    // anything. When EMS is buckling under the midnight load, more attempts is
    // strictly better than giving up while the room is still free.
    const MAX_SEARCH_ATTEMPTS = 20;

    let rooms = [];
    for (let attempt = 1; attempt <= MAX_SEARCH_ATTEMPTS; attempt++) {
      try {
        rooms = extractRooms(await browseRooms(page, cfg, args));

        // A search can succeed yet return a list built before the release,
        // simply missing the new date's rooms. That is indistinguishable from
        // "your room is taken" unless we notice none of the requested rooms
        // are present at all — a strong hint the session is stale, so it is
        // worth one more attempt with a fresh login rather than giving up.
        const anyWanted =
          !wantedNames.length ||
          rooms.some((r) => wantedNames.some((w) => r.name.toLowerCase().includes(w)));

        if (rooms.length && anyWanted) break;
        if (rooms.length && !anyWanted) {
          log(
            `Search ${attempt} returned ${rooms.length} rooms but none of the ones ` +
              `requested — the list may predate the release. Retrying.`
          );
        } else {
          log(`Search ${attempt} returned no rooms — retrying.`);
        }
      } catch (e) {
        log(`Search ${attempt} failed: ${e.message.slice(0, 120)}`);
      }

      if (attempt === MAX_SEARCH_ATTEMPTS) break;

      // Reload the request page; if that shows us signed out, sign back in.
      await page
        .goto(`${ROOM_REQUEST_URL}?data=${cfg.roomRequestToken}`, { waitUntil: 'domcontentloaded' })
        .catch(() => {});
      // Back off a little, but cap it: 400ms * 20 would be an 8s pause during
      // the exact seconds the rooms are being taken.
      await page.waitForTimeout(Math.min(400 * attempt, 1200));

      const stillIn = await page
        .evaluate(() => !!document.querySelector('#booking-date, #start-time-input'))
        .catch(() => false);

      // Two distinct failures need the same cure:
      //  1. the session was dropped under load, or
      //  2. the session predates the release, so it cannot see the newly
      //     opened date at all — a reload is not enough, only a fresh login
      //     picks up the new availability.
      // Re-auth is the expensive move (~4s vs ~1s for a reload), so spend it
      // where it pays: on the first two retries, when a session that predates
      // the release is the likeliest cause, then only every fourth attempt.
      // A transient 500 is cured by retrying, not by signing in again — and
      // re-authenticating twenty times would stretch the run past the point
      // where the rooms are gone.
      const staleAcrossRelease = attempt <= 2 || attempt % 4 === 0;
      if ((!stillIn || staleAcrossRelease) && cfg.emsUsername) {
        log(
          !stillIn
            ? 'Session dropped under load — signing back in.'
            : 'Session predates the release — signing in fresh to see the new date.'
        );
        const re = await autoLogin(page, { username: cfg.emsUsername, log });
        if (re.ok) {
          await page
            .goto(`${ROOM_REQUEST_URL}?data=${cfg.roomRequestToken}`, { waitUntil: 'domcontentloaded' })
            .catch(() => {});
          await page.waitForTimeout(700);
        }
      }
    }
    log(`Search returned ${rooms.length} rooms in ${Date.now() - t0}ms.`);

    if (!rooms.length) {
      log('No rooms returned after 4 attempts — nothing bookable for that window.');
      process.exitCode = 3;
      return;
    }

    // Resolve requested rooms by name or id, in preference order. A comma
    // separated list lets a contested first choice fall through to the next
    // rather than losing the slot entirely.
    const nameOf = (id) => rooms.find((r) => r.id === id)?.name || String(id);
    let roomId = null;

    if (args.room) {
      const wanted = String(args.room)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const tried = [];
      for (const want of wanted) {
        let id;
        try {
          id = resolveRoom(want, rooms.length ? rooms : loadRooms());
        } catch (e) {
          log(e.message);
          continue;
        }
        if (rooms.some((r) => r.id === id)) {
          roomId = id;
          log(`Using "${nameOf(id)}" (id ${id})${tried.length ? ` after ${tried.join(', ')} were unavailable` : ''}.`);
          break;
        }
        tried.push(`"${want}"`);
      }

      if (!roomId) {
        log(`None of the requested rooms are available: ${wanted.join(', ')}.`);
        process.exitCode = 4;
        return;
      }
    } else {
      const first = rooms.find((r) => r.available) || rooms[0];
      roomId = first.id;
      log(`No --room given; using "${first.name || roomId}" (id ${roomId}).`);
    }

    const avail = await checkAvailability(page, cfg, { ...args, roomId });
    log(`Availability checked for room ${roomId}.`);

    if (args.dryRun) {
      log('DRY RUN — stopping before AddToCart/Save. Nothing was booked.');
      fs.writeFileSync(
        path.join(ROOT, 'last-dry-run.json'),
        JSON.stringify({ rooms, availability: avail }, null, 2)
      );
      log('Wrote last-dry-run.json with the full API response.');
      return;
    }

    // Midnight is a race: a room can be claimed between our search and our
    // save, and EMS then rejects the commit. Walk down the candidate list
    // instead of giving up — losing one room should not cost the booking.
    const candidates = [roomId, ...rooms.filter((r) => r.id !== roomId && r.available).map((r) => r.id)];
    // Walk well past the named preferences. Stopping at 3 meant that if both
    // chosen rooms were taken the run gave up while 20 other rooms sat free —
    // and a room you did not rank still beats no room at all. Availability is
    // checked before each commit, so extra candidates cost ~0.3s each and are
    // skipped instantly when taken.
    const maxAttempts = Math.min(candidates.length, 8);

    let booked = null;
    let skippedAsTaken = 0;
    for (let i = 0; i < maxAttempts; i++) {
      const tryId = candidates[i];
      try {
        if (i > 0) {
          log(`Retrying with "${nameOf(tryId)}" (id ${tryId})...`);
          // EMS holds ONE room in the cart at a time and has no clear-cart
          // call, so a failed attempt can leave the previous room stranded
          // there. Reloading the request page starts a clean flow.
          await page
            .goto(`${ROOM_REQUEST_URL}?data=${cfg.roomRequestToken}`, {
              waitUntil: 'domcontentloaded',
            })
            .catch(() => {});
          await page.waitForTimeout(900);
        }

        // Skip rooms EMS already reports as taken (DaysAvailable 0) rather
        // than spending a round-trip on a commit that will be rejected.
        const av = await checkAvailability(page, cfg, { ...args, roomId: tryId });
        if (!isRoomFree(av, tryId)) {
          skippedAsTaken++;
          log(`"${nameOf(tryId)}" is already taken — skipping.`);
          continue;
        }

        await addToCart(page, cfg, { ...args, roomId: tryId });

        const saved = await saveReservation(page, cfg, {
          ...args,
          roomId: tryId,
          eventName,
          phone,
        });

        const id = reservationIdFrom(saved);
        if (id) {
          booked = { id, roomId: tryId, summaryLink: summaryLinkFrom(saved) };
          break;
        }

        // A save that reports Success but yields no id may STILL have booked.
        // Retrying then burns a second slot of the 2/day quota on one job —
        // which is exactly how reservation 720609 came to exist while the run
        // reported failure. Stop and let a human check.
        if (saved?.Success === true || saved?.success === true) {
          log(
            `"${nameOf(tryId)}" reported Success but no reservation id could be parsed. ` +
              `STOPPING — it may have booked. Check My Events before re-running.`
          );
          await shot(page, 'ambiguous-save');
          process.exitCode = 6;
          return;
        }

        // EMS reports contention in the message rather than an HTTP error.
        const msg = JSON.stringify(saved || {}).slice(0, 200);
        log(`"${nameOf(tryId)}" did not commit: ${msg}`);
      } catch (e) {
        log(`"${nameOf(tryId)}" failed: ${e.message.slice(0, 160)}`);
      }
    }

    if (booked) {
      log(`BOOKED. Reservation ${booked.id} — "${nameOf(booked.roomId)}" in ${Date.now() - t0}ms.`);
      if (booked.summaryLink) log(`Confirmation: ${booked.summaryLink}`);
    } else if (skippedAsTaken === maxAttempts && maxAttempts > 1) {
      // EMS reports DaysAvailable:0 for EVERY room once the 2/day cap is
      // reached, which is indistinguishable from real contention. When all
      // candidates report taken, quota is far likelier than every room in
      // the building being claimed — say so instead of implying a lost race.
      log(
        `Every candidate reported unavailable. This usually means the EMS ` +
          `2-bookings-per-day limit for ${args.date} is already used, not that ` +
          `all rooms are taken. Check My Events.`
      );
      process.exitCode = 7;
    } else {
      log(`Could not book any of ${maxAttempts} candidate rooms — all taken or rejected.`);
      await shot(page, 'all-rooms-failed');
      process.exitCode = 5;
    }
  } catch (err) {
    log(`ERROR: ${err.message}`);
    await shot(page, 'error');
    process.exitCode = 1;
  } finally {
    await ctx.close().catch(() => {});
  }
}

await main();
