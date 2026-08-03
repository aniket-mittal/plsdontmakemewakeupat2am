/**
 * Turn a recorded booking into booking-config.json.
 *
 *   npm run learn
 *
 * Reads recording.json and extracts the account-specific constants EMS needs
 * (template, group, contact, timezone, setup type). These are stable per user,
 * so this runs once after recording and rarely again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH } from './api.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REC = path.join(ROOT, 'recording.json');

if (!fs.existsSync(REC)) {
  console.error('\nNo recording.json. Run `npm run record` and book a room by hand first.\n');
  process.exit(1);
}

const rec = JSON.parse(fs.readFileSync(REC, 'utf8'));
const calls = rec.api || [];

const bodyOf = (name) => {
  const hit = [...calls].reverse().find((c) => c.url.endsWith('/' + name) && c.body);
  if (!hit) return null;
  try {
    return JSON.parse(hit.body);
  } catch {
    return null;
  }
};

const save = bodyOf('SaveReservation');
if (!save) {
  console.error(
    '\nrecording.json has no SaveReservation call — the booking was not completed.\n' +
      'Re-record and finish a real booking end to end.\n'
  );
  process.exit(1);
}

const booking = save.cartBookings?.[0] || {};
const details = save.reservationDetails || {};

// EMS reported TimeZoneId 69 while emitting a UTC-7 offset, so derive the
// offset from what it actually produced rather than trusting the zone name.
let gmtOffsetHours = 7;
if (booking.Start && booking.GmtStart) {
  const hOf = (s) => Number(s.split(' ')[1].split(':')[0]);
  const diff = hOf(booking.GmtStart) - hOf(booking.Start);
  gmtOffsetHours = diff < 0 ? diff + 24 : diff;
}

// Pull the timezone label from a browse call if present, for readability only.
const browse = bodyOf('GetBrowseLocationsRoomsForRoomRequest');
const tzFilter = browse?.filterData?.filters?.find((f) => f.filterName === 'TimeZone');

// RoomRequest.aspx only works with a ?data= token. It encodes the reservation
// template rather than the session, so the one from the recording keeps
// working and saves clicking through the UI on every run.
let roomRequestToken = null;
for (const e of rec.events || []) {
  const m = /RoomRequest\.aspx\?data=([^&\s"]+)/.exec(e.url || '');
  if (m) {
    roomRequestToken = m[1];
    break;
  }
}

const cfg = {
  _comment:
    'Extracted from a real recorded booking. Values are account-specific. ' +
    'Re-run `npm run learn` after re-recording if EMS changes.',
  templateId: save.templateId ?? 16,
  roomRequestToken,
  timeZoneId: details.TimezoneId ?? booking.TimeZoneId ?? 69,
  timeZoneName: tzFilter?.displayValue ?? 'Mountain Time',
  gmtOffsetHours,
  eventTypeId: details.EventTypeId,
  // From the booking confirmation: EventTypeId 13 = "Study Session",
  // SetupTypeId 4 = "Conference Style". Names are for humans reading this
  // file; EMS only ever sees the ids.
  eventTypeName: details.EventTypeId === 13 ? 'Study Session' : undefined,
  groupId: details.GroupId,
  setupTypeId: booking.SetupTypeId ?? 4,
  setupTypeName: (booking.SetupTypeId ?? 4) === 4 ? 'Conference Style' : undefined,
  contactName: details.FirstContactName,
  contactEmail: details.FirstEmail,
  // Defaults you can override per booking.
  defaultEventName: details.EventName,
  defaultPhone: details.FirstPhoneOne,
};

// Preserve fields this script does not own — notably emsUsername, which
// `npm run creds` writes. Clobbering it silently breaks unattended sign-in.
let existing = {};
if (fs.existsSync(CONFIG_PATH)) {
  try {
    existing = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {}
}
const merged = { ...existing, ...cfg };
if (existing.emsUsername) merged.emsUsername = existing.emsUsername;

fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2));

console.log(`\nWrote ${path.basename(CONFIG_PATH)}:\n`);
for (const [k, v] of Object.entries(cfg)) {
  if (k.startsWith('_')) continue;
  console.log(`  ${k.padEnd(18)} ${JSON.stringify(v)}`);
}

// Rooms seen during the recording — handy for picking a --room id later.
const rooms = new Set();
for (const c of calls) {
  if (!c.body) continue;
  try {
    const b = JSON.parse(c.body);
    if (b.roomId) rooms.add(b.roomId);
    const rid = b.filterData?.filters?.find((f) => f.filterName === 'RoomId');
    if (rid) rooms.add(rid.value);
  } catch {}
}
if (rooms.size) console.log(`\n  Room IDs seen: ${[...rooms].join(', ')}`);

console.log(`\nNext: npm run book -- --date YYYY-MM-DD --start HH:MM --end HH:MM --dry-run\n`);
