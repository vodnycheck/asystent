# Project plan

## Current milestone: reliable local monitoring

- [x] Keep credentials in an ignored local environment file and restrict its permissions.
- [x] Store state in a local SQLite database with transactional writes.
- [x] Establish a baseline on the first successful run so existing records are not treated as new alerts.
- [ ] Verify login and extraction for grades, private messages, and school announcements against the current Librus UI.
- [ ] Confirm that message records contain the full message text and that all pages of each section are covered.
- [ ] Exercise a second run and confirm that unchanged data produces no new items while an actual change is detected once.
- [ ] Add clear health checks for missing or changed page structures so an empty scrape cannot silently become a successful baseline.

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
- [ ] Choose and document a daily schedule after the local workflow is proven.
