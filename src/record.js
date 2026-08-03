/**
 * Watch you book a room, and learn from it.
 *
 *   npm run record
 *
 * Opens a browser and records everything while YOU book a room by hand:
 * every click, every field you fill, every network call. Writes the result to
 * recording.json, which tells us the real control IDs and the exact click
 * sequence — instead of guessing at an ASP.NET form we cannot see.
 *
 * This is strictly observational. It never clicks or submits anything itself.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, emsGreeting, LOGIN_ENTRY_URL, DEFAULT_USER } from './session.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const userIdx = process.argv.indexOf('--user');
const USER = userIdx !== -1 ? process.argv[userIdx + 1] : DEFAULT_USER;

const MAX_MS = 20 * 60 * 1000; // plenty of time to book a room by hand

const events = [];
const api = [];

console.log(`
┌──────────────────────────────────────────────────────────────┐
│  Recording session                                           │
├──────────────────────────────────────────────────────────────┤
│  Book a room by hand, start to finish, in the window that    │
│  opens. Everything you do is recorded so the bot can repeat  │
│  it at midnight.                                             │
│                                                              │
│  If you are not signed in yet, sign in first — that is       │
│  recorded too (credentials are NOT captured).                │
│                                                              │
│  Close the browser when the booking is done.                 │
└──────────────────────────────────────────────────────────────┘
`);

const ctx = await openBrowser({ headless: false, slowMo: 0, user: USER });
const page = ctx.pages()[0] ?? (await ctx.newPage());

let closed = false;
ctx.on('close', () => {
  closed = true;
});

/**
 * Describe an element the way a selector would need to find it later.
 * Runs in page context on every click.
 */
const DESCRIBE = `(el) => {
  const path = [];
  let n = el;
  while (n && n.nodeType === 1 && path.length < 4) {
    let s = n.tagName.toLowerCase();
    if (n.id) { s += '#' + n.id; path.unshift(s); break; }
    path.unshift(s);
    n = n.parentElement;
  }
  const labelFor = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
  return {
    tag: el.tagName.toLowerCase(),
    type: el.type || '',
    id: el.id || '',
    name: el.name || '',
    text: (el.innerText || el.value || '').trim().slice(0, 60),
    label: labelFor ? labelFor.innerText.trim() : '',
    css: path.join(' > '),
  };
}`;

// Record clicks and value changes. Password fields are never read.
async function instrument(p) {
  await p
    .exposeFunction('__rec', (ev) => {
      events.push({ ...ev, t: Date.now(), url: p.url() });
      const tag = ev.kind.toUpperCase().padEnd(6);
      const what = ev.el?.id ? `#${ev.el.id}` : ev.el?.css || '';
      const extra = ev.value !== undefined ? ` = ${JSON.stringify(ev.value)}` : '';
      console.log(`  ${tag} ${what}${extra}  ${ev.el?.text ? `"${ev.el.text}"` : ''}`);
    })
    .catch(() => {});

  await p.addInitScript(`
    (() => {
      const describe = ${DESCRIBE};
      const send = (kind, el, value) => {
        try { window.__rec && window.__rec({ kind, el: describe(el), value }); } catch {}
      };
      document.addEventListener('click', (e) => {
        const el = e.target.closest('a,button,input,select,td,tr,div[onclick]') || e.target;
        send('click', el);
      }, true);
      document.addEventListener('change', (e) => {
        const el = e.target;
        if (el.type === 'password') return;           // never capture secrets
        send('change', el, (el.value || '').slice(0, 80));
      }, true);
    })();
  `);
}

await instrument(page);

page.on('request', (r) => {
  const t = r.resourceType();
  if (t !== 'xhr' && t !== 'fetch') return;
  const body = r.postData() || '';
  api.push({
    method: r.method(),
    url: r.url(),
    // Truncate and never persist anything password-shaped.
    body: /password|passwd|pwd/i.test(body) ? '[redacted]' : body.slice(0, 1500),
    t: Date.now(),
  });
  console.log(`  API    ${r.method()} ${r.url().slice(0, 110)}`);
});

page.on('framenavigated', (f) => {
  if (f === page.mainFrame()) {
    events.push({ kind: 'nav', url: f.url(), t: Date.now() });
    console.log(`  NAV    ${f.url().slice(0, 110)}`);
  }
});

await page.goto(LOGIN_ENTRY_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});

console.log('Recording. Go ahead and book a room — close the browser when done.\n');

const stopAt = Date.now() + MAX_MS;
let lastGreet = '';
while (Date.now() < stopAt && !closed) {
  const g = await emsGreeting(page).catch(() => 'unknown');
  if (g !== lastGreet && g !== 'unknown') {
    console.log(`  [session: ${g === 'user' ? 'signed in' : 'guest'}]`);
    lastGreet = g;
  }
  await new Promise((r) => setTimeout(r, 1500));
}

const out = {
  recordedAt: new Date().toISOString(),
  events,
  api,
};
fs.writeFileSync(path.join(ROOT, 'recording.json'), JSON.stringify(out, null, 2));

console.log(`\n${'─'.repeat(62)}`);
console.log(`Recorded ${events.length} interactions and ${api.length} API calls.`);
console.log(`Written to recording.json`);

const withIds = events.filter((e) => e.el?.id);
if (withIds.length) {
  console.log(`\nControls you touched (these become the selectors):`);
  const seen = new Set();
  for (const e of withIds) {
    if (seen.has(e.el.id)) continue;
    seen.add(e.el.id);
    console.log(`  ${e.kind.padEnd(6)} #${e.el.id}${e.el.label ? `  (${e.el.label})` : ''}`);
  }
}
console.log(`${'─'.repeat(62)}\n`);

await ctx.close().catch(() => {});
process.exit(0);
