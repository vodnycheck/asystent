# Project plan

## Current milestone: reliable local monitoring

- [x] Keep credentials in an ignored local environment file and restrict its permissions.
- [x] Store state in a local SQLite database with transactional writes.
- [x] Establish a baseline on the first successful run so existing records are not treated as new alerts.
- [x] Verify login and extraction for grades, private messages, and school announcements against the current Librus UI.
- [x] Confirm that message records contain the full message text.
- [ ] Verify pagination for sections when there is more than one page of records.
- [x] Exercise a second run and confirm that unchanged data produces no new items.
- [ ] Simulate a new message, announcement, and grade change and confirm each is detected exactly once.
- [x] Add clear health checks for missing or changed page structures so an empty scrape cannot silently become a successful baseline.

## Next milestone: Telegram delivery

- [ ] Add a Telegram bot integration after the local change feed is stable.
- [ ] Read the bot token and destination chat ID from local secrets; never commit them.
- [ ] Send only undelivered changes, with bounded retries and duplicate-safe delivery tracking.
- [ ] Format separate alerts for new messages, announcements, and grade changes.
- [ ] Add a safe test mode and document how to configure the destination chat.

## Later milestone: LLM processing

- [ ] Add optional LLM processing for announcements, private messages, and grade changes.
- [ ] Preserve the original scraped records and store generated summaries or classifications separately.
- [ ] Make processing opt-in and configurable, since school messages and grades are sensitive data.
- [ ] Define concise outputs such as summaries, urgency, dates, and follow-up actions before sending anything to Telegram.
- [ ] Keep the monitor useful when the LLM provider is unavailable; retries must not lose source records or duplicate alerts.

## Operational follow-up

- [ ] Add structured run summaries and alert on authentication failures or scraper layout changes.
- [ ] Document backup, retention, and deletion of the local database.
- [x] Replace cron with a system timer at 15:40 Europe/Warsaw on weekdays, with wake from suspend and catch-up after power-off.
- [ ] Observe a scheduled run that wakes the laptop from actual suspend; the timer is installed with `WakeSystem=true` and `Persistent=true`.

## Latest verification

- A clean baseline run saved 10 private messages with full text, 155 announcements with content, and 14 grade snapshots in an isolated local database.
- A second run against the same snapshot found no changes and produced no undelivered items.
- The repository excludes credentials, the local database, and run logs. The actual change-detection path still needs a controlled change test.
