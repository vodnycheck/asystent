# Collection reports, attendance and tomorrow's calendar

## What Telegram reports

Every completed collection queues a durable Russian report, including when there are no new messages or grade changes. It distinguishes:

- new private messages;
- subjects whose grade snapshot changed and the number of subjects checked;
- new announcements, prepared digest items, exclusions, held items and processing errors;
- new attendance records or corrections, and the initial attendance baseline;
- entries scheduled for tomorrow in Europe/Warsaw;
- section failures, which must not appear as a successful empty result.

Message and grade alerts still contain their original data and are sent only on changes. A successful report with zero grade changes does not repeat every existing grade. An announcement originals card is an export shortcut, not a Russian digest or proof that relevance processing succeeded. Held announcement titles and a short explanation are shown in the report. The full originals remain accessible, including excluded and held items.

Reports are stored in `collection_runs` with a run ID, UTC start/completion timestamps, source counts and section results. Their Telegram notifications use the same persistent outbox and part checkpoints as other alerts. A repeated enqueue for the same run ID does not create another notification. An uncertain Telegram response is retained for manual delivery review.

## Attendance

Frekwencja is collected independently of announcement filtering. The collector requests the view including extracurricular subjects and identifies individual records by their detail route, not daily summary totals. The first successful collection establishes a separate baseline and stores existing history without sending old alerts. Later new lateness/absence records and meaningful record changes produce notifications; an absence becoming excused is a correction, not a second unrelated absence.

The current records, first load/update timestamps and immutable observed versions are stored locally. Disappearance from the current view alone is not treated as a deletion. Failed parsing does not establish a baseline or overwrite a successful snapshot.

## Tomorrow's calendar

The target date is the next calendar day in Europe/Warsaw, rather than a fixed 24-hour offset. The collector selects the required month/year and enumerates tomorrow's entries, including plain text substitutions and entries without a detail link. Original descriptions and eligibility conditions are retained; visibility in the calendar does not establish that every child must participate.

Calendar records and reminders are separate from announcements and bypass LLM relevance filtering. Reminders depend on the scheduled date, not the first load date. Repeated collection of the same event does not resend a confirmed reminder. A changed event can produce a new notification. With the weekday timer, Friday checks Saturday; this feature does not add a separate weekend run or a Monday preview on Friday.

## Private data and deployment

The Docker image contains only code and public configuration. The live SQLite database, school text, collection logs, reviews and backups stay in the private `docker-data` mount. Secrets remain runtime-mounted files and must not enter source control or the image.

After changing the collector, rebuild the image and recreate the bot so both use the same notification handlers. Back up SQLite before schema changes. Run synthetic tests, validate the selectors against a live authenticated read, then exercise the installed collection path and inspect both delivery checkpoints and section results. See [Docker operations](DOCKER.md), [selectors](SITE_SELECTORS.md) and [Telegram operations](TELEGRAM.md).
