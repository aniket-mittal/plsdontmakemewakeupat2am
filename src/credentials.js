/**
 * Credential storage via the macOS Keychain.
 *
 * The EMS-direct sign-in form does not go through Duo, so a scheduled run can
 * re-establish its own session at midnight. That requires a stored password —
 * but NOT in a file next to the code, where a stray `git add` or a synced
 * folder would leak it.
 *
 * These helpers shell out to `security`, so the secret lives in the login
 * keychain, encrypted at rest and unlocked only for your user account. This
 * file never writes a password to disk itself.
 *
 * Store one with:  npm run creds
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { load as loadUsers, passwordFor, hasMasterKey } from './users.js';

const exec = promisify(execFile);
const SERVICE = 'haas-ems-room-bot';

/** Save (or replace) the password for an EMS username. */
export async function setPassword(username, password) {
  if (process.platform !== 'darwin') {
    throw new Error('Keychain storage is macOS-only. On other systems, use EMS_PASSWORD in the env.');
  }
  // -U updates in place if the item already exists.
  await exec('security', [
    'add-generic-password',
    '-s', SERVICE,
    '-a', username,
    '-w', password,
    '-U',
  ]);
}

/**
 * Look up a stored password.
 * Returns null when nothing is stored, rather than throwing, so callers can
 * fall back to an interactive login.
 */
export async function getPassword(username) {
  // An env var wins, for CI or non-macOS hosts.
  if (process.env.EMS_PASSWORD) return process.env.EMS_PASSWORD;

  // Multi-user store next: with several people registered, each password lives
  // encrypted in users.json rather than in one machine's Keychain.
  if (hasMasterKey()) {
    const fromStore = passwordFor(loadUsers(), username);
    if (fromStore) return fromStore;
  }

  if (process.platform !== 'darwin') return null;

  try {
    const { stdout } = await exec('security', [
      'find-generic-password',
      '-s', SERVICE,
      '-a', username,
      '-w',
    ]);
    return stdout.replace(/\n$/, '') || null;
  } catch {
    return null; // not found, or the user denied keychain access
  }
}

/** Remove a stored password. */
export async function deletePassword(username) {
  if (process.platform !== 'darwin') return;
  await exec('security', ['delete-generic-password', '-s', SERVICE, '-a', username]).catch(() => {});
}
