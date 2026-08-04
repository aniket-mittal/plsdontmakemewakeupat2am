/**
 * Multi-user credential store.
 *
 * The Keychain only works for the one macOS account running the process, so it
 * cannot serve a club of 20 people or survive being hosted. This stores each
 * user's EMS password encrypted at rest with AES-256-GCM under a single master
 * key held in the environment.
 *
 * THREAT MODEL — be honest with the people whose passwords these are:
 *  - A stolen users.json alone is useless without ROOMBOT_MASTER_KEY.
 *  - Anyone with BOTH the file and the key can read every password.
 *  - The operator of the host can always read them. This is unavoidable for a
 *    bot that must log in as each user while they sleep.
 *  - EMS-direct passwords only reach room booking, not CalNet identity.
 *
 * Generate a key once:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 * then export ROOMBOT_MASTER_KEY=<that value>.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Mutable state lives in ROOMBOT_DATA when set (a mounted volume in Docker),
// so a redeploy does not wipe registered people.
const DATA = process.env.ROOMBOT_DATA || ROOT;
export const USERS_PATH = path.join(DATA, 'users.json');

const ALGO = 'aes-256-gcm';

/* ---------- allowlist ---------- */

// Kept beside the code so membership is reviewable in git, but read at call
// time rather than import time so an edit takes effect without a restart.
// Falls back to the repo copy when ROOMBOT_DATA points at a volume.
const ALLOWLIST_PATHS = [path.join(DATA, 'allowlist.txt'), path.join(ROOT, 'allowlist.txt')];

/**
 * The CalNet username part of an address.
 *
 * Members type either "jane_doe" or "jane_doe@berkeley.edu" and existing
 * accounts are stored inconsistently (aniket_mittal bare, aaron_agarwal with
 * the domain), so both forms must collapse to the same key.
 */
export function calnetId(emsUsername) {
  return String(emsUsername || '').trim().toLowerCase().split('@')[0];
}

