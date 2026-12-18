# Current runtime contract (2026-12-18)

The user replaced the earlier complex announcement pipeline with exactly three sequential batch phases: binary filtering with saved Polish reason, Polish shortening, then Russian translation. The script assembles the digest. There is no active semantic review category, extraction, verification or repair stage.

Only explicit local or OpenRouter backends remain. Legacy auto preferences migrate to OpenRouter; the private runtime environment is explicitly cloud. Two per-check buttons export excluded originals with reasons or all originals. Old job history and sent delivery checkpoints remain preserved; historical held jobs are not silently resent.

The sections below retain earlier plans and validation history. Statements about auto routing, review guards and multi-stage verification describe superseded implementations.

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

- [x] Add Telegram delivery to the local change feed.
- [x] Read the bot token and destination chat ID from local secrets; never commit them.
- [x] Send only undelivered changes, checkpoint confirmed message parts, honor rate limits, and hold ambiguous sends for review instead of blindly resending.
- [x] Format separate alerts for new messages, announcements, and grade changes.
- [x] Add local queue preview, recipient verification, and setup documentation.
- [x] Configure the real bot token and recipient, verify live delivery, and confirm a second delivery run sends nothing again.
- [x] Add owner-only `/help`, `/model` and `/originals` commands, with a durable polling listener and chat-scoped command menu.
- [x] Persist the selected local/OpenRouter/auto mode in SQLite across restarts; remember settings only, without conversation history.
- [x] Attach original-announcement downloads to their specific check, including excluded and held sources; retain immutable snapshots and persistent document delivery checkpoints.
- [x] Provide a separate originals button when no digest is produced, and document listener installation and uncertain uploads.
- [x] Store a common UTC `loaded_at` field for messages, announcements and grade snapshots, preserving known historical dates.
- [x] Support `/originals YYYY-MM-DD` for all announcements loaded on a Warsaw calendar day, including multiple checks, filtered sources and older baseline records.

## LLM announcement processing

- [x] Add local Ollama and OpenRouter routing using the settings contract from `yt-transcript`, including explicit local-only mode and bounded cloud fallback.
- [x] Filter announcements and combine verified Russian summaries into one digest. Private messages and grades bypass LLM processing and retain their existing formats.
- [x] Preserve original records; store immutable queued sources, classifications, summaries, evidence, caches and request usage separately.
- [x] Make processing and cloud routing configurable, with conservative paid-request reservations and no automatic replay of failed paid attempts.
- [x] Separate Polish extraction, filtering, Russian-summary and verification instructions. Treat source content as untrusted data and validate exact quotations.
- [x] Use cloud verification for configured auto mode, allow one source-based correction with a second check, and preserve explicit local-only mode.
- [x] Split Polish shortening and Russian translation into separate calls; give translation only the short Polish draft and assemble the final digest in code.
- [x] Move the target grade into `STUDENT_GRADE`, with optional `STUDENT_CLASS`; do not assume a class letter or keep historical grade values in active rules.
- [x] Deliver messages and grade changes before inference, retain failed/uncertain announcements, and checkpoint digest delivery by member and Telegram part.
- [ ] Complete parent review of the Polish policy, prompt wording and treatment of ambiguous notices; see [policy review](POLICY_REVIEW.md).
- [ ] Observe a scheduled real-world LLM digest and review factual accuracy against the source.

### Recovered OpenClaw relevance policy

Recovered on 2026-12-14 from the original Windows installation. The detailed rules are in `.openclaw/workspace/skills/librus-watcher/SKILL.md`; the data flow is corroborated by `workspace/memory/projects/librus-watcher/README.md`. The active `LibrusWatcher-DailyCheck` prompt in `.openclaw/cron/jobs.json` confirms verbatim private-message forwarding and Russian summaries relevant to the student and parents. Its historical grade setting has been superseded by the parent's current profile in ignored configuration. The implemented version is [the Polish policy](../config/announcement-policy.pl.json).

**Private messages**

- Forward every new private message directly from the stored source fields, without LLM processing, summarization, rewriting, or translation.
- Preserve sender, date, subject, full body, and link. The original field labels are `Wiadomość od`, `Data`, `Temat`, and `Link`.
- The original format groups messages into one Telegram message. Adapt this to Telegram size limits through the existing delivery queue without losing or altering source text.

**Announcements: include**

