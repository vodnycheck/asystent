# Project plan

## Current milestone: reliable local monitoring

- [x] Keep credentials in an ignored local environment file and restrict its permissions.
- [x] Store state in a local SQLite database with transactional writes.
- [x] Establish a baseline on the first successful run so existing records are not treated as new alerts.
- [x] Verify login and extraction for grades, private messages, and school announcements against the current Librus UI.
- [x] Confirm that message records contain the full message text.
- [ ] Verify pagination for sections when there is more than one page of records.
- [x] Exercise a second run and confirm that unchanged data produces no new items.
- [x] Simulate message and announcement delivery plus successive grade changes; verify confirmed parts are not resent and source records are acknowledged individually.
- [x] Add clear health checks for missing or changed page structures so an empty scrape cannot silently become a successful baseline.

## Telegram delivery

- [x] Add an outgoing-only Telegram bot integration to the local change feed.
- [x] Read the bot token and destination chat ID from local secrets; never commit them.
- [x] Send only undelivered changes, checkpoint confirmed message parts, honor rate limits, and hold ambiguous sends for review instead of blindly resending.
- [x] Format separate alerts for new messages, announcements, and grade changes.
- [x] Add local queue preview, recipient verification, and setup documentation.
- [x] Configure the real bot token and recipient, verify live delivery, and confirm a second delivery run sends nothing again.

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
- The repository excludes credentials, the local database, and run logs.
- Twelve synthetic Telegram tests cover per-record acknowledgements, partial sends, rate limits, ambiguous outcomes and manual confirmation, grade snapshot history, disabled delivery, missing message bodies, Unicode splitting, sanitized API errors, and sender locking. No real Telegram messages were sent during these tests.
- A live Librus collection with Telegram disabled successfully saved a new announcement and queued it for later delivery.
- Live Telegram verification on 2026-12-14 delivered seven queued notifications (one private message and six announcements). The immediate second delivery run sent zero messages and the queue was empty.
