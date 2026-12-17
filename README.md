# LibrusWatcher

LibrusWatcher signs in to Librus Synergia, collects grades, private messages, and school announcements, and stores them locally in SQLite. The first successful run creates a baseline. Later runs compare the site with that baseline and send updates through a Telegram bot. Private messages and grades bypass LLM processing. Announcements can use local Ollama or OpenRouter for relevance filtering and one Russian digest. The bot also accepts owner commands for settings and original announcement downloads.

The current workstation deployment runs the bot and collector in Docker Compose. SQLite state remains in the private `docker-data/` directory; the host systemd timer retains the weekday 15:40 Europe/Warsaw wake schedule. See [Docker operations](docs/DOCKER.md).

## Requirements

- For Docker deployment: Docker Engine, Compose and Python 3; see [Docker operations](docs/DOCKER.md). The bot and collector use one shared private SQLite directory. The host retains the weekday wake timer.

For native deployment only:

- Node.js 22 or a compatible version
- npm
- Chromium dependencies required by Puppeteer
- Librus Synergia credentials

## Setup

The existing installation can be moved to Docker without resetting its baseline, settings or delivery history. Follow [the Docker migration and operating guide](docs/DOCKER.md). The native instructions below remain available for development and deliberate rollback; do not start a native Telegram listener alongside the container.

1. Copy `.env.school.example` to `.env` (or `.env.school`) and set `LIBRUS_LOGIN` and `LIBRUS_PASSWORD`.
2. Keep the credentials file private. The runner sets a restrictive `umask`; do not commit `.env`, `.env.school`, databases, logs, screenshots, or school data.
3. Install dependencies with `npm ci`.
4. Run `bash run.sh --force` to perform the initial baseline now, including on a weekend. Regular `bash run.sh` skips weekends.
5. Before later runs, configure the LLM providers and student profile described below. The example uses filtered digests; select `ANNOUNCEMENT_MODE=raw` to use original announcement text instead.

The runner prefers `.env.school` when both credential files exist, then falls back to `.env`. The first run stores the current data without emitting it as new. Subsequent runs queue new records and grade changes, attempt Telegram delivery, and print any remaining undelivered source records as JSON. If nothing remains, stdout is `No new items`. The local database is `librus.db`; operational logs go to `run.log`.

## Telegram notifications

