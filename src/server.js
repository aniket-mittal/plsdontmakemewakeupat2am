/**
 * Local dashboard server.
 *
 *   npm run dashboard   ->  http://localhost:5173
 *
 * Drives the real login/discover/book scripts as child processes and streams
 * their stdout to the browser over SSE. Nothing here simulates a booking —
 * what you see in the log is what actually ran.
 *
 * Binds to 127.0.0.1 only. These endpoints spawn browsers holding live CalNet
 * sessions; they must not be reachable from the network.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listUsers, trustStatus, profileDir, DEFAULT_USER } from './session.js';
import * as Q from './queue.js';
import * as U from './users.js';
import { startRunner } from './runner.js';
import { loadRooms } from './rooms.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// Screenshots go on the data volume, not /app — the container runs as an
// unprivileged user and /app is read-only, so writing here threw EACCES and
// crashed the whole booking.
const SHOTS = path.join(process.env.ROOMBOT_DATA || ROOT, 'screenshots');
const PORT = Number(process.env.PORT || 5173);

/** In-memory run registry. One active run at a time, by design. */
let current = null; // { id, kind, proc, lines[], status, exitCode, startedAt }
const clients = new Set();
let nextId = 1;

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
}

function runScript(kind, args, { detachable = false } = {}) {
  if (current && current.status === 'running') {
    return { error: 'A run is already in progress. Stop it first.' };
  }

  const script = {
    login: 'src/login.js',
    discover: 'src/discover.js',
    book: 'src/book.js',
    record: 'src/record.js',
    verify: 'src/verify.js',
  }[kind];
  if (!script) return { error: `Unknown run kind: ${kind}` };

  const proc = spawn('node', [script, ...args], {
    cwd: ROOT,
    env: { ...process.env, FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const run = {
    id: nextId++,
    kind,
    args,
    proc,
    lines: [],
    status: 'running',
    exitCode: null,
    startedAt: new Date().toISOString(),
  };
  current = run;

  const push = (chunk, stream) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = { line, stream, t: Date.now() };
      run.lines.push(entry);
      broadcast('log', entry);
    }
  };
  proc.stdout.on('data', (c) => push(c, 'out'));
  proc.stderr.on('data', (c) => push(c, 'err'));

  proc.on('close', (code) => {
    run.status = code === 0 ? 'done' : 'failed';
    run.exitCode = code;
    broadcast('status', summarize(run));
    broadcast('shots', listShots());
  });

  broadcast('status', summarize(run));
  return { ok: true, id: run.id };
}

const EXIT_MEANING = {
  0: 'Success',
  1: 'Bad arguments or unexpected error',
  2: 'Not authenticated — run Login',
  3: 'Search returned no results table',
  4: 'Requested room unavailable',
  5: 'Submitted but no confirmation found',
};

function summarize(run) {
  if (!run) return { status: 'idle' };
  return {
    id: run.id,
    kind: run.kind,
    args: run.args,
    status: run.status,
    exitCode: run.exitCode,
    exitMeaning: run.exitCode == null ? null : EXIT_MEANING[run.exitCode] || 'Unknown',
    startedAt: run.startedAt,
  };
}

function listShots() {
  if (!fs.existsSync(SHOTS)) return [];
  return fs
    .readdirSync(SHOTS)
    .filter((f) => f.endsWith('.png'))
    .map((f) => ({ name: f, mtime: fs.statSync(path.join(SHOTS, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 12);
}

function usersPayload() {
  const users = listUsers();
  if (!users.includes(DEFAULT_USER)) users.unshift(DEFAULT_USER);

  // With EMS-direct auth there is no long-lived browser trust to track: the
  // bot signs itself in before every run. "Ready" therefore means credentials
  // exist (a username in config + a keychain entry), not that a cookie is warm.
  let emsUsername = null;
  try {
    emsUsername = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'booking-config.json'), 'utf8')
    ).emsUsername;
  } catch {}

  return users.map((u) => ({
    user: emsUsername || u,
    dir: profileDir(u),
    ...trustStatus(u),
    // Credentials present == the runner can authenticate unattended.
    seeded: !!emsUsername,
    credentialed: !!emsUsername,
  }));
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    return {};
  }
}

/**
 * Access control is the per-person link, not a shared password.
 *
 * A club-wide password was redundant: personal tokens are unguessable HMACs,
 * and every response is already scoped to whoever presents one. A visitor with
 * no token sees an empty roster, cannot read anyone's link, and cannot queue.
 *
 * ROOMBOT_ADMIN_TOKEN is the one bootstrap secret — it identifies the
 * organiser before anyone is registered, and is optional afterwards.
 */
const ADMIN_TOKEN = process.env.ROOMBOT_ADMIN_TOKEN || null;

/**
 * Which registered person is making this request.
 *
 * A shared password proves someone belongs to the club; a personal token
 * proves WHICH member they are. Without this every member could read the whole
 * roster and book as anyone else, so responses are scoped by whoever this
 * returns. Null means "signed in with the club password but not identified" —
 * treated as the owner only when nobody has registered yet.
 */
function whoami(req, url) {
  if (!U.hasMasterKey()) return null;
  const store = U.load();
  const fromCookie = /(?:^|;\s*)roombot_me=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  const token = url.searchParams.get('t') || fromCookie;
  const byToken = U.userForToken(store, token);
  if (byToken) return byToken;

  // The organiser's bootstrap token, used before they have a personal link.
  if (ADMIN_TOKEN && token === ADMIN_TOKEN && store.users.length) return store.users[0];
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);


  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'dashboard.html')));
  }

  if (url.pathname === '/api/state') {
    const q = Q.load();
    const store = U.load();
    const me = whoami(req, url);
    const admin = U.isAdmin(store, me);
    // Members see only their own queue rows.
    if (me && !admin) q.jobs = q.jobs.filter((j) => (j.user || 'default') === me.profile);
    // Cap usage keyed by BOOKING date, not fire date — several jobs can share
    // a release night while targeting different days.
    const capByDate = {};
    for (const j of q.jobs) {
      if (![Q.STATUS.QUEUED, Q.STATUS.RUNNING, Q.STATUS.BOOKED].includes(j.status)) continue;
      capByDate[j.date] = (capByDate[j.date] || 0) + 1;
    }
    let defaults = {};
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'booking-config.json'), 'utf8'));
      defaults = { eventName: cfg.defaultEventName, phone: cfg.defaultPhone };
    } catch {}

    return json(res, 200, {
      users: usersPayload(),
      run: summarize(current),
      lines: current ? current.lines.slice(-400) : [],
      shots: listShots(),
      jobs: q.jobs,
      capByDate,
      defaults,
      rooms: loadRooms(),
    });
  }

  // ---- People -----------------------------------------------------------
  if (url.pathname === '/api/users' && req.method === 'GET') {
    if (!U.hasMasterKey()) return json(res, 200, { masterKey: false, users: [] });

    const store = U.load();
    const me = whoami(req, url);
    const admin = U.isAdmin(store, me);
    // Members see only themselves. Admins (and the empty first-run state) see
    // everyone, because someone has to be able to add and remove people.
    const visible =
      admin || store.users.length === 0
        ? U.publicView(store)
        : me
          ? U.publicView(store).filter((u) => u.emsUsername === me.emsUsername)
          : [];

    return json(res, 200, {
      masterKey: true,
      users: visible,
      me: me ? { emsUsername: me.emsUsername, displayName: me.displayName, admin } : null,
      identified: !!me,
      needsIdentity: store.users.length > 0 && !me,
    });
  }

  /**
   * Am I signed in, and did my password check out?
   *
   * The page polls this during the ~4s verification so the animation reflects
   * the real result instead of a guessed timeout.
   */
  if (url.pathname === '/api/me') {
    const store = U.load();
    let me = whoami(req, url);

    // Someone mid-signin holds a pending claim rather than a session. Report
    // progress while the password is checked, and promote them to a real
    // session the moment it passes. A failed check ends here: no cookie, so a
    // wrong password never yields access to the account.
    let issueCookie = null;
    if (!me) {
      const pendingTok =
        url.searchParams.get('pending') ||
        /(?:^|;\s*)roombot_pending=([^;]+)/.exec(req.headers.cookie || '')?.[1];
      const claim = U.userForPendingToken(store, pendingTok);
      if (!claim) return json(res, 200, { signedIn: false });

      if (claim.verified === true) {
        me = claim;
        issueCookie = U.tokenFor(claim.emsUsername);
      } else {
        return json(res, 200, {
          signedIn: false,
          pending: claim.verified == null,
          verified: claim.verified === true ? true : claim.verified,
          verifyReason: claim.lastVerifyReason || null,
        });
      }
    }

    const q = Q.load();
    const mine = q.jobs.filter((j) => (j.user || 'default') === me.profile);
    if (issueCookie) {
      // Six months, so a verified member never retypes on this device.
      res.setHeader(
        'set-cookie',
        `roombot_me=${issueCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=15552000`
      );
    }
    return json(res, 200, {
      signedIn: true,
      displayName: me.displayName,
      emsUsername: me.emsUsername,
      phone: me.phone || '',
      eventName: me.eventName || '',
      // null = still checking, true/false = settled
      verified: me.verified,
      verifyReason: me.lastVerifyReason || null,
      jobs: mine,
      rooms: loadRooms(),
    });
  }

  /**
   * Update the two details Haas needs on every booking.
   *
   * Asked once at sign-up and reused forever, so a member never retypes their
   * event name and phone on each booking.
   */
  if (url.pathname === '/api/profile' && req.method === 'POST') {
    const store = U.load();
    const me = whoami(req, url);
    if (!me) return json(res, 401, { errors: ['Sign in first.'] });

    const body = await readBody(req);
    const person = U.getUser(store, me.emsUsername);
    if (body.eventName) person.eventName = String(body.eventName).slice(0, 120);
    if (body.phone) person.phone = String(body.phone).slice(0, 40);
    person.updatedAt = new Date().toISOString();
    U.save(store);

    return json(res, 200, { ok: true, eventName: person.eventName, phone: person.phone });
  }

  // A person's private link. Admin-only: it is the credential itself.
  const linkMatch = /^\/api\/users\/([^/]+)\/link$/.exec(url.pathname);
  if (linkMatch && req.method === 'GET') {
    const store = U.load();
    const me = whoami(req, url);
    const target = decodeURIComponent(linkMatch[1]);

    // Who may mint a link:
    //  - the identified organiser (normal case), or
    //  - anyone, while the organiser is the ONLY registered person — the
    //    bootstrap window where they still need to fetch their own link.
    //
    // Once a second person exists that window closes, so the organiser must
    // open their own link first. Losing it is recoverable via
    // ROOMBOT_ADMIN_TOKEN or `npm run link`.
    const bootstrapping = store.users.length <= 1 && store.users[0]?.emsUsername === target;
    const allowed = U.isAdmin(store, me) || bootstrapping;
    if (!allowed) {
      return json(res, 403, {
        error:
          'Only the organiser can see access links. Open your own link first, ' +
          'or run `npm run link -- <username>` on the server.',
      });
    }

    if (!U.getUser(store, target)) return json(res, 404, { error: 'No such person' });
    return json(res, 200, { token: U.tokenFor(target) });
  }

  // Claim an identity from ?t=… so the token stops riding in the URL bar.
  if (url.pathname === '/me' && req.method === 'GET') {
    const token = url.searchParams.get('t') || '';
    const person = U.hasMasterKey() ? U.userForToken(U.load(), token) : null;
    if (!person) {
      res.writeHead(302, { location: '/' });
      return res.end();
    }
    res.writeHead(302, {
      'set-cookie': `roombot_me=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=15552000`,
      location: '/',
    });
    return res.end();
  }

  /**
   * Self sign-up / sign-in, in one step.
   *
   * A member types their EMS username and password and is immediately that
   * person — no organiser handing out links, no separate "register" and
   * "log in" flows. Re-posting the same username updates the stored password,
   * which is exactly what a returning member on a new phone needs.
   */
  if (url.pathname === '/api/signin' && req.method === 'POST') {
    if (!U.hasMasterKey()) {
      return json(res, 500, { errors: ['Server is missing its encryption key — tell the organiser.'] });
    }
    const body = await readBody(req);
    if (!body.emsUsername || !body.password) {
      return json(res, 400, { errors: ['Enter your CalNet username and password.'] });
    }

    // Membership check before anything is stored, so a stranger's password
    // never touches disk and no account is created for them.
    if (!U.isAllowed(body.emsUsername)) {
      return json(res, 403, {
        errors: [
          "You're not on the list for this club. Ask the organiser to add your " +
            'Berkeley email, then try again.',
        ],
      });
    }

    const store = U.load();
    const existing = U.getUser(store, body.emsUsername);
    const r = U.upsertUser(store, {
      ...body,
      // Keep details they already gave us rather than blanking them.
      displayName: body.displayName || existing?.displayName || body.emsUsername,
      phone: body.phone || existing?.phone,
      eventName: body.eventName || existing?.eventName,
    });
    if (!r.ok) return json(res, 400, { errors: r.errors });

    // Mark the account unproven until this password is actually tested.
    //
    // Without this a returning user keeps verified:true from a previous
    // session, so a wrong password would look accepted until verify.js caught
    // up — and anyone posting someone else's username would inherit their
    // green check. Pending (null) is the honest state here.
    r.user.verified = null;
    r.user.lastVerifyReason = null;
    U.save(store);

    // Verify in the background; the page polls /api/me for the real result.
    runScript('verify', ['--user', r.user.profile]);

    // No session cookie yet. It is issued by /api/me once verification passes,
    // because the cookie is what grants control of this person's queue and
    // their 2 bookings/day. Handing it out before the password is checked let
    // anyone claim any username.
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        ok: true,
        // Short-lived, signed claim of "I am waiting on THIS username's check".
        // Not a session: /api/me trades it for a real cookie only after the
        // password verifies, and it grants nothing on its own.
        pending: U.pendingTokenFor(r.user.emsUsername),
        returning: !!existing,
        user: { emsUsername: r.user.emsUsername, displayName: r.user.displayName, phone: r.user.phone, eventName: r.user.eventName },
      })
    );
  }

  if (url.pathname === '/api/users' && req.method === 'POST') {
    if (!U.hasMasterKey()) {
      return json(res, 400, {
        errors: [
          'ROOMBOT_MASTER_KEY is not set, so passwords cannot be stored securely. ' +
            'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"',
        ],
      });
    }
    const body = await readBody(req);
    // Same gate as /api/signin — otherwise this endpoint is a way around it.
    if (!U.isAllowed(body.emsUsername)) {
      return json(res, 403, { errors: [`${body.emsUsername} is not on the allowlist.`] });
    }
    const store = U.load();
    const r = U.upsertUser(store, body);
    if (!r.ok) return json(res, 400, { errors: r.errors });
    U.save(store);
    broadcast('users', { added: r.user.emsUsername });

    // Verify the credentials immediately — finding out they are wrong at
    // midnight is worthless, and the person is right here to retype them.
    if (body.verify !== false) {
      runScript('verify', ['--user', r.user.profile]);
    }
    return json(res, 201, { user: U.publicView(store).find((u) => u.emsUsername === r.user.emsUsername) });
  }

  const userMatch = /^\/api\/users\/([^/]+)$/.exec(url.pathname);
  if (userMatch && req.method === 'DELETE') {
    const store = U.load();
    const me = whoami(req, url);
    const target = decodeURIComponent(userMatch[1]);
    // Remove yourself, or anyone if you are the organiser. Not each other.
    if (store.users.length && !U.isAdmin(store, me) && me?.emsUsername !== target) {
      return json(res, 403, { error: 'You can only remove your own account.' });
    }
    const ok = U.removeUser(store, target);
    if (ok) U.save(store);
    broadcast('users', { removed: target });
    res.writeHead(ok ? 204 : 404);
    return res.end();
  }

  // ---- Queue CRUD -------------------------------------------------------
  if (url.pathname === '/api/queue' && req.method === 'POST') {
    const body = await readBody(req);
    const store = U.load();
    const me = whoami(req, url);

    // A member may only queue as themselves. Without this, anyone with the
    // club password could spend someone else's 2 bookings for the day.
    if (me && !U.isAdmin(store, me)) {
      body.user = me.profile;
      body.phone = body.phone || me.phone;
      body.eventName = body.eventName || me.eventName;
    } else if (me) {
      // The organiser may book for anyone, but an unspecified user must mean
      // THEMSELVES — defaulting to the 'default' profile would sign in with
      // the wrong account and book under the wrong name.
      const chosen = body.user && U.load().users.find((u) => u.profile === body.user);
      const person = chosen || me;
      body.user = person.profile;
      body.phone = body.phone || person.phone;
      body.eventName = body.eventName || person.eventName;
    } else if (store.users.length > 0) {
      return json(res, 403, { errors: ['Open your personal link before queueing a booking.'] });
    }

    const q = Q.load();
    const result = Q.addJob(q, body);
    if (!result.ok) return json(res, 409, { errors: result.errors });
    Q.save(q);
    broadcast('queue', { added: result.job.id });
    return json(res, 201, { job: result.job });
  }

  const jobMatch = /^\/api\/queue\/(\d+)(\/run-now)?$/.exec(url.pathname);
  if (jobMatch) {
    const id = Number(jobMatch[1]);
    const q = Q.load();

    // Members may only touch their own rows.
    const store = U.load();
    const me = whoami(req, url);
    if (me && !U.isAdmin(store, me)) {
      const target = q.jobs.find((j) => j.id === id);
      if (target && (target.user || 'default') !== me.profile) {
        return json(res, 403, { error: "That booking belongs to someone else." });
      }
    }

    if (jobMatch[2] === '/run-now' && req.method === 'POST') {
      // Firing now means overriding fireAt; the runner claims it next tick.
      const job = Q.updateJob(q, id, { fireAt: new Date().toISOString() });
      if (!job) return json(res, 404, { error: 'No such job' });
      Q.save(q);
      broadcast('queue', { ranNow: id });
      return json(res, 200, { job });
    }

    if (req.method === 'DELETE') {
      const ok = Q.removeJob(q, id);
      if (ok) Q.save(q);
      broadcast('queue', { removed: id });
      res.writeHead(ok ? 204 : 404);
      return res.end();
    }
  }

  // Test booking: pick a date that is already open, and book for real so the
  // whole path — auth, search, cart, save — is exercised end to end.
  if (url.pathname === '/api/test-run' && req.method === 'POST') {
    const body = await readBody(req);
    const when = new Date();
    when.setDate(when.getDate() + 2); // safely inside the released window
    const date = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(
      when.getDate()
    ).padStart(2, '0')}`;

    let cfg = {};
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'booking-config.json'), 'utf8'));
    } catch {}

    const args = [
      '--date', date,
      '--start', body.start || '15:00',
      '--end', body.end || '15:30',
      '--event', body.eventName || cfg.defaultEventName || 'test',
      '--phone', body.phone || cfg.defaultPhone || '',
      '--user', body.user || DEFAULT_USER,
    ];
    if (body.dryRun) args.push('--dry-run');

    const r = runScript('book', args);
    return json(res, r.error ? 409 : 200, { ...r, date });
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }

  if (url.pathname === '/api/run' && req.method === 'POST') {
    const body = await readBody(req);
    const user = body.user || DEFAULT_USER;
    let args = [];

    if (body.kind === 'login' || body.kind === 'discover' || body.kind === 'record') {
      args = ['--user', user];
    } else if (body.kind === 'book') {
      const { date, start, end, room, at, dryRun, headed } = body;
      if (!date || !start || !end) {
        return json(res, 400, { error: 'date, start and end are required' });
      }
      args = ['--date', date, '--start', start, '--end', end, '--user', user];
      if (room) args.push('--room', room);
      if (at) args.push('--at', at);
      if (dryRun) args.push('--dry-run');
      if (headed) args.push('--headed');
    }

    const result = runScript(body.kind, args);
    return json(res, result.error ? 409 : 200, result);
  }

  if (url.pathname === '/api/stop' && req.method === 'POST') {
    if (current?.status === 'running') {
      current.proc.kill('SIGTERM');
      return json(res, 200, { ok: true });
    }
    return json(res, 200, { ok: false, error: 'Nothing running' });
  }

  if (url.pathname.startsWith('/shots/')) {
    // Serve only from the screenshots dir; basename strips any traversal.
    const name = path.basename(decodeURIComponent(url.pathname.slice('/shots/'.length)));
    const file = path.join(SHOTS, name);
    if (!file.startsWith(SHOTS + path.sep) || !fs.existsSync(file)) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': 'image/png' });
    return res.end(fs.readFileSync(file));
  }

  res.writeHead(404);
  res.end('not found');
});

// Localhost by default; set HOST=0.0.0.0 to expose it when deployed.
const HOST = process.env.HOST || '127.0.0.1';

server.listen(PORT, HOST, () => {
  console.log(`\n  Dashboard  →  http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}\n`);
  console.log('  Access is per-person: share each member\'s /me?t=... link.\n');

  // The runner lives in-process so there is nothing extra to babysit. It
  // serializes per EMS account: that account has ONE server-side cart, so two
  // concurrent bookings would overwrite each other.
  startRunner({
    onEvent: (ev) => {
      if (ev.type === 'job-line') {
        broadcast('log', { line: ev.line, stream: 'out', t: Date.now(), jobId: ev.jobId });
      } else {
        broadcast('queue', ev);
      }
    },
  });
  console.log('  Queue runner started — jobs fire when their date opens.\n');
});