- Announcements addressed to all parents or the whole school.
- Announcements explicitly addressing the configured `STUDENT_GRADE` or `STUDENT_CLASS`.
- Practical information: cancelled classes, schedule changes, payments, and events.
- Health and safety announcements.

**Announcements: exclude**

- Announcements addressed exclusively to other grades or classes.
- Contest or olympiad results without participation of the configured grade/class.
- Sports achievements, medals, or championships without participation of the configured grade/class.

**Announcement digest**

- Compose one digest in Russian. For each included announcement, provide its title, publication date, author, link and a short factual Russian summary.
- Preserve the original announcement separately; filtering controls notifications rather than collection or retention.

**Implementation and confirmation tasks**

- [x] Recover the detailed policy and compare it with the original project notes and scheduled-job prompt.
- [x] Apply the parent's current target grade through ignored local configuration; leave the class letter unset unless supplied explicitly.
- [ ] Confirm the proposed precedence: whole-school scope overrides other-class mentions, while practical notices explicitly limited to unrelated classes are excluded. Ambiguity is retained for review.
- [x] Restore filtering and Russian digest generation using a versioned configurable policy; keep private messages independent.
- [x] Retain the existing grade-change format without LLM processing.
- [x] Store the decision, Polish reason, policy recipe and generated summary separately from source records.
- [ ] Review live model decisions against relevant and irrelevant examples, including whole-school closures, target-grade events, unrelated-class notices and competition results.
- [x] Retain the current silent behavior when there are no updates.
- [x] Keep per-record delivery acknowledgements; composing or processing a digest does not mark its sources delivered.

The older scheduled-job backup requested Russian translation of private messages, but the detailed skill and active job both explicitly require verbatim forwarding. The recovered plan follows those matching instructions. No original credentials, destination identifiers, or student records are copied into this document.

## Operational follow-up

### Docker deployment

- [x] Package Node.js, Chromium and production dependencies in a non-root image with a source allowlist excluding all private files.
- [x] Run the bot and one-shot collector through Compose, using a shared private SQLite directory and a read-only credentials secret.
- [x] Prepare an installer that stops the native receiver before migrating state with verified SQLite backups and preserves the weekday Warsaw wake timer and host sleep inhibitor.
- [x] Make database inspection and private LLM previews work outside the source directory; document operations and rollback in [Docker operations](DOCKER.md).
- [x] Verify image build, isolated non-root/read-only browser and SQLite checks, full offline tests and existing local-model connectivity.
- [x] Complete administrator-authorized cutover and a real collection through the Docker system service before marking deployment complete.

Docker preparation on 2026-12-16 passed 126 offline tests, including seven Docker/migration regressions. All 112 portable application tests also passed inside the final image with networking disabled and only public synthetic test files mounted. An isolated container launched Chromium, verified SQLite WAL transactions and integrity, confirmed its root filesystem was read-only and ran as UID 1000. A separate temporary Compose project proved that a collector's nonzero exit is preserved without stopping its independent bot service. The real configured Ollama endpoint and model were reachable from the Docker network without requesting inference or sending school text. Nested-directory build-context rules were additionally checked using synthetic scratch builds; unknown files are excluded even inside reopened source directories.

The administrator-authorized cutover completed on 2026-12-17. An initial preflight correctly stopped before touching native services when pkexec inherited an unreadable root working directory. Both the installer and Compose wrapper now enter the checkout explicitly; all 126 tests passed again with that regression covered. Migration verified all 20 SQLite table fingerprints and retained a private backup. Post-start comparison confirmed that all 11 existing messages, 168 announcements and original-download snapshots were unchanged, settings matched, polling offsets did not move backward and all 20 previously confirmed Telegram parts retained their checkpoints.

The installed Docker collector completed a real systemd run from 09:19:10 to 09:21:58 Europe/Warsaw with `Result=success` and exit code 0. Both containers used UID/GID 1000, read-only root filesystems and dropped capabilities. The host sleep/lid inhibitor was present during collection and released afterward. The healthy bot had no restarts. The run saved six new announcements and one changed grade snapshot; the grade notification and originals availability card were confirmed delivered, with no pending notifications or uncertain parts. The database then contained 11 messages, 174 announcements and 14 current grade snapshots, with integrity checking still successful. All 112 portable tests were rerun successfully in the exact deployed image.

