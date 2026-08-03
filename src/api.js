/**
 * Direct EMS API client.
 *
 * Derived from a real recorded booking session (recording.json). EMS exposes
 * JSON endpoints under /web/ServerApi.aspx/<Method>, so we skip the UI
 * entirely — no clicking, no waiting for postbacks. That matters when clubs
 * are racing for the same room at midnight.
 *
 * Calls run INSIDE the authenticated browser page via fetch, so they inherit
 * the session cookies automatically and look exactly like the real app.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.ROOMBOT_DATA || ROOT;
export const CONFIG_PATH = path.join(DATA, 'booking-config.json');

export const API_BASE = 'https://haas.emscloudservice.com/web/ServerApi.aspx';

/**
 * EMS wants "2026-08-4 10:00:00" — a non-padded day, and NOT ISO 8601.
 * Passing a padded or ISO string gets rejected, so format explicitly.
 */
export function emsDateTime(dateStr, timeStr = '00:00', seconds = 0) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const p = (n) => String(n).padStart(2, '0');
  // Month IS zero-padded, day is NOT — verified against every datetime EMS
  // sent during the recorded booking ("2026-08-4", "2026-08-3").
  return `${y}-${p(m)}-${d} ${p(hh)}:${p(mm)}:${p(seconds)}`;
}

/** End-of-day boundary EMS expects for the EndDate filter: 23:59:59. */
export function emsEndOfDay(dateStr) {
  return emsDateTime(dateStr, '23:59', 59);
}

/** Load the saved config captured from your recorded booking. */
export function loadConfig() {
  // A fresh deploy has no booking-config.json — it is gitignored because it
  // carries personal fields. The Haas-wide constants it also needs (template,
  // room-request token, timezone, event/setup types) ship as defaults so the
  // bot works out of the box; per-person details come from users.json.
  const defaults = path.join(ROOT, 'booking-config.defaults.json');

  let cfg = {};
  if (fs.existsSync(defaults)) cfg = JSON.parse(fs.readFileSync(defaults, 'utf8'));
  if (fs.existsSync(CONFIG_PATH)) {
    Object.assign(cfg, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
  }

  if (!cfg.templateId) {
    throw new Error(
      `No EMS config found. Expected ${path.basename(defaults)} to ship with the app, ` +
        `or run \`npm run learn\` to rebuild it from a recording.`
    );
  }
  return cfg;
}

/**
 * Call an EMS ServerApi method from inside the authenticated page.
 * Returns the parsed `.d` payload ASP.NET wraps responses in.
 */
/**
 * Errors worth retrying.
 *
 * At the midnight release EMS buckles under load: 500s, dropped sessions,
 * gateway errors. Those are transient and the room may still be free a second
 * later, so retrying is right. A rejected payload never becomes valid, so
 * retrying that is just noise.
 */
function isTransient(err) {
  const m = String(err?.message || err);
  return /HTTP (500|502|503|504|408|429)|ECONNRESET|socket hang up|Timeout|net::ERR/i.test(m);
}

/**
 * Call an EMS ServerApi method, retrying through the glitches that come with
 * hundreds of students hitting the system at 00:00.
 *
 * Deliberately NOT retried: SaveReservation. A commit that times out may have
 * succeeded server-side, and retrying would risk a duplicate booking eating
 * the 2/day quota. Callers handle that case explicitly.
 */
export async function callApiWithRetry(page, method, payload, { tries = 3, gapMs = 400 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await callApi(page, method, payload);
    } catch (e) {
      last = e;
      if (!isTransient(e) || i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, gapMs * (i + 1)));
    }
  }
  throw last;
}

