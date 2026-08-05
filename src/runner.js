/**
 * Queue runner.
 *
 * Watches queue.json and fires each job when its booking window opens. Rooms
 * for a date are released at 00:00 PT about 30 days ahead, so most jobs sit
 * idle for weeks and then all become due at the same midnight.
 *
 * Runs inside the dashboard server; no separate process to babysit.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Q from './queue.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** How early to launch so the browser is warm when the window opens. */
const PREWARM_MS = 90_000;

/**
 * Run one job to completion.
 *
 * Delegates to book.js rather than reimplementing the API flow, so the queue
 * and the CLI can never drift apart. Returns { ok, reservationId, lines }.
 */
export function runJob(job, { onLine = () => {}, fireAt = null } = {}) {
  return new Promise((resolve) => {
    const args = [
      'src/book.js',
      '--date', job.date,
      '--start', job.start,
      '--end', job.end,
      '--event', job.eventName,
      '--phone', job.phone,
      '--user', job.user || 'default',
    ];
    // Ordered preference list; book.js walks it and reloads between attempts
    // because EMS only holds one room in the cart at a time.
    if (job.rooms?.length) args.push('--room', job.rooms.join(', '));
    if (job.dryRun) args.push('--dry-run');
    // Let book.js do the precise wait so firing is millisecond-accurate.
    if (fireAt) args.push('--at', fireAt);

    const proc = spawn('node', args, {
      cwd: ROOT,
      env: { ...process.env, FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const lines = [];
    const push = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (!line.trim()) continue;
        lines.push(line);
        onLine(line);
      }
    };
    proc.stdout.on('data', push);
    proc.stderr.on('data', push);

    proc.on('close', (code) => {
      const text = lines.join('\n');
      const m = /BOOKED\. Reservation (\d+)/.exec(text);
      const link = /Confirmation: (\S+)/.exec(text);
      resolve({
        ok: code === 0 && (!!m || job.dryRun),
        exitCode: code,
        reservationId: m ? Number(m[1]) : null,
        confirmationLink: link ? link[1] : null,
        lines,
      });
    });
  });
}

/**
 * Poll the queue and fire jobs as their windows open.
 *
 * Jobs run ONE AT A TIME even when several come due together: EMS keeps a
 * single cart per session, so two concurrent runs would fight over it and
 * likely lose both rooms.
 */
/**
 * How many browsers may run at once.
 *
 * A signed-in EMS session measures ~510MB RSS, so this is a memory limit, not
 * a speed dial: exceeding it gets the process OOM-killed at midnight, which
 * loses every booking rather than slowing them down. Leaves headroom for the
 * server itself on the configured VM.
 */
const MAX_CONCURRENT = Number(process.env.ROOMBOT_MAX_CONCURRENT) || 20;

export function startRunner({ onEvent = () => {}, maxConcurrent = MAX_CONCURRENT } = {}) {
  // One in-flight job per EMS account. Different accounts run concurrently —
  // each has its own login, profile directory and cart, so 20 people can all
  // fire at midnight. The same account must serialize: its two daily bookings
  // share one browser profile, and Chromium locks a profile to one process.
  const inFlight = new Set();
  let stopped = false;

  async function tick() {
    if (stopped) return;

    const q = Q.load();
    const now = new Date();

    // Anything whose window opens within the pre-warm horizon is claimed now,
    // so book.js can launch the browser and sign in before the clock strikes.
    const soon = q.jobs
      .filter((j) => j.status === Q.STATUS.QUEUED)
      .filter((j) => new Date(j.fireAt) - now <= PREWARM_MS)
      .sort((a, b) => new Date(a.fireAt) - new Date(b.fireAt));

    for (const candidate of soon) {
      if (inFlight.size >= maxConcurrent) break;
      const owner = candidate.user || 'default';
      if (inFlight.has(owner)) continue; // that account is already booking
      inFlight.add(owner);
      void runOne(candidate, owner);
    }
  }

  async function runOne(job, owner) {
    const q = Q.load();
    try {
      const fireAtDate = new Date(job.fireAt);
      // Pass the wall-clock time to book.js only if it is still ahead of us;
      // an overdue job should fire immediately rather than wait a full day.
      const hhmm =
        fireAtDate > new Date()
          ? `${String(fireAtDate.getHours()).padStart(2, '0')}:${String(
              fireAtDate.getMinutes()
            ).padStart(2, '0')}`
          : null;

      Q.updateJob(q, job.id, { status: Q.STATUS.RUNNING, startedAt: new Date().toISOString() });
      Q.save(q);
      onEvent({ type: 'job-start', job });

      const result = await runJob(job, {
        fireAt: hhmm,
        onLine: (line) => onEvent({ type: 'job-line', jobId: job.id, line }),
      });

      // Reload: the queue may have changed while this job ran.
      const q2 = Q.load();
      Q.updateJob(q2, job.id, {
        status: result.ok ? Q.STATUS.BOOKED : Q.STATUS.FAILED,
        finishedAt: new Date().toISOString(),
        result: {
          reservationId: result.reservationId,
          confirmationLink: result.confirmationLink,
          exitCode: result.exitCode,
          tail: result.lines.slice(-8),
        },
      });
      Q.save(q2);
      onEvent({ type: 'job-done', jobId: job.id, result });
    } catch (err) {
      const q3 = Q.load();
      Q.updateJob(q3, job.id, {
        status: Q.STATUS.FAILED,
        finishedAt: new Date().toISOString(),
        result: { error: err.message },
      });
      Q.save(q3);
      onEvent({ type: 'job-error', jobId: job.id, error: err.message });
    } finally {
      inFlight.delete(owner);
    }
  }

  const timer = setInterval(tick, 5000);
  tick();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    isRunning: () => inFlight.size > 0,
    activeUsers: () => [...inFlight],
  };
}
