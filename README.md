# pls_dont_make_me_wake_up_at_2_am_bot

Books Haas rooms through the EMS Web App (`haas.emscloudservice.com`) so you
don't have to be conscious when the booking window opens.

## Two login paths — and why it matters

The EMS site offers two ways in, and they behave very differently:

| Path | Duo? | Unattended? |
|---|---|---|
| **"CalNet Login to EMS"** → Shibboleth | **Yes**, sends a push | No — needs your phone |
| **EMS "Sign In" form** (username/password) | **No** | **Yes** |

This was verified empirically: clicking the CalNet link produced a real Duo
push ("Sent to iOS"), while the EMS-direct form signed in with no second
factor. The bot therefore uses the **EMS-direct** path, which is what makes a
midnight run possible with nobody awake.

EMS session cookies (`ASP.NET_SessionId`, `EMSCookie`) die when the browser
closes, so a saved profile alone is not enough — a scheduled run signs itself
in fresh each time.

### Where the password lives

In your **macOS login keychain**, never in this repo. `npm run creds` hands it
to the `security` command; only the *username* is written to
`booking-config.json`. On non-macOS hosts, set `EMS_PASSWORD` in the
environment instead.

### Sessions expire — and that is fine

EMS session cookies (`ASP.NET_SessionId`, `EMSCookie`) are session-scoped: they
die when the browser closes, and EMS may idle them out server-side too. A
session created hours before midnight is therefore not something to rely on.

The bot does not rely on it. Every run checks the session and, if it is dead,
**signs itself in again** before booking. So logging in ahead of time is a
convenience, never a requirement — a stale session costs a few seconds of
re-auth, not a missed booking.

### Why not store CalNet credentials as well?

The blocker on the CalNet path is **Duo**, not the password: a stored
passphrase gets to the push prompt and stops. Unless a person is awake to
approve it, that is a hang rather than a fallback.

It also costs more to hold. A CalNet passphrase is the whole campus identity
(mail, financial aid, grades); the EMS password reaches room booking and
nothing else.

If EMS ever does redirect to Duo, `autoLogin` returns immediately with
`needsDuo` and a message naming the fix, instead of waiting out a timeout at
2am.

**For accounts that require CalNet** (some users may not have EMS-direct):
run `npm run login` once and check **"Yes, Trust Browser"** — that buys 30 days
of unattended runs. This is the per-account fallback, not a second stored
password. Doing it a day ahead works fine; doing it a month ahead does not.

## Setup

```bash
npm install
npx playwright install chromium

npm run record     # book a room by hand; everything is captured
npm run learn      # turn that recording into booking-config.json
npm run creds      # store your EMS password in the keychain
npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --dry-run
```

