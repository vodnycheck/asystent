# LibrusWatcher

LibrusWatcher checks Librus Synergia for messages, announcements, and grade changes, stores results in a local SQLite database, and emits new or changed items as JSON for a delivery process. The message inbox is served by Librus's newer inbox application. The planned next step is to change the delivery path and connect an LLM with a Telegram bot.

## Requirements

- Node.js 22 or compatible
- Chromium dependencies required by Puppeteer
- Librus Synergia credentials

## Local setup

1. Install dependencies with `npm ci`.
2. Copy `.env.school.example` to `.env.school` and fill in `LIBRUS_LOGIN` and `LIBRUS_PASSWORD`.
3. Run `bash run.sh` (or `bash run.sh --force` to bypass the weekday check).

The scraper creates `librus.db` locally. The database, credentials, runtime state, logs, and debug screenshots are excluded from Git.

## Database queries

`query.js` supports listing and searching messages and announcements, listing the latest grade snapshots, fetching individual records, and displaying database statistics. Run `node query.js` without arguments for usage.

## Privacy

Do not commit `.env.school`, `librus.db`, runtime logs, screenshots, or exported school data. Keep any credentials used by future integrations in local environment configuration or a secrets manager.
