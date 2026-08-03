/**
 * List bookable rooms with their names and EMS ids.
 *
 *   npm run rooms
 *   npm run rooms -- --date 2026-08-20 --start 14:00 --end 16:00
 *
 * Writes rooms.json so `--room "Spieker Forum"` works by name instead of
 * making people memorise numeric ids.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, ensureAuthenticated, ROOM_REQUEST_URL, DEFAULT_USER } from './session.js';
import { loadConfig, browseRooms } from './api.js';
import { autoLogin } from './autologin.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.ROOMBOT_DATA || ROOT;
export const ROOMS_PATH = path.join(DATA, 'rooms.json');

/**
 * Pull {id, name} out of whatever shape EMS returns.
 *
 * GetBrowseLocationsRoomsForRoomRequest nests rooms under Buildings[].Rooms[],
 * but other endpoints return a flat list, so handle both.
 */
export function extractRooms(payload) {
  const out = [];
  const seen = new Set();

  const add = (r, buildingName = '') => {
    const id = r.Id ?? r.RoomId ?? r.id;
    if (id == null || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: r.RoomName ?? r.Room ?? r.Description ?? r.Name ?? r.name ?? String(id),
      building: r.BuildingName ?? r.Building ?? buildingName ?? '',
      capacity: r.Capacity ?? r.MaxCapacity ?? null,
      available: r.Available !== false,
    });
  };

  if (Array.isArray(payload)) {
    payload.forEach((r) => add(r));
    return out;
  }
  if (!payload || typeof payload !== 'object') return out;

  for (const b of payload.Buildings || []) {
    const name = b.BuildingName ?? b.Description ?? b.Name ?? '';
    for (const r of b.Rooms || b.rooms || []) add(r, name);
  }
  for (const r of payload.Rooms || payload.rooms || payload.Items || []) add(r);

  return out;
}

/** Resolve a user-supplied room string to an id, by id or (partial) name. */
export function resolveRoom(input, rooms) {
  if (input == null || input === '') return null;
  const s = String(input).trim();

  if (/^\d+$/.test(s)) {
    const byId = rooms.find((r) => String(r.id) === s);
    return byId ? byId.id : Number(s); // allow raw ids even if not in the list
  }

  const lower = s.toLowerCase();
  const exact = rooms.find((r) => r.name.toLowerCase() === lower);
  if (exact) return exact.id;

  const partial = rooms.filter((r) => r.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0].id;
  if (partial.length > 1) {
    const names = partial.slice(0, 6).map((r) => `${r.name} (${r.id})`).join(', ');
    throw new Error(`"${s}" matches several rooms: ${names}. Be more specific.`);
  }
  throw new Error(`No room matching "${s}". Run \`npm run rooms\` to see the list.`);
}

/**
 * The room catalogue.
 *
 * Prefers a freshly fetched list on the data volume, but falls back to the
 * copy that ships with the app. Without the fallback a deployment with
 * ROOMBOT_DATA set finds nothing on the volume and shows an empty picker —
 * which is exactly what happened on the first deploy.
 */
export function loadRooms() {
  for (const p of [ROOMS_PATH, path.join(ROOT, 'rooms.json')]) {
    if (!fs.existsSync(p)) continue;
    try {
      const rooms = JSON.parse(fs.readFileSync(p, 'utf8')).rooms;
      if (rooms?.length) return rooms;
    } catch {
      // try the next candidate
    }
  }
  return [];
}

// ---- CLI ----------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const arg = (n, d) => {
    const i = argv.indexOf(n);
    return i !== -1 ? argv[i + 1] : d;
  };

  // Any valid window works — we only need the room catalogue.
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const date = arg('--date', tomorrow);
  const start = arg('--start', '10:00');
  const end = arg('--end', '11:00');
  const user = arg('--user', DEFAULT_USER);

  const cfg = loadConfig();
  const ctx = await openBrowser({ headless: false, user });
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  try {
    let status = await ensureAuthenticated(page);
    if (!status.ok && cfg.emsUsername) {
      const auto = await autoLogin(page, { username: cfg.emsUsername, log: console.log });
      if (auto.ok) status = await ensureAuthenticated(page);
      else console.error(`\nSign-in failed: ${auto.reason}\n`);
    }
    if (!status.ok) {
      console.error(`\nNot authenticated: ${status.reason}\n`);
      process.exit(2);
    }

    await page.goto(ROOM_REQUEST_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const rooms = extractRooms(await browseRooms(page, cfg, { date, start, end }));

    fs.writeFileSync(
      ROOMS_PATH,
      JSON.stringify({ fetchedAt: new Date().toISOString(), window: { date, start, end }, rooms }, null, 2)
    );

    console.log(`\n${rooms.length} rooms for ${date} ${start}-${end}:\n`);
    for (const r of rooms) {
      const cap = r.capacity ? ` · cap ${r.capacity}` : '';
      const bld = r.building ? ` · ${r.building}` : '';
      console.log(`  ${String(r.id).padStart(5)}  ${r.name}${bld}${cap}`);
    }
    console.log(`\nSaved to rooms.json — you can now use --room "<name>".\n`);
  } finally {
    await ctx.close().catch(() => {});
  }
}
