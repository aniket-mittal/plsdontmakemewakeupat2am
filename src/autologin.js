/**
 * Unattended EMS sign-in.
 *
 * Uses the EMS-direct login form (#userID_input / #pc_btnLogin) rather than
 * "CalNet Login to EMS". That path skips Duo entirely, which is what makes a
 * midnight run possible without a human approving a push.
 *
 * The password comes from the macOS Keychain (see credentials.js) or the
 * EMS_PASSWORD env var — never from a file in the repo.
 */
import { emsGreeting, LOGIN_ENTRY_URL } from './session.js';
import { getPassword } from './credentials.js';

/**
 * Ensure `page` holds a signed-in EMS session, signing in if needed.
 * Returns { ok, reason, method }.
 */
export async function autoLogin(page, { username, log = () => {} } = {}) {
  await page.goto(LOGIN_ENTRY_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForTimeout(1200);

  if ((await emsGreeting(page)) === 'user') {
    return { ok: true, method: 'existing-session' };
  }

  if (!username) {
    return { ok: false, reason: 'No EMS username configured. Run `npm run creds`.' };
  }

  const password = await getPassword(username);
  if (!password) {
    return {
      ok: false,
      reason:
        `No stored password for "${username}". Run \`npm run creds\` to save one ` +
        `in the Keychain, or set EMS_PASSWORD.`,
    };
  }

  log('Signing in to EMS...');

  // The login form lives inside #my-home, a Bootstrap tab pane that is
  // display:none until the "Sign In" tab is activated. Filling a hidden field
  // silently does nothing, so the pane must be opened first.
  const signInHref = await page
    .evaluate(() => {
      const a = [...document.querySelectorAll('a')].find((el) =>
        /^\s*sign\s*in\s*$/i.test(el.innerText || '')
      );
      return a?.getAttribute('href') || null;
    })
    .catch(() => null);

  if (signInHref) {
    await page.goto(new URL(signInHref, page.url()).href, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(1200);
  }

  // Activate the tab directly if it is still hidden.
  await page
    .evaluate(() => {
      const pane = document.querySelector('#my-home');
      if (pane && getComputedStyle(pane).display === 'none') {
        pane.classList.add('active', 'show', 'in');
        pane.style.display = 'block';
      }
    })
    .catch(() => {});

  const userField = page.locator('#userID_input').first();
  try {
    await userField.waitFor({ state: 'visible', timeout: 8000 });
  } catch {
    return {
      ok: false,
      reason:
        'EMS sign-in form never became visible. The "Sign In" tab may have moved — ' +
        're-run `npm run record` to capture the current layout.',
    };
  }

  // Fill without swallowing errors: a silent failure here submits an empty
  // form and looks exactly like a wrong password.
  //
  // Target #password_input explicitly. The page also carries a hidden
  // readonly decoy (#pwd-hidden-ie) that matches input[type=password] first
  // and is never fillable.
  await userField.fill(username);

  const passField = page.locator('#password_input').first();
  try {
    await passField.waitFor({ state: 'visible', timeout: 5000 });
    // Playwright echoes fill() values in timeout errors, so never let a
    // password reach an exception message.
    await passField.fill(password);
  } catch {
    return { ok: false, reason: 'EMS password field (#password_input) was not fillable.' };
  }

  await page.locator('#pc_btnLogin').first().click({ timeout: 5000 }).catch(() => {});

  // Wipe the field as soon as it has been submitted. Failure screenshots are
  // taken on this page, and a filled password input is still readable in the
  // DOM (and recoverable from a full-page capture) even though it renders as
  // dots. Nothing needs the value after the click.
  await page
    .evaluate(() => {
      const el = document.getElementById('password_input');
      if (el) el.value = '';
    })
    .catch(() => {});

  // Wait for the greeting to flip to a real name.
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(1000);
    const g = await emsGreeting(page);
    if (g === 'user') return { ok: true, method: 'ems-direct' };

    // If EMS bounced us to Duo, the credentials path cannot complete on its
    // own — no stored password gets past a push. Say so plainly rather than
    // waiting out the timeout at 2am.
    const text = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (/Duo Push|Verify it's you/i.test(text)) {
      return {
        ok: false,
        needsDuo: true,
        reason:
          'EMS redirected to Duo, which cannot be answered unattended. This account ' +
          'must use `npm run login` and check "Yes, Trust Browser" (good for 30 days).',
      };
    }
    if (/invalid|incorrect|failed/i.test(text) && /password|login|credential/i.test(text)) {
      return { ok: false, reason: 'EMS rejected the stored credentials.' };
    }
  }

  return { ok: false, reason: 'Sign-in did not complete within 15 seconds.' };
}