All six new announcements were held by the unchanged LLM pipeline rather than a Docker failure: five lacked the evidence required by the existing audience guard, and one extraction returned no selected evidence. All six local extraction calls and five local filtering calls completed successfully, with zero processing errors. Their policy/profile/prompt recipe already existed in the pre-migration backup. No digest or translation was generated for these held records; their complete originals remained available. The weekday timer stayed enabled with `WakeSystem=true`, `Persistent=true` and its next check at 15:40 Europe/Warsaw that day. Actual firmware-supported wake from suspend still requires observation.

### Attendance and next-day calendar monitoring

- [x] Open Frekwencja and Terminarz in the live authenticated Polish UI and inspect list/detail selectors; see [selector inspection](SITE_SELECTORS.md).
- [x] Collect attendance records by their stable detail IDs, with a separate initial baseline and `loaded_at`; notify new lateness and absence records without replaying existing term history.
- [ ] Validate unexcused/excused variants, later corrections and the extracurricular visibility scope.
- [x] Collect all Terminarz entries for tomorrow in Europe/Warsaw, including entries without a detail link, meetings and substitutions; handle month/year boundaries.
- [x] Send deduplicated next-day reminders through the persistent Telegram outbox, preserving descriptions and eligibility conditions without announcement LLM filtering.
- [x] Add synthetic extraction/queue tests and verify a live read before enabling these notifications.

### Monitoring and announcement follow-up: 2026-12-17

The 15:40 scheduled run completed successfully but found no new messages or changed grade snapshots. Its two new announcements were both held for audience review; only the originals availability card was delivered. This exposed two separate gaps: completed checks had no all-section report, and attendance/calendar selectors had been researched without implementing collection.

Attendance, tomorrow's calendar and durable run reports are now implemented. Read-only live checks found 55 attendance marks, including lateness and excused absence, three plain calendar entries for December 18, a detail-backed December 17 event with a complete description, and a valid empty January 1 view after atomic month/year navigation. Synthetic Chromium fixtures cover tooltip parsing, nested calendar rows, full descriptions, missing layouts and month/year submission. Attendance version history and reminders use transactional SQLite writes and outbox checkpoints.

A real Docker collection from 16:26:09 to 16:26:40 Europe/Warsaw completed with exit code 0. It saved and delivered one new private message, established a quiet baseline of 55 attendance records, delivered three calendar reminders for tomorrow and delivered its collection report. All 14 grade subjects were checked with no changes. The queue then had zero pending notifications and zero uncertain parts. SQLite integrity was OK, and all 11 previous message rows, 176 announcement rows and 14 grade rows matched the pre-change backup exactly. No historical attendance alerts were sent.

The full host suite passed 154 tests, with four Chromium-only tests skipped on the host. All 144 portable tests passed inside the final Docker image, including those browser tests. The sender now retries pending school alerts and reports from the polling loop without running announcement models, and failed reprocessing retains its source IDs for reporting.

Announcement filtering now retains the entire source, recognizes explicit class activities and ranges, and can request one independent cloud audience decision before a separate full-source verification when the selected mode and configuration permit it. Polish prompts clarify that the numeric profile is the actual school grade. Explicit local mode remains local; uncertain decisions are reported, not silently discarded. A final-code local preview of three previously held explicit-class notices produced one exclusion, two held decisions and no processing errors. The two held notices were subsequently excluded by the cloud preview. Source scope checks show one notice restricted to two unrelated classes and one explicit unrelated-class outing; the local verifier disagreement is not evidence that these were genuine mixed-audience notices. This is measured improvement, not evidence that local filtering is generally reliable.

