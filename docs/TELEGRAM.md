# Telegram commands and original announcements

## Collection reports and school monitoring

Every completed collection queues a report even when no messages or grades changed. Announcement counts distinguish exclusions, digest items and technical errors; an originals availability card alone is not a digest. Processing errors remain visible; exclusion reasons are available in the excluded-originals export. Missing sections and incomplete processing use a warning rather than a success marker.

New attendance and corrected attendance records, plus tomorrow's calendar reminders, use dedicated durable notification kinds and bypass the announcement models. Their acknowledgements never mark unrelated messages or announcements delivered. The first attendance baseline is quiet. School alerts are attempted before announcement model calls. See [monitoring behavior and storage](MONITORING.md).

## Owner commands and persistent settings

The listener accepts commands only from the configured owner in the configured private chat. Forwarded buttons, other chats, other senders and commands addressed to another bot cannot export school data or change preferences.

| Command | Result |
| --- | --- |
| `/help`, `/start` | Russian command reference |
| `/model` | Effective explicit backend and model name |
| `/model local` | All three stages use the configured local model; no provider fallback |
| `/model openrouter` | Announcement processing uses OpenRouter (`cloud` internally) |
| `/model default` | Delete the saved override and use the environment default |
| `/originals` | Download the latest saved check containing new announcements |
| `/originals YYYY-MM-DD` | Download every announcement loaded on the specified Warsaw calendar day |

`bot_preferences` stores the selected backend per owner chat. Preferences survive service and computer restarts. They contain no bot token, password or conversation history. The effective precedence is: explicit CLI `--backend`, saved chat preference, `SUMMARY_BACKEND`, then OpenRouter (`cloud`). Model names and provider credentials remain in the private environment file. A preference applies when the next processing run starts; it does not rewrite queued digests, interrupt inference or resend history. Private messages and grades remain outside LLM processing.

## Originals button

With `TELEGRAM_ORIGINALS_ENABLED=true`, each collection of newly detected announcements gets an immutable snapshot before filtering. The digest carries **«Загрузить исключённые сообщения»** and **«Загрузить все сообщения»**. The first exports excluded originals with their saved Polish reasons; the second exports every original in the check. If every announcement is excluded or fails processing, a separate availability card provides both buttons. Raw announcement notifications can carry the same button. `ANNOUNCEMENT_MODE=paused` holds automatic availability cards as well.

The button refers to its specific check, with all originals in the all-messages export and only binary exclusions in the excluded export. It never silently expands to the entire database. A digest combining several checks gets a separate button for each collection. `/originals` is a shortcut for the latest collection, not the latest digest or entire history. Checks with no new announcements do not create an empty collection.

The UTF-8 TXT file preserves saved titles, dates, authors, audience, links and complete original announcement bodies. It uses no LLM, filtering, shortening or translation. It exports saved text; linked attachments are not downloaded. Large exports are split at Unicode boundaries into documents of at most 8 MiB; joining their contents reconstructs the complete export. No plaintext export files are written to disk by the listener, but snapshots and queued document bodies remain sensitive data inside the private database.

When enabling the feature on an existing installation, make the latest stored announcement batch available without scraping, LLM processing or replaying historical digests:

```sh
bash telegram.sh originals-latest
bash telegram.sh deliver-replies
```

This activation command can only reconstruct the latest batch represented by the existing `scraped_at` timestamps. Older checks are not retroactively reconstructed. Future new announcements are captured automatically in the same transaction as their notification jobs.

## Load dates and daily exports

Every message, announcement and current grade snapshot has a `loaded_at` timestamp in UTC (`YYYY-MM-DD HH:mm:ss`). It records when the collected entity was saved locally, independently of its publication date or Telegram delivery time. A successful collection uses one timestamp for all records it saves. Repeated unchanged scrapes retain the original timestamp. Messages and announcements keep their first load time; when a grade subject snapshot changes, its replacement gets a new load time. Queued grade changes keep their existing immutable notification text and creation timestamps.

Existing message and announcement dates are recovered from `scraped_at`; grade snapshot dates are recovered from `observed_at`. Migration only fills missing load timestamps from valid known values. It does not label old data as newly loaded, alter source content or acknowledge delivery. If an imported historical record has no usable timestamp, its date remains unknown rather than being fabricated. Newly inserted entities always receive a load timestamp, including older importers that omit the new column.