`npm run dashboard` (→ http://localhost:5173) drives the same scripts from a
UI, with live output and screenshots. Bound to `127.0.0.1` only — these
endpoints spawn browsers holding a live session and must not be reachable from
the network.

## It uses the API, not the UI

The recorded session showed EMS is not just ASP.NET postbacks — it has a real
JSON API at `/web/ServerApi.aspx/<Method>`:

| Method | Purpose |
|---|---|
| `GetBrowseLocationsRoomsForRoomRequest` | list rooms for a window |
| `GetAvailabilityList` | check one room |
| `AddToCartCheck` | claim the slot |
| `SaveReservation` | commit the booking |

The bot calls these directly from inside the authenticated page, so a booking
is a few HTTP requests rather than a dozen clicks and postbacks — a real edge
when clubs are racing at midnight.

Four quirks found the hard way, all handled:

- **`dea-csrftoken` header is mandatory.** Without it every call returns
  HTTP 500 with only "an internal server error has occurred". The value lives
  in a hidden input (`#deaCSRFToken`) — not a cookie, not a meta tag.
- **Dates are `2026-08-4`** — month zero-padded, **day not**, and never ISO
  8601. `EndDate` filters must end `23:59:59`.
- **Responses are double-encoded**: ASP.NET wraps the payload in `d`, and that
  value is itself a JSON *string* needing a second parse. Rooms are nested
  under `Buildings[].Rooms[]`.
- **`RoomRequest.aspx` needs a `?data=` token**, minted by clicking through the
  UI. It encodes the template, not the session, so the one captured during
  recording is reusable — saving several page loads at midnight.

EMS reports `TimeZoneId 69` ("Mountain Time") while the API returns
`"TimeZone":"PT","OffsetMinutes":-420`. The offset is taken from EMS's own
output rather than computed, so its arithmetic is never second-guessed.

## Multiple people

Each person registers their own EMS username and password in the dashboard.
Everyone gets their own browser profile, their own session, and their own
**2 bookings per day** — so 20 people can all fire at midnight.

```bash
# Generate the master key ONCE, then keep it out of the repo.
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
export ROOMBOT_MASTER_KEY='<that value>'
npm run dashboard
```

**Manage people** → add name, EMS username, password, phone. Credentials are
verified immediately, so a typo shows up while the person is still sitting
there instead of at 00:00.

### How your club actually uses it

Once deployed you have a URL like `https://haas-room-bot.fly.dev`. Access is a
**personal link per person** — no shared password. The organiser copies each
link from the People table and sends it to that member.

```
https://haas-room-bot.fly.dev/me?t=<their token>
```

Opening it once stores an identity cookie for six months; after that they just
visit the site. **Send it privately** — anyone holding that link can book as
that person.

Tokens are HMACs of the master key, so they are unguessable and survive
restarts without being stored anywhere. Lost links are reprintable:

```bash
npm run link                # everyone
npm run link -- alice_chen  # one person
```

The first person registered is the **organiser**. While they are the only
person registered, anyone can fetch their link — that is the bootstrap window.
Add a second person and it closes.

**What a member sees:** their own bookings only, their own 2-per-day counter,
and a queue form that always books as them. They cannot see the roster, other
people's bookings, or anyone's personal link. The `user` field is overwritten
server-side, so a member cannot spend someone else's quota even by editing the
request.

**What the organiser sees:** everyone. The first person registered is the
organiser; they add and remove people and hand out links.

The dashboard is fully responsive — members will register and queue from their
phones, so tables collapse into cards and buttons are thumb-sized below 640px.

### About storing other people's passwords

Be straight with your members about this:

- Passwords are encrypted at rest with **AES-256-GCM**; `users.json` alone is
  useless without `ROOMBOT_MASTER_KEY`.
- **Whoever runs the server can decrypt them.** That is unavoidable for a bot
  that logs in as each person while they sleep. It is a real responsibility.
- These are EMS-direct passwords, which reach room booking and nothing else —
  not CalNet identity, mail, or financial aid.
- `users.json` and `.master-key` are gitignored. Keep them that way.

### How parallel it actually is

Measured on this machine (2026-08-03):

| Sessions | Pre-warm (before midnight) | Search latency | Errors |
|---|---|---|---|
| 4 | 11s | 540ms | 0 |
| 10 | 17s | 664ms | 0 |

Latency barely moves with concurrency, so ~20 people is comfortable: pre-warm
before the release, then everyone's first booking lands within ~2s of 00:00.
The cost is memory — roughly 300MB per Chromium, so budget accordingly.

Different accounts run **concurrently**; the same account runs **serially**,
because Chromium locks a profile directory to one process.

## The queue

Rooms for a date open at **00:00 PT, 30 days ahead** — so a room for Sept 17
is released at midnight on Aug 18, and several clubs pile in at once.

The dashboard is a queue: line up bookings weeks ahead, each with ranked backup
rooms, and the runner fires them the moment their date opens.

```bash
npm run dashboard      # → http://localhost:5173
```

- **Queue a booking** — date, time, ranked rooms, event name, phone. The date
  picker shows exactly when that date is released.
- **Cap meter** — EMS allows **2 bookings per date**, and the dashboard blocks
  the third *before* midnight rather than letting you discover it at 00:00.
- **Test booking** — books a real room on an already-open date, end to end.
- **Live output** — every run streams here.

### Surviving the midnight crush

When rooms open, EMS is hit by hundreds of students at once and gets flaky:
500s, dropped sessions, slow responses. The bot expects that rather than
giving up on it.

- **Transient errors retry** (500/502/503/504/429, resets, timeouts) with
  backoff — up to 3 attempts per call.
- **A dropped session re-authenticates mid-run** and resumes. Signing back in
  costs ~4s and the rooms are usually still there.
- **Search retries up to 4 times**, reloading the request page between tries.
- **`SaveReservation` is never retried.** A commit that times out may have
  succeeded server-side; retrying could double-book and eat the 2/day quota.
  That case exits 6 and asks you to check My Events.

## The midnight race

Rooms open at **00:00 PST** and clubs race for them, so the bot pre-warms:
browser launch, CalNet check, and form fill all happen ~90s *before* the
deadline. At the release instant the only thing left is the click, fired with
millisecond precision instead of the up-to-a-second drift a naive timer gives.

With cron, schedule the process to start a couple of minutes early and let
`--at` handle the precision:

```cron
# 11:58pm, books the room that opens at midnight
58 23 * * *  cd /path/to/repo && /usr/local/bin/node src/book.js \
  --date 2026-08-20 --start 14:00 --end 16:00 --room C110 --at 00:00 \
  >> logs/cron.log 2>&1
```

Use absolute paths — cron's `PATH` is minimal. On macOS the machine must be
awake; `caffeinate -s` or a Power Schedule wake handles that.

## Teaching it the form — and looking for an API

EMS is ASP.NET WebForms and its control IDs differ per installation, so the
selectors are config, not guesses. Hit **Inspect form** in the dashboard (or
`npm run discover`) with a live session.

It does two things:

1. Prints every visible control. Paste the relevant `#id`s into the `exact`
   arrays in `src/selectors.js`. Until then the bot uses fuzzy matching, which
   may work but is worth pinning down.
2. **Records XHR/fetch traffic for 90 seconds** while you do a real search by
   hand, and writes `discovered-api.json`.

That second part matters for the race. Probing unauthenticated shows
`/web/api/` returns a 302 (exists, redirects) while `/platform/api/` and
`/api/` are hard 404s — so *something* is there, but it can't be mapped
without a session. If the capture reveals a booking endpoint, we can POST
directly and skip the UI, which is a large speed win at midnight. If it
captures nothing, the form is pure postbacks and clicking through is the only
route. Either way you'll know instead of guessing.

Re-run it whenever Haas changes the template and bookings start failing.

## Booking

```bash
# Preview — searches and checks availability, never commits
npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --dry-run

# Real booking — by room name, not a numeric id
npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --room "N159"

# Preference order: takes the first one that is still free
npm run book -- ... --room "N159, Spieker Forum, C110"

# The whole point: park until midnight, then fire
npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --room 378 --at 00:00

# EMS requires both; defaults come from your recording
npm run book -- ... --event "Venture Club" --phone 5105550123
```

Always `--dry-run` a new booking shape first. EMS requires an **event name**
and a **contact phone** on every reservation — `--event` and `--phone` override
the defaults captured from your recorded booking.

### Losing the race

Rooms get claimed between our search and our save — that is the normal
midnight failure, not an edge case. Two defences:

1. **Skip before committing.** EMS reports `DaysAvailable: 0` for a taken slot
   (verified against a room with a confirmed booking), so the bot checks that
   and moves on rather than spending a round-trip on a doomed save.
2. **Walk the candidates.** If a commit fails anyway, it retries with the next
   room — up to 3 when you named preferences, 5 when you did not — so losing
   one room does not cost the booking.

### Choosing rooms

`--room` accepts a name, a partial name, or a numeric id, and a comma-separated
list is treated as **preference order** — the bot takes the first one still
free. That matters at midnight: if another club wins your first choice, the run
still lands a room instead of failing.

```bash
npm run rooms          # fetch the live catalogue -> rooms.json
```

Names come from `rooms.json`. An ambiguous fragment fails loudly with the
candidates listed rather than silently booking the wrong room, and omitting
`--room` takes the first available.

## Scheduling it

`--at` holds the process open until the target time. For an unattended machine,
pair it with `launchd` (macOS) so it survives reboots — and make sure the Mac
isn't asleep, or use `caffeinate`:

```bash
caffeinate -s npm run book -- --date 2026-08-20 --start 14:00 --end 16:00 --at 02:00
```

## Deployment

**Vercel cannot run this.** Not a limitation to work around — a fundamental
mismatch. This is not a request/response app; it is a long-lived process
holding ~20 Chromium instances that must already be *warm and signed in* at
23:59 so they can fire at 00:00:00.000. Serverless functions are stateless and
time-capped, so there is nothing to hold the browsers between requests. The
same rules out Netlify and Lambda.

What you need is a small always-on machine.

### Fly.io (recommended — closest region to Berkeley)

```bash
fly launch --no-deploy
fly volumes create roombot_data --size 3 --region sjc

# 32-byte key that encrypts everyone's passwords
fly secrets set ROOMBOT_MASTER_KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"

fly deploy
```

`fly.toml` is already configured with the settings that matter:

| Setting | Why |
|---|---|
| `TZ = America/Los_Angeles` | Rooms open at **00:00 Pacific**. A UTC machine fires 7 hours early and finds nothing. |
| `auto_stop_machines = false` | A cold start at 00:00:00 has already lost the race. |
| `primary_region = "sjc"` | Every millisecond of latency is a millisecond later into the race. |
| `/data` volume | Registered people, the queue and browser profiles survive redeploys. |
| `memory = "2gb"` | ~300MB per Chromium. Use 4GB for 15–20 concurrent people. |

### Auto-deploy on push

Fly does **not** watch GitHub on its own. A push only goes live if something
tells Fly to deploy. `.github/workflows/deploy.yml` does that — enable it once:

```bash
flyctl tokens create deploy -x 999999h
gh secret set FLY_API_TOKEN --body "<the token it printed>"
```

After that every push to `main` deploys automatically, and you can also trigger
one by hand from the Actions tab.

**It refuses to deploy between 23:45 and 00:15 Pacific.** A deploy restarts the
machine, which would kill the pre-warmed browsers mid-race and lose every
booking queued for that night. Push earlier, or wait until 00:15.

### Anywhere else (VPS, Raspberry Pi, an old laptop)

```bash
docker build -t roombot .
docker run -d --restart unless-stopped \
  -p 5173:5173 \
  -v roombot_data:/data \
  -e ROOMBOT_MASTER_KEY='<32-byte base64>' \
  -e TZ=America/Los_Angeles \
  roombot
```

The Dockerfile builds from Playwright's official image, which already carries
Chromium and its system libraries — installing Chromium onto a bare `node`
image is the usual way this deployment fails.

### Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `ROOMBOT_MASTER_KEY` | for multi-user | 32 random bytes, base64. Encrypts stored passwords. **Lose it and every password must be re-entered.** |
| `ROOMBOT_DATA` | in Docker | Where mutable state lives (`/data`). |
| `HOST` | when exposed | `0.0.0.0` to accept outside connections. Defaults to localhost. |
| `TZ` | yes | Must be `America/Los_Angeles`. |
| `EMS_PASSWORD` | single-user only | Skips the Keychain on non-macOS hosts. |

### Before you expose it

The dashboard holds other people's EMS credentials and can spend their booking
quota, so access is per-person:

- A visitor with **no link** sees an empty roster, cannot read anyone's link,
  and cannot queue anything.
- A member sees **only their own** bookings and quota. The `user` field is
  overwritten server-side, so they cannot book as anyone else even by editing
  the request.
- Only the organiser can add, remove, or mint links for other people.

Passwords never leave the server: they are AES-256-GCM encrypted in
`users.json` (mode 600), never logged, never interpolated into an error, never
returned by any endpoint, and the login field is cleared immediately after
submit so failure screenshots cannot capture it.

Put it behind HTTPS (Fly does this automatically) — a personal link over plain
HTTP is a credential in the clear.

Nothing is macOS-specific except the Keychain, which the encrypted multi-user
store replaces.

## Exit codes

| Code | Meaning |
|-----:|---------|
| 0 | Booked (or dry run finished) |
| 1 | Bad arguments, or an unexpected error |
| 2 | Not authenticated |
| 3 | Room request page did not load — token may be stale |
| 4 | Requested room unavailable |
| 5 | Could not book any candidate room |
| 6 | **Ambiguous save** — EMS said Success but returned no id. It may have booked; check My Events before retrying |
| 7 | **Daily cap likely reached** — every room reported unavailable, which usually means 2/2 used for that date |

Every failure writes a full-page screenshot to `screenshots/`, because a
booking that failed silently at 2am is worse than one that failed loudly.

## Caveats

- **One booking per run.** No retry-storm loop against a university system.
- **Duo trust expires every 30 days.** Re-run `npm run login`.
- **Laptop must be awake** at the trigger time.
- `.browser-profile/` holds live session cookies. It's gitignored — keep it
  that way, and don't copy it around; it is effectively your CalNet session.
- Follow Haas room-booking policy. This automates *your* clicks at an
  inconvenient hour; it isn't a way around booking limits.

## Multi-user

Profiles are keyed by user (`.profiles/<user>/`), so this already supports
several people — pass `--user alice`, or set `EMS_USER`.

The hard part is not the code. **A hosted server cannot do the CalNet login on
someone's behalf**: Duo requires that person to approve on their own phone, in
a real browser, and "Yes, Trust Browser" writes a cookie into *that* profile.
There is no way to collect it through a web form without handling their CalNet
passphrase, which this deliberately does not do.

So each user seeds their own profile once — either by running `npm run login`
locally and syncing `.profiles/<user>/` to the server, or by doing it on the
box over VNC/X11. Everything after that (scheduling, booking, dashboard) is
genuinely multi-tenant.

## Status

**Verified working:** the recorder (captured a full real booking end to end),
config extraction, keychain store/read/delete round-trip, auth-failure
detection and exit codes, guest-vs-signed-in detection, pre-warm timing across
midnight/month/year boundaries, and the dashboard loop — spawning real runs,
streaming output live, capturing failure screenshots.

**Verified from the live site:** the ServerApi endpoints, payload shapes, the
non-padded date format, and that the EMS-direct login skips Duo while the
CalNet path does not.

**Validated against a real confirmed booking** (reservation 720604, N159 Group
Study Room, Aug 4 10:00–10:30): every field the bot sends matches what EMS
confirmed — event name, phone, event type (13 = Study Session), setup type
(4 = Conference Style), room id 378, and the non-padded date format.

**Dry run passes end to end against the live API:** unattended EMS sign-in
(~4s, no Duo), room search returning all 24 study rooms in **~370ms**,
availability check, and a clean stop before commit. Room selection by name and
fallback-to-next-choice both verified.

**Not yet exercised:** the final `SaveReservation`. Everything up to it is
proven; the commit itself has only been validated against the payload from
your confirmed booking (reservation 720604). The first real run is the test.
