# Telegram commands and original announcements

## Owner commands and persistent settings

The listener accepts commands only from the configured owner in the configured private chat. Forwarded buttons, other chats, other senders and commands addressed to another bot cannot export school data or change preferences.

| Command | Result |
| --- | --- |
| `/help`, `/start` | Russian command reference |
| `/model` | Effective processing mode, model names and verification route |
| `/model local` | All announcement stages use the configured local model; no cloud fallback or cloud verification |
| `/model openrouter` | Announcement processing uses OpenRouter (`cloud` internally) |
| `/model auto` | Routing follows local limits, cloud fallback and configured verification |
| `/model default` | Delete the saved override and use the environment default |
| `/originals` | Download the latest saved check containing new announcements |

`bot_preferences` stores the selected backend per owner chat. Preferences survive service and computer restarts. They contain no bot token, password or conversation history. The effective precedence is: explicit CLI `--backend`, saved chat preference, `SUMMARY_BACKEND`, then `auto`. Model names, provider credentials and verification policy remain in the private environment file. A preference applies when the next processing run starts; it does not rewrite queued digests, interrupt inference or resend history. Private messages and grades remain outside LLM processing.

## Originals button

With `TELEGRAM_ORIGINALS_ENABLED=true`, each collection of newly detected announcements gets an immutable snapshot before filtering. The digest carries **«Загрузить оригиналы объявлений»**. If every announcement is excluded, held for review or fails processing, a separate availability card provides the button. Raw announcement notifications can carry the same button. `ANNOUNCEMENT_MODE=paused` holds automatic availability cards as well.

The button refers to its specific check, including all excluded and held announcements in that collection. It never silently expands to the entire database. A digest combining several checks gets a separate button for each collection. `/originals` is a shortcut for the latest collection, not the latest digest or entire history. Checks with no new announcements do not create an empty collection.

The UTF-8 TXT file preserves saved titles, dates, authors, audience, links and complete original announcement bodies. It uses no LLM, filtering, shortening or translation. It exports saved text; linked attachments are not downloaded. Large exports are split at Unicode boundaries into documents of at most 8 MiB; joining their contents reconstructs the complete export. No plaintext export files are written to disk by the listener, but snapshots and queued document bodies remain sensitive data inside the private database.

When enabling the feature on an existing installation, make the latest stored announcement batch available without scraping, LLM processing or replaying historical digests:

```sh
bash telegram.sh originals-latest
bash telegram.sh deliver-replies
```

This activation command can only reconstruct the latest batch represented by the existing `scraped_at` timestamps. Older checks are not retroactively reconstructed. Future new announcements are captured automatically in the same transaction as their notification jobs.

## Listener service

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