Example:

```text
/originals 2026-12-14
```

This command exports every stored announcement loaded during that day in **Europe/Warsaw**, from midnight inclusive to the next midnight exclusive. UTC storage and the host's timezone do not change the result. Summer and winter time are handled explicitly. The date must be a real calendar date in `YYYY-MM-DD` form; invalid dates return usage, and an empty day returns a short no-results reply. The date is not the announcement's publication date.

Daily exports combine all checks on the requested day and include excluded, held, delivered and baseline announcements. They also work for records stored before original-download collections were introduced. Existing immutable snapshots supply original text when available; older records use the saved source text. Archived snapshots remain exportable if their source row was removed. Every item includes a separate `Data pobrania` field showing Warsaw time and its UTC timestamp. The file name contains the complete requested date.

Requesting a day does not scrape Librus, call an LLM, create historical availability cards or change notification acknowledgements. A pending export of the same day is reused; uncertain uploads still require manual review. After a successful export, another explicit request may download a fresh copy. The no-argument `/originals` command and existing buttons retain their per-check scope.

## Listener service

For Docker installations, use [Docker operations](DOCKER.md). The same `librus-telegram.service` controls a Compose container instead of the native process. The commands below describe a native installation; do not reinstall the native unit over a working Docker deployment.

```sh
sudo python3 scripts/install-telegram-listener.py --user "$USER" --install
systemctl status librus-telegram.service
journalctl -u librus-telegram.service --since today
sudo systemctl restart librus-telegram.service
```

For inspection without installation:

```sh
python3 scripts/install-telegram-listener.py --user "$USER" --prepare /tmp/librus-telegram-units
```

The system service runs as the non-root checkout owner, starts at boot and restarts after failure. The installer validates the unit before installation. It enables the service and preserves an existing unit once as `.service.previous`. Reinstall after editing the unit template; restart after changing the environment file. `.env.school` takes precedence over `.env`. The bot command menu is registered for the owner chat at startup.

The listener uses Telegram long polling, not a webhook, and refuses to replace an existing webhook. Use a dedicated bot. It does not scrape Librus or call any LLM. A separate receiver lease and shell lock prevent two listeners; a shared renewable sender lease serializes network sends with scheduled collection. Commands can be saved while the collector is busy; replies wait for that sender to finish. Do not run `discover-chat` while the listener is active.

The laptop must be awake and online to answer commands. The listener does not inhibit sleep or change the weekday 15:40 wake timer. It resumes polling when the computer wakes. Telegram only retains pending updates for a limited time (currently no longer than 24 hours), so commands sent during a long offline period may need to be sent again. See the [official update documentation](https://core.telegram.org/bots/api#getting-updates).

## Durability and duplicate handling

SQLite stores snapshots, button bindings, callback receipts, polling offsets, preferences and the delivery queue. A received command changes settings and queues its reply in the same transaction as its offset. A button click saves its callback receipt and document request before acknowledging the click. A crash before commit allows Telegram to redeliver the update; a crash after commit resumes the saved queue.

Callbacks must match a known sent message with the corresponding button in the owner chat. Repeated callbacks do not create duplicate jobs, and a pending export for the same collection is reused. After a successful export, another deliberate click can request another copy. Export delivery never marks original announcements or LLM jobs delivered.

Each document part uses the existing persistent sender checkpoints. Confirmed parts are skipped after restart. Ambiguous sends are held as `uncertain` for manual review, including when a repeated button click arrives. Use the existing `retry-uncertain` or `confirm-received` commands only after checking Telegram. This avoids automatic duplicate uploads but cannot promise exactly-once delivery across an unknown network outcome.

Back up the private SQLite database using SQLite's backup API before migrations or maintenance. Keep backups private and ignored by Git; never copy the live database, environment files, private previews or exported school content into a public commit.

Automatic model selection is unsupported. `/model auto` is rejected without changing settings. Legacy saved `auto` preferences migrate once to OpenRouter, preserving explicit local/OpenRouter choices. Filter decisions and reasons are snapshotted per check in `announcement_collection_decisions`; later job changes do not rewrite these exports. A technical filter failure is not an exclusion.
