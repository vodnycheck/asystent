# LibrusWatcher

LibrusWatcher signs in to Librus Synergia, collects grades, private messages, and school announcements, and stores them locally in SQLite. The first successful run creates a baseline. Later runs compare the site with that baseline and print only newly discovered messages and announcements or changed grade snapshots as JSON. Telegram delivery and LLM processing are planned separately; neither is enabled yet.

## Requirements

- Node.js 22 or a compatible version
- npm
- Chromium dependencies required by Puppeteer
- Librus Synergia credentials

## Setup

1. Copy `.env.school.example` to `.env` (or `.env.school`) and set `LIBRUS_LOGIN` and `LIBRUS_PASSWORD`.
2. Keep the credentials file private. The runner sets a restrictive `umask`; do not commit `.env`, `.env.school`, databases, logs, screenshots, or school data.
3. Install dependencies with `npm ci`.
4. Run `bash run.sh --force` to perform the initial baseline now, including on a weekend. Regular `bash run.sh` skips weekends.

The runner prefers `.env.school` when both credential files exist, then falls back to `.env`. The first run stores the current data without emitting it as new. Subsequent runs write a JSON object with undelivered changes to standard output. The local database is `librus.db`; operational logs go to `run.log`.

## Scheduled runs

The system timer runs every Monday through Friday at **15:40 Europe/Warsaw**, including daylight saving time. `WakeSystem=true` requests that the laptop wake from suspend, and `Persistent=true` catches up after the computer was powered off. Wake-up support depends on the laptop firmware and hardware; a fully powered-off computer is checked after the system starts again.

Install the timer as an administrator, using the non-root owner of this checkout:

```sh
sudo python3 scripts/install-system-timer.py --user "$USER" --install
```

The installer renders the unit files from `systemd/`, verifies them, and enables the system timer before removing this project's former cron entry. It preserves unrelated cron jobs. The scraper runs as the checkout owner, with private file permissions. To review the generated files without installing, run `python3 scripts/install-system-timer.py --user "$USER" --prepare /tmp/librus-units`.

The service inhibits sleep and lid-triggered suspension while it runs, waits up to 90 seconds for NetworkManager after wake, and makes up to three attempts within 30 minutes on failure. After it exits, normal desktop sleep policy applies; the timer does not force the laptop back to sleep. A catch-up run can occur on a weekend if a weekday run was missed.

The existing `cron.sh` wrapper sets the working directory and Node.js path, prevents overlapping runs with `flock`, and limits each collection attempt to 15 minutes. It writes output to the ignored local `cron.log`; scraper diagnostics remain in `run.log`. Changes remain undelivered in SQLite until delivery is implemented. Keep both logs private because output can contain school data.

Inspect the schedule and last service result:

```sh
systemctl list-timers librus-watcher.timer
systemctl status librus-watcher.service
```

The system units are installed in `/etc/systemd/system/`. Changing `systemd/` files in the repository requires reinstalling them. See the [systemd timer reference](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html) for wake and catch-up behavior.

## Data inspection

Use `node query.js` without arguments to see the available commands. For example:

```sh
node query.js stats
node query.js grades 20
node query.js messages 10
node query.js announcements 10
```

The database contains message and announcement records plus the most recent grade snapshot per subject. The worker uses database transactions and stable identifiers to make repeat runs idempotent. Treat the database and exported output as sensitive school data.

## Development status

See [the project plan](docs/PLAN.md) for milestones, including Telegram delivery and LLM processing. Current browser selectors and login behavior can change when Librus updates its portal; verify each data section during a real run and fail visibly if the page layout changes.