- [x] Obtain explicit approval for the isolated OpenRouter preview of 14 held announcements after automatic approval review requested specific consent. The preview uses a private snapshot; production requeue and historical Telegram delivery remain out of scope.
- [x] Complete the initial 14-item cloud preview: five ready candidates, five exclusions and four held decisions. Independent source review found two factual/date issues and one institutional-initials issue in the candidates; these initial candidates are not treated as final validated output.
- [x] Add recipe v5 date anchoring, causal-modality and Latin-initials guards, entering the existing single repair/recheck cycle.
- [x] Re-evaluate the three affected candidates under recipe v5: three ready, no processing errors; nine fresh cloud calls reported USD 0.01594275 against a USD 0.278338 conservative reservation. Six source-table fingerprints remained unchanged in both the snapshot and production database. Keep initial/corrected/merged reports private and separate.
- [x] Independently review and accept the three corrected cloud candidates; preserve the distinction between their targeted v5 reruns and the other earlier evaluations.
- [x] Finish a bounded two-item auto-mode comparison: one ready and one exclusion, no errors; local translation required one cloud correction/recheck. Four local and five cloud calls reported USD 0.01363875 against a USD 0.183846 reservation. Source fingerprints remained unchanged. A subsequent independent audit found an omitted pending-date qualification and missing date evidence in the ready auto sample. Its model-approved result is not accepted as fully grounded. Recipe v6 adds deterministic pending-date and numeric-evidence guards, using the existing single repair cycle; a fresh paid auto rerun remains pending. This selected sample is not a general accuracy guarantee.
- [ ] Obtain separate approval before requeuing or delivering these historical preview candidates; previews have not changed production jobs or Telegram delivery.
- [ ] Compare the approved cloud results, review remaining ambiguous cases with the parent, then reprocess eligible unsent jobs and verify the resulting digest and outbox checkpoints.

### Remaining operational follow-up

- [x] Add structured run summaries and alert on authentication failures or scraper layout changes.
- [ ] Document backup, retention, and deletion of the local database.
- [x] Replace cron with a system timer at 15:40 Europe/Warsaw on weekdays, with wake from suspend and catch-up after power-off.
- [ ] Observe a scheduled run that wakes the laptop from actual suspend; the timer is installed with `WakeSystem=true` and `Persistent=true`.

### Scheduled-run incident: 2026-12-15

The 15:40 timer fired, but the service failed before starting the scraper. `systemd-inhibit` ran as the checkout owner and logind required interactive authentication for the requested sleep/lid inhibitor. Attempts at 15:42 and 15:44 failed the same way, after which the retry limit stopped further attempts. No school records were collected by those attempts, so Telegram had no new notification jobs.

The service template now runs only the system-owned inhibitor with system privileges, then executes `runuser` to drop to the checkout owner before opening project scripts, credentials, the database or Chromium. The installer checks both executable paths. The wake timer and retry policy are unchanged. The rendered units passed `systemd-analyze verify`.

Seven new offline checks verify the rendered privilege-drop chain, private umask, unchanged wake/calendar/retry configuration, absence of root-loaded project credentials, rejection of a root scraper owner and shell syntax. The full offline suite passes 119 tests. A manually started catch-up collection saved three new announcements, with no new messages or changed grade snapshots; classification and delivery are tracked separately in the database.

The manual catch-up completed successfully at 17:26 Europe/Warsaw. One announcement was excluded and two were retained for audience review, so no Russian digest was generated. The availability card for all three originals was confirmed delivered; the notification queue contained no pending or uncertain parts.

After administrator authentication, the corrected system unit was installed and exercised through systemd from 18:48:56 to 18:50:37 Europe/Warsaw. The service completed with `Result=success` and exit code 0. While it ran, the sleep/lid inhibitor was present and process inspection confirmed that the scraper and Chromium used UID/GID 1000, with only the system-owned inhibitor and privilege-drop wrapper running as root. The inhibitor was released on completion. The run collected two additional announcements and delivered their originals availability card; all five announcements collected that day remain stored, with one excluded and four held for review. The Telegram listener was also restarted successfully, activating the date-based originals command and updated owner menu. The timer remains enabled for 15:40 Europe/Warsaw on weekdays; a real wake from physical suspend is still a separate pending check.

## Latest verification