export async function callApi(page, method, payload) {
  const result = await page.evaluate(
    async ({ base, method, payload }) => {
      // EMS rejects ServerApi calls without the dea-csrftoken header — every
      // request 500s with "internal server error" and nothing else to go on.
      //
      // The value lives in a HIDDEN INPUT (#deaCSRFToken), not a cookie or
      // meta tag. window.deaCSRFTokenField holds that field's name, so prefer
      // it and fall back to the known id.
      const fieldName = window.deaCSRFTokenField || 'deaCSRFToken';
      const csrf =
        document.getElementById(fieldName)?.value ||
        document.querySelector(`input[name="${fieldName}"]`)?.value ||
        document.querySelector('input[id*="CSRF" i], input[name*="CSRF" i]')?.value ||
        null;

      const headers = {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/javascript, */*; q=0.01',
      };
      if (csrf) headers['dea-csrftoken'] = decodeURIComponent(csrf);

      const res = await fetch(`${base}/${method}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        credentials: 'include',
      });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 500);
      }
      return { status: res.status, ok: res.ok, body };
    },
    { base: API_BASE, method, payload }
  );

  if (!result.ok) {
    throw new Error(`${method} failed with HTTP ${result.status}: ${JSON.stringify(result.body).slice(0, 300)}`);
  }
  // ASP.NET script services wrap the payload in `d`, and EMS additionally
  // returns that value as a JSON *string*, so it needs a second parse.
  let data = result.body?.d !== undefined ? result.body.d : result.body;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      // Leave it as a string; the caller reports it verbatim.
    }
  }
  return data;
}

/** Build the searchData block every endpoint expects. */
export function buildSearchData(cfg, { date, start, end, cart = [], pageMode = null }) {
  return {
    TemplateId: cfg.templateId,
    Start: emsDateTime(date, start),
    End: emsDateTime(date, end),
    Dates: [emsDateTime(date, '00:00')],
    DatesGmt: null,
    TimeZoneId: cfg.timeZoneId,
    FilterType: 0,
    IsPam: false,
    BookingId: -1,
    IsVCEdit: false,
    RoomName: null,
    FavoritesOnly: false,
    PageMode: pageMode,
    Cart: cart,
  };
}

/** Which rooms exist and are bookable for this window. */
export async function browseRooms(page, cfg, { date, start, end }) {
  return callApiWithRetry(page, 'GetBrowseLocationsRoomsForRoomRequest', {
    templateId: cfg.templateId,
    searchData: buildSearchData(cfg, { date, start, end }),
    filterData: {
      filters: [
        { filterName: 'Locations', value: '-1', displayValue: '(all)', filterType: 8 },
        { filterName: 'RoomTypes', value: '-1', displayValue: '(all)', filterType: 7 },
        { filterName: 'StartDate', value: emsDateTime(date, '00:00'), displayValue: null, filterType: 3 },
        { filterName: 'EndDate', value: emsEndOfDay(date), filterType: 3, displayValue: null },
        { filterName: 'TimeZone', value: cfg.timeZoneId, displayValue: cfg.timeZoneName, filterType: 2 },
      ],
    },
  });
}

/**
 * Read a room's availability for the window.
 *
 * The useful field is `DaysAvailable`: it comes back 0 for a slot that is
 * already taken (verified against a room with a confirmed booking) and
 * positive when the room is free. Checking this before committing avoids
 * burning time on a room another club just claimed.
 */
export function isRoomFree(availabilityPayload, roomId) {
  const list = availabilityPayload?.Availability || [];
  const row = list.find((a) => a.RoomId === roomId);
  if (!row) return false;
  return (row.DaysAvailable ?? 0) > 0;
}

/** Is a specific room actually free? */
export async function checkAvailability(page, cfg, { date, start, end, roomId }) {
  return callApiWithRetry(page, 'GetAvailabilityList', {
    searchData: buildSearchData(cfg, { date, start, end }),
    filterData: {
      filters: [
        { filterName: 'Locations', value: '-1', displayValue: '(all)', filterType: 8 },
        { filterName: 'RoomTypes', value: '-1', displayValue: '(all)', filterType: 7 },
        { filterName: 'RoomId', value: roomId, displayValue: null, filterType: 0 },
      ],
    },
    includeFloorMaps: false,
    existingReservationId: -1,
  });
}

/**
 * Reserve the slot in the cart — the step that actually claims the room.
 *
 * The recorded session sent setupTypeId 0 here while SaveReservation used 4
 * ("Conference Style", per the booking confirmation). EMS resolves the real
 * setup at save time, so 0 is correct for this call — it means "unspecified",
 * not "no setup".
 */
export async function addToCart(page, cfg, { date, start, end, roomId, attendance = 1 }) {
  const searchData = buildSearchData(cfg, { date, start, end, pageMode: 'InitialRequest' });
  searchData.DatesGmt = [emsDateTime(date, '00:00')];
  return callApiWithRetry(page, 'AddToCartCheck', {
    roomId,
    attendance,
    setupTypeId: 0,
    searchData,
  });
}

/**
 * Commit the reservation.
 *
 * GMT offset is taken from the recorded session rather than computed: EMS
 * reported TimeZoneId 69 ("Mountain Time") while producing a UTC-7 offset,
 * so trusting its own arithmetic is safer than guessing.
 */
export async function saveReservation(page, cfg, { date, start, end, roomId, eventName, phone }) {
  const offsetH = cfg.gmtOffsetHours;
  const shift = (t) => {
    const [hh, mm] = t.split(':').map(Number);
    const d = new Date(Date.UTC(2000, 0, 1, hh + offsetH, mm));
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  };

  // EMS requires these five top-level fields even when nothing recurs and no
  // services are ordered. Omitting any of them returns HTTP 500 with only
  // "There was an error processing the request."
  const [yy, mm, dd] = date.split('-').map(Number);
  const recurrenceEnd = new Date(Date.UTC(yy, mm - 1, dd, offsetH % 24, 0, 0)).toISOString();

  return callApi(page, 'SaveReservation', {
    reservationId: -1,
    bookingId: -1,
    templateId: cfg.templateId,
    pageMode: 'InitialRequest',
    files: [],
    udfs: [],
    serviceOrders: [],
    // Minutes west of GMT, negative — -420 for Pacific. EMS sends this
    // alongside TimeZoneId and rejects the save without it.
    tzMinuteBias: -offsetH * 60,
    recurrences: {
      Recurrences: [],
      RandomDates: [],
      EndDate: recurrenceEnd,
      DateType: 'enddate',
      DailyCount: 1,
      DailyType: 'everydays',
      DateCount: 1,
      WeeklyCount: 1,
      WeeklyDays: [],
      MonthlyType: 'everymonths',
      MonthlyDay: dd,
      MonthlyCount: 1,
      MonthlyWeek: '1',
      MonthlyWeekDay: '0',
      MonthlyWeekDayCount: 1,
      IsoStartOfWeek: 7,
    },
    cartBookings: [
      {
        RoomId: roomId,
        Date: emsDateTime(date, '00:00'),
        Start: emsDateTime(date, start),
        End: emsDateTime(date, end),
        TimeZoneId: String(cfg.timeZoneId),
        SetupCount: 1,
        SetupTypeId: cfg.setupTypeId,
        RoomType: 1,
        RecordType: 1,
        TempRoomDescription: '',
        IsHost: false,
        GmtStart: emsDateTime(date, shift(start)),
        GmtEnd: emsDateTime(date, shift(end)),
      },
    ],
    reservationDetails: {
      EventName: eventName,
      EventTypeId: cfg.eventTypeId,
      GroupId: cfg.groupId,
      FirstContactId: -1,
      FirstContactName: cfg.contactName,
      FirstPhoneOne: phone,
      FirstPhoneTwo: '',
      FirstEmail: cfg.contactEmail,
      SecondContactId: -1,
      SecondContactName: '(none)',
      SecondContactPhoneOne: '',
      SecondContactPhoneTwo: '',
      SecondContactEmail: '',
      BillingReference: '',
      PoNumber: '',
      SendInvitation: false,
      AddConferencing: false,
      ConferencingSolution: '',
      TimezoneId: cfg.timeZoneId,
      PamMessage: '',
      PamPrivate: false,
      PamReminderMinutes: -1,
      PamShowTimeAs: 'BUSY',
      PamSubject: eventName,
      Attendees: [],
    },
  });
}
