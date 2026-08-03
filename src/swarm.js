/**
 * Swarm booking — several pre-warmed sessions racing at the release instant.
 *
 *   npm run swarm -- --date 2026-09-16 --start 14:00 --end 16:00 \
 *                    --rooms "N159,N258,S201" --at 00:00
 *
 * Measured behaviour this is built on (verified 2026-08-03):
 *  - EMS scopes the cart to the SESSION, not the account, so parallel logins
 *    each hold a different room simultaneously.
 *  - Chromium locks a profile directory to one process, so every session needs
 *    its own .profiles/<name>/ directory.
 *  - 4 concurrent searches all returned in ~540ms with no rate limiting.
 *  - A session costs ~10s to pre-warm, so they are warmed BEFORE the release,
 *    never spawned at 00:00.
 *
 * The hard ceiling is EMS's 2-reservations-per-date cap, so more sessions than
 * rooms you can actually keep is wasted effort — the swarm stops at the cap.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, ROOM_REQUEST_URL } from './session.js';
import { autoLogin } from './autologin.js';
import {
  loadConfig,
  browseRooms,
  checkAvailability,
  isRoomFree,
  addToCart,
  saveReservation,
} from './api.js';
import { resolveRoom, loadRooms, extractRooms } from './rooms.js';
import { MAX_PER_DAY } from './queue.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);

function parseArgs(argv) {
  const out = { sessions: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') out.date = argv[++i];
    else if (a === '--start') out.start = argv[++i];
    else if (a === '--end') out.end = argv[++i];
    else if (a === '--rooms') out.rooms = argv[++i];
    else if (a === '--at') out.at = argv[++i];
    else if (a === '--event') out.event = argv[++i];
    else if (a === '--phone') out.phone = argv[++i];
    else if (a === '--sessions') out.sessions = Number(argv[++i]);
    else if (a === '--account') out.account = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--max') out.max = Number(argv[++i]);
  }
  return out;
}

function nextOccurrence(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const t = new Date();
  t.setHours(h, m, 0, 0);
  if (t <= new Date()) t.setDate(t.getDate() + 1);
  return t;
}

async function waitExact(target) {
  while (true) {
    const ms = target - new Date();
    if (ms <= 0) return;
    await new Promise((r) => setTimeout(r, ms > 50 ? ms - 50 : 1));
  }
}

/** Pre-warm one session: launch, sign in, land on the request page. */
async function warmSession(cfg, profile, account) {
  const ctx = await openBrowser({ headless: true, user: profile });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const auth = await autoLogin(page, { username: account, log: () => {} });
  if (!auth.ok) {
    await ctx.close().catch(() => {});
    throw new Error(`${profile}: ${auth.reason}`);
  }
  await page
    .goto(`${ROOM_REQUEST_URL}?data=${cfg.roomRequestToken}`, { waitUntil: 'domcontentloaded' })
    .catch(() => {});
  await page.waitForTimeout(1200);
  return { ctx, page, profile };
}

