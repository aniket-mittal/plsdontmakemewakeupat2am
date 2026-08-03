/**
 * Dump every form control on the authenticated room request page.
 *
 *   npm run discover
 *
 * Use this to fill in the `exact` arrays in src/selectors.js, and to re-fix
 * the bot whenever Haas changes the EMS template and a run starts failing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, ensureAuthenticated, DEFAULT_USER } from './session.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const userIdx = process.argv.indexOf('--user');
const USER = userIdx !== -1 ? process.argv[userIdx + 1] : DEFAULT_USER;

const ctx = await openBrowser({ headless: false, user: USER });
const page = ctx.pages()[0] ?? (await ctx.newPage());

/**
 * Record XHR/fetch traffic. EMS exposes something under /web/api/ — capturing
 * the calls the real form makes is how we find out whether we can POST the
 * booking directly instead of clicking through the UI, which matters when
 * racing other clubs at midnight.
 */
const apiCalls = [];
page.on('request', (req) => {
  const t = req.resourceType();
  if (t !== 'xhr' && t !== 'fetch') return;
  apiCalls.push({
    method: req.method(),
    url: req.url(),
    postData: (req.postData() || '').slice(0, 400),
  });
});

const status = await ensureAuthenticated(page);
if (!status.ok) {
  console.error(`\nNot authenticated: ${status.reason}\n`);
  await ctx.close();
  process.exit(1);
}

const controls = await page.evaluate(() => {
  const label = (el) => {
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l?.innerText.trim()) return l.innerText.trim();
    }
    return el.closest('td,div,li')?.previousElementSibling?.innerText?.trim().slice(0, 40) || '';
  };
  return [...document.querySelectorAll('input, select, textarea, button, a[id]')]
    .filter((el) => el.offsetParent !== null && el.type !== 'hidden')
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.type || '',
      id: el.id || '',
      name: el.name || '',
      value: (el.value || '').slice(0, 30),
      text: (el.innerText || '').trim().slice(0, 30),
      label: label(el),
    }));
});

console.log(`\nURL: ${page.url()}`);
console.log(`Found ${controls.length} visible controls:\n`);
for (const c of controls) {
  const bits = [
    `${c.tag}${c.type ? `[${c.type}]` : ''}`.padEnd(18),
    c.id ? `#${c.id}` : '',
    c.label ? `  label="${c.label}"` : '',
    c.text ? `  text="${c.text}"` : '',
    c.value ? `  value="${c.value}"` : '',
  ];
  console.log('  ' + bits.filter(Boolean).join(' '));
}

console.log('\nPaste the relevant #ids into the `exact` arrays in src/selectors.js.\n');
console.log('─'.repeat(70));
console.log('Recording for up to 3 minutes. Do a REAL room search by hand now —');
console.log('every API call is captured. Close the browser when done to finish early.');
console.log('─'.repeat(70) + '\n');

let browserClosed = false;
ctx.on('close', () => {
  browserClosed = true;
});

// Report calls as they happen so you can see it working, and end as soon as
// the browser is closed rather than blocking for a fixed window.
const RECORD_MS = 3 * 60 * 1000;
const stopAt = Date.now() + RECORD_MS;
let reported = 0;
while (Date.now() < stopAt && !browserClosed) {
  while (reported < apiCalls.length) {
    const c = apiCalls[reported++];
    console.log(`  → ${c.method} ${c.url}`);
  }
  await new Promise((r) => setTimeout(r, 1000));
}

console.log(`\nCaptured ${apiCalls.length} XHR/fetch calls:\n`);
if (apiCalls.length === 0) {
  console.log('  None — the form is likely pure ASP.NET postbacks, not a JSON API.');
  console.log('  In that case clicking through (what book.js does) is the only route.\n');
} else {
  for (const c of apiCalls) {
    console.log(`  ${c.method} ${c.url}`);
    if (c.postData) console.log(`        body: ${c.postData}`);
  }
  console.log('\n  If a booking endpoint appears here, we can POST it directly');
  console.log('  and skip the UI entirely — much faster in a midnight race.\n');
}

fs.writeFileSync(
  path.join(ROOT, 'discovered-api.json'),
  JSON.stringify({ capturedAt: new Date().toISOString(), controls, apiCalls }, null, 2)
);
console.log(`Full dump written to discovered-api.json\n`);

await ctx.close().catch(() => {});
process.exit(0);