1. Create a dedicated bot using `/newbot` in [@BotFather](https://t.me/BotFather), or use an existing bot intended for this project.
2. Put its token in the ignored environment file as `TELEGRAM_BOT_TOKEN=...`. Never paste the real token into an issue, commit, command argument, or shared log.
3. Open your bot in Telegram and send `/start`. This lets the bot send you notifications; once the listener is installed, `/start` also returns help.
4. Run `bash telegram.sh discover-chat` to list private chats that have contacted the bot. Identify your own chat and put its numeric ID in the environment file as `TELEGRAM_CHAT_ID=...`. This command does not change webhooks, consume updates with an offset, or automatically choose a recipient.
5. Run `bash telegram.sh verify` to check the bot and destination without sending school data.
6. Run `bash telegram.sh preview` to review the local pending notifications, then `bash telegram.sh deliver` to send that queue. Scheduled collection uses the same sender automatically.
7. Set `TELEGRAM_ORIGINALS_ENABLED=true`, then install the command listener: `sudo python3 scripts/install-telegram-listener.py --user "$USER" --install`. Run chat discovery before installing the listener; discovery refuses to compete with an active receiver.

Private messages retain their original sender, date, subject and full text. Grade changes retain the existing subject snapshot format. With `ANNOUNCEMENT_MODE=llm`, announcements are filtered and combined into one Russian digest, retaining each announcement's publication date, author and source link. Long notifications are split within Telegram's size limit. With no updates the bot stays silent. When original downloads are enabled, a check with only filtered or held announcements still sends an originals button.

### Commands and original announcements

- `/help` (or `/start`): command reference in Russian.
- `/model`: current mode, configured models and verification route.
- `/model local`, `/model openrouter`, `/model auto`: save the selected mode in SQLite for subsequent processing runs. `local` keeps every stage local. `auto` can use OpenRouter according to the configured verification and fallback rules.
- `/model default`: remove the saved preference and use `SUMMARY_BACKEND` from the environment file again.
- `/originals`: download original announcements from the latest saved check containing new announcements.
- `/originals YYYY-MM-DD`: download all original announcements loaded on that calendar date in Europe/Warsaw, across all checks and including filtered and historical baseline records. For example: `/originals 2026-12-14`.

The saved mode survives restarts and takes precedence over the environment default. An explicit CLI `--backend` takes precedence for that invocation. In-progress processing keeps its existing configuration. Only settings are remembered; this feature does not create conversational LLM memory.

The **«Загрузить оригиналы объявлений»** button returns all original announcement texts from its associated check, including announcements excluded by filtering or held for review. It does not export the entire accumulated history. Exports use immutable snapshots in SQLite and UTF-8 TXT documents, without translation or LLM processing. If no digest is available, a separate card carries the button. See [Telegram operations](docs/TELEGRAM.md) for service management, initial activation and delivery guarantees.

Existing baseline records are not sent. Records already marked undelivered before Telegram was configured are included in the first delivery. Set `TELEGRAM_ENABLED=false` to pause sending while continuing local collection and queuing. Restore `true` to resume. To check counts without printing private content, run `bash telegram.sh status`.

### Delivery reliability

New source records and notification events are stored in the same SQLite transaction. Grade notifications keep immutable snapshots, even if a newer grade change arrives before the earlier one is sent. Each confirmed Telegram message part is checkpointed immediately; completed notifications are marked delivered individually. Already confirmed parts are not resent after a restart. Separate sender processes are protected by a renewable database lease, and the shell runners share a collection/delivery lock.

Telegram rate limits honor `retry_after`, with at most three attempts per part in one run and no waits longer than 60 seconds inside an attempt. Explicitly rejected requests remain pending for a later run. A network timeout, unreadable response, server error, or crash after sending can leave the outcome unknown. Telegram `sendMessage` and `sendDocument` have no application idempotency key, so these parts are marked `uncertain` rather than automatically resent. The source remains undelivered and the run fails visibly for review. After checking Telegram and confirming that a notification was not received, use `bash telegram.sh retry-uncertain <notification-id>`, then `bash telegram.sh deliver`. Retrying an uncertain message that was already received can cause a duplicate.

If the uncertain parts were actually received, use `bash telegram.sh confirm-received <notification-id>` to record that confirmation locally without resending them. `bash telegram.sh preview` shows pending notification IDs and their text.

The bot token is used only for HTTPS requests to the official Telegram API. API errors are sanitized so request URLs containing the token do not enter logs. Review the [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage) for message limits and response handling.

## Announcement processing

Each completed collection also sends a Russian report with message/grade change counts, announcement processing outcomes, attendance and tomorrow's calendar status. Zero changes are explicit; section failures are not reported as empty results. See [monitoring behavior](docs/MONITORING.md).

Set `STUDENT_GRADE` in the ignored environment file to the student's current grade. `STUDENT_CLASS` is optional: leave it empty to include the whole configured grade, or supply a full designation matching that grade. The policy and prompts never assume a grade or class letter. Update the profile when the school year changes.

`ANNOUNCEMENT_MODE` selects `raw` (default when absent), `llm` (included in the example configuration), or `paused` (store announcements without sending them). Separate calls select original fragments by ID, filter relevance, shorten each included announcement in Polish, translate only that short text to Russian, then check both transformations against the original. A faulty transformation gets at most one correction cycle and a new check. The program joins verified Russian items into one digest without an LLM; translating each item before joining keeps announcements separate. See [LLM operations](docs/LLM.md), [policy review](docs/POLICY_REVIEW.md), and [model evaluation](docs/MODEL_EVALUATION.md).

Routing follows the same settings as `yt-transcript`: `SUMMARY_BACKEND=auto|local|cloud`, Ollama for small requests, and OpenRouter primary/fallback for larger requests or eligible local failures. The additional `ANNOUNCEMENT_VERIFY_BACKEND=cloud` setting in the example independently checks results through OpenRouter even when the earlier stages ran locally. Explicit `local` never calls OpenRouter, including verification. With the provided auto/cloud settings, every announcement reaching verification sends its original text and grade/class profile to OpenRouter. Private messages, grades, Librus credentials and Telegram credentials are never included in model prompts. See `.env.school.example` for model names, cost limits and units.

```sh
bash llm.sh status
bash llm.sh preview --limit 3 --backend local
bash llm.sh preview --limit 3 --backend cloud
bash llm.sh process
bash telegram.sh preview
bash telegram.sh deliver
```

`preview` uses saved announcements, caches model stages, and writes a private report to ignored `reviews/announcement-preview.json`; it neither queues nor sends notifications. `process` handles only undelivered jobs and queues a digest. Normal scheduled collection performs processing and delivery automatically. Review policy changes before adopting them; historical announcements already delivered are never resent automatically.

## Scheduled runs

The system timer runs every Monday through Friday at **15:40 Europe/Warsaw**, including daylight saving time. `WakeSystem=true` requests that the laptop wake from suspend, and `Persistent=true` catches up after the computer was powered off. Wake-up support depends on the laptop firmware and hardware; a fully powered-off computer is checked after the system starts again.

Install the timer as an administrator, using the non-root owner of this checkout:

```sh
sudo python3 scripts/install-system-timer.py --user "$USER" --install
```

The installer renders the unit files from `systemd/`, verifies them, and enables the system timer before removing this project's former cron entry. It preserves unrelated cron jobs. The scraper runs as the checkout owner, with private file permissions. To review the generated files without installing, run `python3 scripts/install-system-timer.py --user "$USER" --prepare /tmp/librus-units`.

The service inhibits sleep and lid-triggered suspension while it runs, waits up to 90 seconds for NetworkManager after wake, and makes up to three attempts within 30 minutes on failure. After it exits, normal desktop sleep policy applies; the timer does not force the laptop back to sleep. A catch-up run can occur on a weekend if a weekday run was missed.

The system-owned `systemd-inhibit` wrapper acquires the sleep lock with system privileges, then `runuser` drops to the checkout owner before opening `cron.sh`, credentials or the database. A background service cannot rely on interactive desktop authorization for an inhibitor. The scraper and browser run as the ordinary user. See the [command privilege prefixes](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#Command%20lines) and [inhibitor documentation](https://www.freedesktop.org/software/systemd/man/latest/systemd-inhibit.html).

The existing `cron.sh` wrapper sets the working directory and Node.js path, prevents overlapping runs with `flock`, and limits each collection attempt, including delivery, to 15 minutes. It writes output to the ignored local `cron.log`; scraper and delivery diagnostics remain in `run.log`. Changes remain queued until delivery is confirmed. Keep both logs private because output can contain school data.

Inspect the schedule and last service result:

```sh
systemctl list-timers librus-watcher.timer
systemctl status librus-watcher.service
```

The system units are installed in `/etc/systemd/system/`. Changing `systemd/` files in the repository requires reinstalling them. See the [systemd timer reference](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html) for wake and catch-up behavior.

## Data inspection

For Docker, inspect the shared live database with `bash docker-compose.sh run --rm --no-deps collector query stats` (replace `stats` with the desired query). Do not inspect the old top-level database after migration. The direct Node examples below are for native deployment; `LIBRUS_DB_PATH` must be loaded into that process when using a custom state directory.

Use `node query.js` without arguments to see the available commands. For example:

```sh
node query.js stats
node query.js grades 20
node query.js messages 10
node query.js announcements 10
```

The database contains message and announcement records plus the most recent grade snapshot per subject. The worker uses database transactions and stable identifiers to make repeat runs idempotent. Treat the database and exported output as sensitive school data.

Every collected message, announcement and grade snapshot has a UTC `loaded_at` timestamp, separate from the date published by Librus. Messages and announcements retain their first load time; a changed grade snapshot gets the time of its new version. A check uses one timestamp for all records it saves. Existing timestamps are migrated from `scraped_at` or `observed_at` without changing content or delivery state. Date-based originals use Warsaw calendar days, including daylight saving time. See [Telegram operations](docs/TELEGRAM.md#load-dates-and-daily-exports).

## Development status

See [the project plan](docs/PLAN.md) for milestones, including Telegram delivery and LLM processing. Current browser selectors and login behavior can change when Librus updates its portal; verify each data section during a real run and fail visibly if the page layout changes.

Frekwencja and Terminarz were inspected in the live Polish UI; [selector notes](docs/SITE_SELECTORS.md) describe their list/detail structure and the requested attendance and next-day reminder behavior. These additional notifications are planned and are not enabled yet.

Run the notification and LLM tests with `npm test`. They use synthetic records in an in-memory database and mocked providers; they never contact Telegram, Librus, Ollama or OpenRouter.