/** One session's attempt on one room. Returns a reservation id or null. */
async function claim(sess, cfg, slot, roomId, eventName, phone, dryRun) {
  const av = await checkAvailability(sess.page, cfg, { ...slot, roomId });
  if (!isRoomFree(av, roomId)) return { roomId, taken: true };

  if (dryRun) return { roomId, dryRun: true };

  await addToCart(sess.page, cfg, { ...slot, roomId });
  const saved = await saveReservation(sess.page, cfg, { ...slot, roomId, eventName, phone });

  const inner =
    typeof saved?.SuccessMessage === 'string'
      ? JSON.parse(saved.SuccessMessage)
      : saved?.SuccessMessage || {};
  const id = saved?.ReservationId ?? inner?.ReservationId ?? null;

  // Success with no parsable id may still have booked — never retry blindly.
  if (!id && (saved?.Success === true)) {
    return { roomId, ambiguous: true, raw: JSON.stringify(saved).slice(0, 200) };
  }
  return { roomId, reservationId: id > 0 ? id : null };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.date || !args.start || !args.end) {
    console.error(
      '\nUsage: npm run swarm -- --date YYYY-MM-DD --start HH:MM --end HH:MM \\\n' +
        '         --rooms "A,B,C" [--at HH:MM] [--sessions N] [--max N]\n' +
        '         [--event NAME] [--phone NUM] [--account USER] [--dry-run]\n'
    );
    process.exit(1);
  }

  const cfg = loadConfig();
  const account = args.account || cfg.emsUsername;
  const eventName = args.event || cfg.defaultEventName;
  const phone = args.phone || cfg.defaultPhone;
  const maxBookings = Math.min(args.max ?? MAX_PER_DAY, MAX_PER_DAY);

  const wanted = (args.rooms || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // One session per room we intend to race for, capped: extra sessions cannot
  // help once the per-day limit is reached.
  const sessionCount = args.sessions ?? Math.max(1, Math.min(wanted.length || 3, 6));

  log(`Swarm: ${sessionCount} sessions, up to ${maxBookings} booking(s) for ${args.date}.`);

  const target = args.at ? nextOccurrence(args.at) : null;
  if (target) {
    // Warm early enough that every session is ready before the release.
    const warmAt = new Date(target.getTime() - 150_000);
    if (warmAt > new Date()) {
      log(`Target ${target.toLocaleString()}. Pre-warming at ${warmAt.toLocaleTimeString()}.`);
      while (warmAt - new Date() > 0) {
        await new Promise((r) => setTimeout(r, Math.min(warmAt - new Date(), 60_000)));
      }
    }
  }

  const t0 = Date.now();
  const settled = await Promise.allSettled(
    Array.from({ length: sessionCount }, (_, i) => warmSession(cfg, `swarm${i}`, account))
  );
  const sessions = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  for (const f of settled.filter((s) => s.status === 'rejected')) log(`Session failed: ${f.reason.message}`);
  if (!sessions.length) {
    log('No sessions could sign in. Aborting.');
    process.exit(2);
  }
  log(`${sessions.length} session(s) warm in ${Date.now() - t0}ms.`);

  if (target) {
    log(`Parked. Firing at ${target.toLocaleTimeString()}.`);
    await waitExact(target);
    log('FIRING.');
  }

  const slot = { date: args.date, start: args.start, end: args.end };
  const fire = Date.now();

  // Every session searches at once so each has a fresh room list.
  const lists = await Promise.all(
    sessions.map((s) =>
      browseRooms(s.page, cfg, slot)
        .then(extractRooms)
        .catch(() => [])
    )
  );
  const rooms = lists.find((l) => l.length) || [];
  log(`Search returned ${rooms.length} rooms in ${Date.now() - fire}ms.`);

  // Build the target list: explicit preferences first, then anything free.
  const catalogue = rooms.length ? rooms : loadRooms();
  const ids = [];
  for (const w of wanted) {
    try {
      const id = resolveRoom(w, catalogue);
      if (rooms.some((r) => r.id === id)) ids.push(id);
    } catch (e) {
      log(e.message);
    }
  }
  for (const r of rooms) if (!ids.includes(r.id)) ids.push(r.id);

  const nameOf = (id) => catalogue.find((r) => r.id === id)?.name || String(id);

  // Assign a distinct room to each session — the whole point of the swarm is
  // covering several rooms simultaneously, not duplicating one.
  const booked = [];
  const ambiguous = [];
  let cursor = 0;

  while (booked.length < maxBookings && cursor < ids.length) {
    const batch = sessions.slice(0, Math.min(sessions.length, ids.length - cursor));
    const assignments = batch.map((s, i) => ({ sess: s, roomId: ids[cursor + i] }));
    cursor += assignments.length;
    if (!assignments.length) break;

    log(`Racing: ${assignments.map((a) => nameOf(a.roomId)).join(', ')}`);

    const results = await Promise.all(
      assignments.map((a) =>
        claim(a.sess, cfg, slot, a.roomId, eventName, phone, args.dryRun).catch((e) => ({
          roomId: a.roomId,
          error: e.message.slice(0, 120),
        }))
      )
    );

    for (const r of results) {
      if (r.reservationId) {
        booked.push(r);
        log(`BOOKED. Reservation ${r.reservationId} — "${nameOf(r.roomId)}"`);
      } else if (r.ambiguous) {
        ambiguous.push(r);
        log(`AMBIGUOUS on "${nameOf(r.roomId)}" — may have booked. Check My Events.`);
      } else if (r.dryRun) {
        log(`DRY RUN — "${nameOf(r.roomId)}" is free (not booked).`);
        booked.push(r);
      } else if (r.taken) {
        log(`"${nameOf(r.roomId)}" already taken.`);
      } else if (r.error) {
        log(`"${nameOf(r.roomId)}" error: ${r.error}`);
      }
      if (booked.length >= maxBookings) break;
    }
  }

  log(`Done in ${Date.now() - fire}ms after release. Booked ${booked.length}/${maxBookings}.`);
  if (ambiguous.length) {
    log(`${ambiguous.length} ambiguous save(s) — verify in My Events before re-running.`);
  }

  fs.writeFileSync(
    path.join(ROOT, 'last-swarm.json'),
    JSON.stringify({ at: new Date().toISOString(), slot, booked, ambiguous }, null, 2)
  );

  await Promise.all(sessions.map((s) => s.ctx.close().catch(() => {})));
  process.exitCode = booked.length ? 0 : ambiguous.length ? 6 : 5;
}

await main();
