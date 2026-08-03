/**
 * Store EMS credentials in the macOS Keychain.
 *
 *   npm run creds
 *
 * Prompts in the terminal with the password hidden, then hands it to the
 * system keychain. Nothing is written to disk by this project, and the
 * password is not echoed or logged.
 *
 * This is the EMS-direct password (the "Sign In" form on the EMS site), not
 * your CalNet passphrase.
 */
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setPassword, getPassword } from './credentials.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CFG = path.join(ROOT, 'booking-config.json');

/**
 * ONE readline interface for the whole run.
 *
 * Creating a second interface after closing the first hangs the process:
 * rl.close() pauses stdin, and a freshly created interface never receives
 * input. So this is created once and closed exactly once, at the end.
 */
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const ask = (q) => new Promise((resolve) => rl.question(q, (a) => resolve(a.trim())));

/**
 * Prompt without echoing what is typed. readline has no hidden mode, so
 * intercept the internal write that would echo each character.
 */
function askHidden(q) {
  // Piped/non-TTY input has nothing to hide and no cursor to manage, so read
  // it plainly — muting there can wedge the stream.
  if (!process.stdin.isTTY) return ask(q);

  return new Promise((resolve) => {
    const origWrite = rl._writeToOutput?.bind(rl);
    let muted = false;

    rl._writeToOutput = (str) => {
      if (!muted) return origWrite?.(str);
      // Redraw the prompt itself, swallow the typed characters.
      if (str.includes(q)) origWrite?.(q);
    };

    rl.question(q, (a) => {
      muted = false;
      rl._writeToOutput = origWrite;
      process.stdout.write('\n');
      resolve(a.trim());
    });
    muted = true;
  });
}

function fail(msg) {
  console.error(`\n${msg}\n`);
  rl.close();
  process.exit(1);
}

if (process.platform !== 'darwin') {
  fail('Keychain storage is macOS-only. Set EMS_PASSWORD in the environment instead.');
}

console.log(`
Store your EMS sign-in for unattended booking.

This is the EMS "Sign In" form — the one that does NOT go through Duo.
The password goes into your macOS login keychain, not into this project.
`);

const username = await ask('EMS username: ');
if (!username) fail('No username given.');

const password = await askHidden('EMS password (hidden): ');
if (!password) fail('No password given.');

await setPassword(username, password);

// Remember the username (never the password) so scheduled runs know who to be.
let cfg = {};
if (fs.existsSync(CFG)) cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
cfg.emsUsername = username;
fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2));

const verified = (await getPassword(username)) === password;
console.log(`\nStored in keychain: ${verified ? 'verified' : 'FAILED to read back'}`);
console.log('Username saved to booking-config.json (the password is NOT stored there).\n');
console.log('Next:');
console.log('  npm run book -- --date YYYY-MM-DD --start HH:MM --end HH:MM --dry-run\n');

rl.close();
process.exit(verified ? 0 : 1);