- A clean baseline run saved 10 private messages with full text, 155 announcements with content, and 14 grade snapshots in an isolated local database.
- A second run against the same snapshot found no changes and produced no undelivered items.
- The repository excludes credentials, the local database, and run logs.
- Twelve synthetic Telegram tests cover per-record acknowledgements, partial sends, rate limits, ambiguous outcomes and manual confirmation, grade snapshot history, disabled delivery, missing message bodies, Unicode splitting, sanitized API errors, and sender locking. No real Telegram messages were sent during these tests.
- A live Librus collection with Telegram disabled successfully saved a new announcement and queued it for later delivery.
- Live Telegram verification on 2026-12-14 delivered seven queued notifications (one private message and six announcements). The immediate second delivery run sent zero messages and the queue was empty.
- The initial LLM implementation on 2026-12-14 passed 38 offline tests with synthetic sources and mocked APIs, including full source coverage, independent verification, one correction, provider fallback bounds, paid reservations, direct-message/grade isolation and digest delivery recovery.
- Live checks reached local `qwen3:8b`, OpenRouter `google/gemini-3.8-flash` and the configured `anthropic/claude-sonnet-5.5` fallback. Four synthetic cases exercised whole-school inclusion, unrelated-class exclusion, target-grade inclusion and unknown-audience review. The hybrid check caught and corrected a local-model attendance obligation absent from the source. These examples do not establish general model accuracy; explicit local-only verification missed that factual error before the stronger verifier was introduced.
- OpenRouter rejected an early fallback smoke request because `temperature` was unsupported with strict provider parameter requirements. Removing that parameter made the same configured fallback usable. Successful cloud requests in the synthetic verification database reported about USD 0.031; one failed request had unknown billing. Reservations and reported charges remain distinct.
- The pre-LLM database was backed up. SQLite integrity checking succeeded and all original source-table values remained unchanged after preview processing. No historical announcements were resent during LLM verification.
- A private preview of three recent saved announcements held all three for audience review, including a cancellation notice whose whole-notice exclusion was rejected by the then-used cloud verifier. This records the verifier outcome, not a confirmed mixed audience. The immediate repeat used cached stages only. Preview results are local and do not enqueue or deliver historical records.
- Recipe v3 separates Polish shortening and Russian translation, retains the Polish draft, independently checks both transformations and assembles the digest in code. Subagents ran 42 passing offline tests and two-case live checks with local Qwen 8B, local Qwen 4B Instruct and the 8B/Gemini hybrid. Both local models invented unsupported requirements that their own verification accepted. Hybrid verification detected and corrected the observed 8B error. See [model evaluation](MODEL_EVALUATION.md) for limits and actual measurements; two cases are not a general accuracy benchmark.
- The Telegram commands and originals implementation passed 93 offline tests with synthetic SQLite records and fake APIs. Coverage includes owner authorization, per-check scope including excluded sources, immutable snapshots, Unicode document splitting, command/settings persistence, duplicate updates and callbacks, callback commit-before-acknowledgement, receiver/sender leases, uncertain uploads and CLI backend precedence. A separate CLI process confirmed explicit local mode overrides a saved cloud preference without changing that preference. No real API calls or credentials were used in these tests.
- Before enabling original downloads, the live database was backed up using SQLite's backup API. Integrity checking passed, and hashes of every row in the message, announcement and grade source tables remained unchanged. A real availability card and a complete original TXT document from the latest stored announcement batch were delivered to the configured owner chat and checkpointed. These live API checks are separate from the offline test suite. The listener unit also passed `systemd-analyze verify` outside the restricted sandbox.
- The Telegram listener was installed, enabled and confirmed running with zero restarts. Startup registered the owner command menu. A real button callback queued and delivered its original document, and a real command reply was delivered; the queue was empty afterward with no uncertain parts. An expired callback acknowledgement did not prevent the already committed export from being delivered. The existing weekday collection timer remained enabled with its next run at 15:40 Europe/Warsaw.
- Load-date changes passed 112 offline tests, including 19 new tests for timestamp migration, grade snapshot updates, timezone offsets, leap dates, Warsaw midnight, 23-hour and 25-hour DST days, historical daily exports, multiple checks, filter statuses, command validation and duplicate requests. A migration edge case for schemas without legacy timestamp columns was found and corrected. The live database was backed up before migration; all 11 messages, 161 announcements and 14 grade snapshots received known historical load timestamps. Integrity checking passed and every pre-existing source field remained unchanged. Local daily-export checks matched all 155 announcements loaded on 2026-12-13 and all six loaded on 2026-12-14, without sending or reclassifying historical records.

### Final validation checkpoint

The approved cloud preview and targeted corrections retain five accepted candidates, five exclusions and four policy-review items. Total reported cloud usage was USD 0.12959775; conservative reservations across three separate capped runs were USD 2.121336, which are not charges. Production source records, historical jobs and Telegram deliveries were not changed by the previews. Private reports are retained under the ignored data reviews directory. No model requests are left running. Recipe v6 closes the newly observed deterministic guard gaps with synthetic tests; the auto-mode example still requires a fresh live validation before claiming a successful end-to-end accuracy result.
