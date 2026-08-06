/**
 * Booking queue.
 *
 * Rooms for a date open at 00:00 PT one month ahead (Sept 5 opens Aug 5), and
 * several clubs race for them. A queue lets you line up bookings in advance, each with
 * backup rooms, and have the runner fire them the instant they open.
 *
 * Persisted to queue.json so a scheduled run survives restarts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.ROOMBOT_DATA || ROOT;
export const QUEUE_PATH = path.join(DATA, 'queue.json');

/** EMS allows this many reservations per user per calendar day. */
export const MAX_PER_DAY = 2;

/**
 * Longest single reservation Haas permits, in minutes.
 *
 * Verified against the live API on an otherwise empty date: a 60-minute window
 * reported 12/12 rooms free, while 90- and 120-minute windows reported 0/12 —
 * the request shape is refused, not the rooms.
 */
export const MAX_MINUTES = 60;

/** Minutes between two "HH:MM" times. */
export function minutesBetween(start, end) {
  const [sh, sm] = String(start).split(':').map(Number);
  const [eh, em] = String(end).split(':').map(Number);
  return eh * 60 + em - (sh * 60 + sm);
}

export const STATUS = {
  QUEUED: 'queued',
  RUNNING: 'running',
  BOOKED: 'booked',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  SKIPPED: 'skipped',
};

function emptyQueue() {
  return { jobs: [], nextId: 1 };
}

export function load() {
  if (!fs.existsSync(QUEUE_PATH)) return emptyQueue();
  try {
    const q = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
    return { jobs: q.jobs || [], nextId: q.nextId || 1 };
  } catch {
    return emptyQueue();
  }
}

export function save(q) {
  fs.writeFileSync(QUEUE_PATH, JSON.stringify(q, null, 2));
  return q;
}

/**
 * When does the booking window for `bookingDate` open?
 *
 * Haas releases a date at 00:00 PT one month ahead: a booking for Sept 5 opens
 * at midnight on Aug 5. Returns a Date in local time.
 */
export function windowOpensAt(bookingDate) {
  const [y, m, d] = bookingDate.split('-').map(Number);
  // Same day of the PREVIOUS MONTH, not a fixed 30 days: Sept 5 opens Aug 5.
  // Subtracting 30 days drifted whenever the previous month was 28, 29 or 31
  // days long, so a job could fire a day late and lose the room.
  const daysInPrevMonth = new Date(y, m - 1, 0).getDate();
  const open = new Date(y, m - 2, Math.min(d, daysInPrevMonth));
  open.setHours(0, 0, 0, 0);
  return open;
}

/**
 * How many jobs already target the same booking date and would count toward
 * the EMS 2/day cap. Cancelled and failed jobs do not consume quota.
 */
export function countForDate(jobs, bookingDate, { excludeId = null, user = null } = {}) {
  return jobs.filter(
    (j) =>
      j.id !== excludeId &&
      j.date === bookingDate &&
      // The cap is PER EMS ACCOUNT. Counting across users would block person B
      // just because person A queued that date.
      (user == null || (j.user || 'default') === user) &&
      [STATUS.QUEUED, STATUS.RUNNING, STATUS.BOOKED].includes(j.status)
  ).length;
}

/**
 * Validate and add a job.
 *
 * Enforces the 2/day cap here rather than at fire time: discovering the cap at
 * 00:00:00 means the slot is already gone, and EMS reports an exhausted quota
 * as DaysAvailable:0 — indistinguishable from "every room is taken".
 */
export function addJob(q, input) {
  const errors = [];
  const required = ['date', 'start', 'end', 'eventName', 'phone'];
  for (const f of required) {
    if (!input[f]) errors.push(`${f} is required`);
  }
  if (input.date && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    errors.push('date must be YYYY-MM-DD');
  }
  if (input.start && input.end && input.start >= input.end) {
    errors.push('end time must be after start time');
  }
  // Haas caps a single study-room reservation at one hour. Anything longer
  // comes back with EVERY room reporting zero availability, which reads
  // exactly like "the whole building is booked" — five people lost their
  // Sept 6 slots to this, told at 00:00 that they had lost a race they were
  // never in. Reject it here, while they can still fix it.
  if (input.start && input.end && input.start < input.end) {
    if (minutesBetween(input.start, input.end) > MAX_MINUTES) {
      errors.push(
        `Haas only allows ${MAX_MINUTES}-minute bookings. Add two back-to-back ` +
          `blocks instead (e.g. 2:00-3:00 and 3:00-4:00) — that works, and it is ` +
          `how the longer reservations on the schedule were made.`
      );
    }
  }

  const rooms = (Array.isArray(input.rooms) ? input.rooms : String(input.rooms || '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);

  const user = input.user || 'default';
  if (!errors.length) {
    const used = countForDate(q.jobs, input.date, { user });
    if (used >= MAX_PER_DAY) {
      errors.push(
        `${user} already has ${used} booking(s) queued or held for ${input.date}. ` +
          `EMS allows ${MAX_PER_DAY} per account per day.`
      );
    }
  }

  if (errors.length) return { ok: false, errors };

  // A date whose window has already opened fires immediately. Flag it so the
  // dashboard can say "runs now" rather than appearing to schedule something.
  const opensAt = windowOpensAt(input.date);
  const alreadyOpen = opensAt <= new Date();

  const job = {
    id: q.nextId++,
    status: STATUS.QUEUED,
    alreadyOpen,
    date: input.date,
    start: input.start,
    end: input.end,
    // Ordered preference; the runner walks these until one commits.
    rooms,
    eventName: input.eventName,
    phone: input.phone,
    user,
    // When to fire. Defaults to the moment this date's window opens.
    fireAt: input.fireAt || windowOpensAt(input.date).toISOString(),
    dryRun: !!input.dryRun,
    createdAt: new Date().toISOString(),
    attempts: [],
    result: null,
  };

  q.jobs.push(job);
  return { ok: true, job };
}

export function updateJob(q, id, patch) {
  const job = q.jobs.find((j) => j.id === id);
  if (!job) return null;
  Object.assign(job, patch);
  return job;
}

export function removeJob(q, id) {
  const i = q.jobs.findIndex((j) => j.id === id);
  if (i === -1) return false;
  q.jobs.splice(i, 1);
  return true;
}

/** Jobs that are due to run now (or overdue), oldest fireAt first. */
export function dueJobs(q, now = new Date()) {
  return q.jobs
    .filter((j) => j.status === STATUS.QUEUED && new Date(j.fireAt) <= now)
    .sort((a, b) => new Date(a.fireAt) - new Date(b.fireAt));
}

/** The next job that will fire, for a countdown display. */
export function nextJob(q, now = new Date()) {
  return q.jobs
    .filter((j) => j.status === STATUS.QUEUED && new Date(j.fireAt) > now)
    .sort((a, b) => new Date(a.fireAt) - new Date(b.fireAt))[0] || null;
}