/** Allowed CalNet ids, or null when no allowlist file exists (open sign-up). */
export function loadAllowlist() {
  for (const p of ALLOWLIST_PATHS) {
    let raw;
    try {
      raw = fs.readFileSync(p, 'utf8');
    } catch {
      continue;
    }
    const ids = raw
      .split('\n')
      .map((l) => l.replace(/#.*$/, '').trim())
      .filter(Boolean)
      .map(calnetId);
    return new Set(ids);
  }
  return null;
}

/**
 * May this person sign in?
 *
 * An absent or empty allowlist means "no restriction" rather than "nobody" —
 * a missing file must not lock the whole club out at midnight.
 */
export function isAllowed(emsUsername) {
  const allow = loadAllowlist();
  if (!allow || allow.size === 0) return true;
  return allow.has(calnetId(emsUsername));
}

function masterKey() {
  const raw = process.env.ROOMBOT_MASTER_KEY;
  if (!raw) {
    throw new Error(
      'ROOMBOT_MASTER_KEY is not set. Generate one with:\n' +
        '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"\n' +
        'then export it before starting the dashboard.'
    );
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error('ROOMBOT_MASTER_KEY must decode to exactly 32 bytes (base64 of 32 random bytes).');
  }
  return key;
}

/** True when a master key is configured — lets the UI ask for setup first. */
export function hasMasterKey() {
  try {
    masterKey();
    return true;
  } catch {
    return false;
  }
}

export function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, masterKey(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  // Store iv + auth tag alongside the ciphertext; none of them are secret.
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: enc.toString('base64'),
  };
}

export function decrypt(blob) {
  const decipher = crypto.createDecipheriv(ALGO, masterKey(), Buffer.from(blob.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(blob.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function emptyStore() {
  return { users: [] };
}

export function load() {
  if (!fs.existsSync(USERS_PATH)) return emptyStore();
  try {
    const s = JSON.parse(fs.readFileSync(USERS_PATH, 'utf8'));
    return { users: s.users || [] };
  } catch {
    return emptyStore();
  }
}

export function save(store) {
  fs.writeFileSync(USERS_PATH, JSON.stringify(store, null, 2), { mode: 0o600 });
  return store;
}

/** A profile directory name that is safe on disk and unique per user. */
export function profileNameFor(emsUsername) {
  return String(emsUsername).replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
}

/**
 * Per-person access token.
 *
 * Twenty people sharing one password would mean any member could read the
 * whole roster, delete other people's accounts, and book as someone else.
 * Each person instead gets their own unguessable link; the token identifies
 * them and scopes what they can see.
 *
 * Derived from the master key so tokens survive a restart without being
 * stored in a second place — and so a rotated master key invalidates them all.
 */
export function tokenFor(emsUsername) {
  return crypto
    .createHmac('sha256', masterKey())
    .update(`token:${emsUsername}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * A short-lived claim that someone is waiting on a username's password check.
 *
 * Deliberately NOT a session token: it proves only "this browser just posted
 * these credentials", and /api/me exchanges it for a real cookie once — and
 * only once — verification succeeds. Ten minutes is far longer than the ~5s
 * check and short enough that a leaked value is worthless.
 */
const PENDING_WINDOW_MS = 10 * 60 * 1000;

export function pendingTokenFor(emsUsername, now = Date.now()) {
  const slot = Math.floor(now / PENDING_WINDOW_MS);
  const mac = crypto
    .createHmac('sha256', masterKey())
    .update(`pending:${emsUsername}:${slot}`)
    .digest('hex')
    .slice(0, 32);
  return `${slot}.${mac}`;
}

/** The username a pending claim refers to, or null. */
export function userForPendingToken(store, token, now = Date.now()) {
  if (!token) return null;
  const [slotRaw, mac] = String(token).split('.');
  const slot = Number(slotRaw);
  if (!Number.isFinite(slot) || !mac) return null;
  // Accept the current slot and the previous one so a check straddling a
  // boundary does not spuriously fail.
  const current = Math.floor(now / PENDING_WINDOW_MS);
  if (slot !== current && slot !== current - 1) return null;

  const given = Buffer.from(String(token));
  for (const u of store.users) {
    const expected = Buffer.from(pendingTokenFor(u.emsUsername, slot * PENDING_WINDOW_MS));
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return u;
  }
  return null;
}

/** Which person a token belongs to, or null. Constant-time per candidate. */
export function userForToken(store, token) {
  if (!token) return null;
  const given = Buffer.from(String(token));
  for (const u of store.users) {
    const expected = Buffer.from(tokenFor(u.emsUsername));
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return u;
  }
  return null;
}

/** True when this person may manage other people (first registrant = admin). */
export function isAdmin(store, user) {
  if (!user) return false;
  return store.users[0]?.emsUsername === user.emsUsername || user.admin === true;
}

/**
 * Add or update a person. The password is encrypted immediately and the
 * plaintext is never written anywhere.
 */
export function upsertUser(store, { emsUsername, password, displayName, phone, eventName }) {
  const errors = [];
  if (!emsUsername) errors.push('EMS username is required');
  if (!password) errors.push('EMS password is required');
  if (errors.length) return { ok: false, errors };

  const profile = profileNameFor(emsUsername);
  const existing = store.users.find((u) => u.emsUsername === emsUsername);

  const record = {
    emsUsername,
    profile,
    displayName: displayName || existing?.displayName || emsUsername,
    phone: phone || existing?.phone || '',
    eventName: eventName || existing?.eventName || '',
    secret: encrypt(password),
    // Per-user EMS constants, learned on first successful booking.
    config: existing?.config || null,
    addedAt: existing?.addedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastVerifiedAt: existing?.lastVerifiedAt || null,
    verified: existing?.verified ?? null,
  };

  if (existing) Object.assign(existing, record);
  else store.users.push(record);

  return { ok: true, user: record };
}

export function removeUser(store, emsUsername) {
  const i = store.users.findIndex((u) => u.emsUsername === emsUsername);
  if (i === -1) return false;
  store.users.splice(i, 1);
  return true;
}

export function getUser(store, emsUsername) {
  return store.users.find((u) => u.emsUsername === emsUsername) || null;
}

/** Decrypt one user's password. Kept separate so callers must be deliberate. */
export function passwordFor(store, emsUsername) {
  const u = getUser(store, emsUsername);
  if (!u?.secret) return null;
  try {
    return decrypt(u.secret);
  } catch {
    // Wrong master key, or the file was tampered with — GCM auth fails closed.
    return null;
  }
}

/** Everything the UI may see. Never includes secrets. */
export function publicView(store) {
  return store.users.map((u) => ({
    emsUsername: u.emsUsername,
    profile: u.profile,
    displayName: u.displayName,
    phone: u.phone,
    eventName: u.eventName,
    verified: u.verified,
    lastVerifiedAt: u.lastVerifiedAt,
    addedAt: u.addedAt,
  }));
}
