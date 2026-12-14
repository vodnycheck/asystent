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

The workstation runs `cron.sh` through the user's crontab every Monday through Friday at **15:40 Europe/Warsaw**. The system timezone must remain Europe/Warsaw; cron follows that timezone, including daylight saving time.

The installed cron entry uses an absolute path to this checkout:

```cron
40 15 * * 1-5 /bin/bash /absolute/path/to/librus-watcher/cron.sh
```

The wrapper sets the working directory and Node.js path, prevents overlapping scheduled runs with `flock`, and limits each run to 15 minutes. It writes output to the ignored local `cron.log`; scraper diagnostics remain in `run.log`. Changes remain undelivered in SQLite until delivery is implemented. Keep both logs private because output can contain school data.

Use `crontab -l` to inspect the installed schedule and `crontab -e` to change it. The computer must be awake at the scheduled time; cron does not replay runs missed while it is off or suspended.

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
