# pls_dont_make_me_wake_up_at_2_am_bot

This bot was made for Venture Strategy Solutions at Berkeley to make the process of booking study rooms through Haas EMS easier and maintain touse status against other consulting clubs. It also allows our own members to stop suffering and stay up late to book rooms.

## Author

Made by Aniket Mittal :_)

### How it works

Here is what Claude told me it does lol:

The bot automates Haas study room reservations, which open at midnight PT exactly one month before the target date and are contested by multiple clubs. Users sign in once through a web dashboard; credentials are encrypted with AES-256-GCM and authenticated against the EMS-direct login form rather than CalNet SSO, since that path bypasses Duo and can run unattended. Queued jobs sit until roughly 90 seconds before their release window, when the runner launches one headless Chromium per account, signs in, and refreshes the session so it postdates the release. At 00:00:00 every account concurrently calls the EMS JSON API to search rooms, verifies availability, and commits a reservation, falling back through a ranked list of backup rooms and retrying up to 20 times if the API returns transient errors. It runs on a Fly.io machine sized for the full club to fire in a single wave, with results and failure reasons reported per booking in the dashboard.

### Getting it set up

It runs on Fly.io. Install their CLI, log in, then:

```bash
flyctl launch --no-deploy       # only the first time, it makes the app
flyctl volumes create roombot_data --size 3
flyctl secrets set ROOMBOT_MASTER_KEY=<same key as above>
flyctl deploy
```

The volume is where the queue and everyone's accounts live. It survives deploys; the rest of the machine doesn't, so don't put anything important outside `/data`.

A few things worth knowing:

- The machine needs to be big enough for everyone to book at once. Each person's browser eats about 200MB, so 15 people needs real memory. It's currently on 8 CPUs and 16GB, which is overkill but was cheaper than debugging an out-of-memory crash at midnight.
- `auto_stop_machines` is off on purpose. If the machine falls asleep at 11:59pm, nobody gets a room.
- The timezone is set to `America/Los_Angeles` because midnight has to mean midnight here.

If you just want to book a room, you don't need any of this. Open the link, put in your CalNet username and password, add your rooms, go to sleep. The rest of this is for whoever inherits the thing from me.

### Running it on your own laptop

You need Node 18+ and a terminal. Then:

```bash
npm install
npx playwright install chromium
```

The bot stores everyone's passwords encrypted, so it needs a key. Make one and keep it somewhere safe, because if you lose it, everyone has to sign in again:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Put that in your shell as `ROOMBOT_MASTER_KEY`, then start the dashboard:

```bash
export ROOMBOT_MASTER_KEY=<the key you just made>
npm run dashboard
```

It'll be at `http://localhost:5173`. Sign in, add a booking, and it'll queue it. If the date is already open it books immediately; if not, it waits for midnight.

### Letting people in

`allowlist.txt` is the list of who can sign in, one Berkeley email per line. Add someone, push, and they're in. If you delete the file, *everyone* can sign in, which is on purpose so a bad deploy doesn't lock the whole club out the night before rooms open.

### Deploying changes

Pushing to `main` deploys it automatically. There's a guard that refuses to deploy between 11:45pm and 12:15am, because restarting the server in the middle of the booking run would be a very stupid way to lose everyone's rooms.

