# Attendance and calendar selector inspection

Inspected on 2026-12-16 in an authenticated parent session using the Polish Librus UI. Both sections were opened successfully, and an individual attendance record and calendar event detail were inspected. Automated collection and durable notifications are implemented in `school-monitoring.js`. A read-only Docker probe on 2026-12-17 validated the attendance extraction, full calendar detail extraction, tomorrow entries without detail links, and December-to-January navigation. The probe used a scratch database and sent no Telegram messages.

No credentials, student identifiers, teacher names, private comments, event descriptions or real record IDs are included here. Example routes use placeholders.

## Frekwencja

| Purpose | Observed selector or route |
| --- | --- |
| Navigation | `#icon-nb` |
| Attendance page | `https://synergia.librus.pl/przegladaj_nb/uczen` |
| Records in the attendance table | `table.center.big.decorated a.ocena[title][onclick]` |
| Extracurricular visibility filter | `select[name="ukryjPozalekcyjne"]` |
| Individual record | `/przegladaj_nb/szczegoly/<record-id>` |
| Detail table | `table.medium.decorated.center` |

The attendance table contains a row per date, with individual lesson marks and separate summary columns. Do not treat the summary counts as individual records. Each observed mark has `class="ocena"`, a readable `title` tooltip and an `onclick` handler opening its individual detail route. Extract the record ID from the route without evaluating the handler. Use that ID for deduplication rather than the date or row number.

The page legend identifies `Sp` as lateness, `Nb` as absence and `Zw` as exemption/release. Excused absences were rendered with `u`. Both lateness and excused absence marks were present during inspection. Unexcused absence and exemption detail variants were not individually opened; their exact variants still need validation during implementation.

The `title` contains labeled fields including `Rodzaj`, `Data`, `Lekcja`, `Temat zajęć`, `Nauczyciel`, `Godzina lekcyjna` and `Dodał`, with an optional `Komentarz`. The individual detail page is a label/value table containing `Rodzaj`, `Data`, `Przedmiot`, `Temat zajęć`, `Godzina lekcyjna`, `Nauczyciel`, `Czy wycieczka` and `Dodał`. Parse labels rather than fixed row positions. Treat tooltip HTML as data and convert it to text safely.

The extracurricular filter uses `1` for `TAK` (hide) and `0` for `NIE` (show). The inspected session initially hid extracurricular subjects. Make this scope explicit during implementation so an omitted record is not mistaken for a missing or deleted attendance event. The current view showed records across the school term; archive navigation is separate.

## Terminarz

| Purpose | Observed selector or route |
| --- | --- |
| Navigation | `#icon-terminarz` |
| Calendar page | `https://synergia.librus.pl/terminarz` |
| Month grid | `table.kalendarz.decorated.center` |
| Day container | `.kalendarz-dzien` |
| Day number | `.kalendarz-dzien > .kalendarz-numer-dnia` |
| Month | `select[name="miesiac"]` (values `1` through `12`) |
| Year | `select[name="rok"]` |
| Ordinary event metadata | `table.kalendarz td[title^="Nauczyciel:"]` |
| Ordinary events with a detail route | `table.kalendarz td[title^="Nauczyciel:"][onclick]` |
| Event detail | `/terminarz/szczegoly/<event-id>` |

The month and year selects belong to a form posting to `/terminarz` and use `onchange="this.form.submit();"`. Previous/next links have `prev(this);` and `next(this);` handlers. These controls and handlers were inspected; changing the month/year was not exercised in this inspection.

Resolve the complete event date from the selected year/month and the day container. A date shown inside the description, or `Data dodania`, is not necessarily the scheduled date. The individual event detail page explicitly provides `Data`, `Nr lekcji`, `Nauczyciel`, `Rodzaj`, `Przedmiot`, `Opis` and `Data dodania` as label/value rows. A tomorrow event was opened and its scheduled date was confirmed against the calendar cell.

The calendar also contains meeting entries and substitutions. Not every entry has an `onclick` handler or a `title` tooltip. In particular, observed substitution cells are plain text inside the day's nested table. Restricting extraction to clickable cells or `[title]` would lose these entries. Enumerate all visible entries within the target day and distinguish event/detail-backed records from plain substitution text.

Descriptions can contain eligibility conditions. Preserve them in notifications; an event visible in the student's calendar does not automatically mean that every student must perform the described task. Do not infer participation from the title alone.

## Requested monitoring behavior

- Attendance: establish an initial per-section baseline, then notify the owner about newly detected lateness or absence records. Retain the source ID, type, lesson/date details and local UTC `loaded_at`. Define how later corrections, such as an absence becoming excused, should be reported without creating duplicate alerts.
- Tomorrow: calculate the next calendar day in `Europe/Warsaw`, including month/year boundaries and daylight saving time. Report visible events, meetings and substitutions for that day, retaining their original descriptions and conditions. Reminders must depend on the scheduled date rather than whether the event was first loaded today.
- Reuse the durable Telegram outbox and part checkpoints, keep source data local, and deduplicate repeated checks. Attendance and calendar entries should bypass announcement relevance filtering and LLM processing unless the parent requests otherwise.
- Fail visibly on a missing section/grid or an expired session. An empty target day is valid; a login page or changed DOM is not an empty calendar.
- Validate extraction with synthetic fixtures and a live read before activating automatic notifications. This inspection itself did not add jobs, alter the school data or send attendance/calendar notifications.

## Implemented collection and delivery behavior

- Attendance explicitly sets `ukryjPozalekcyjne=0` (include extracurricular records). The live read returned 55 individual records with `sp` and `u` marks. The first successful collection establishes an attendance-only baseline without historical alerts. Later new lateness/absence records and corrections to relevant records create durable outbox notifications. A correction from absence to exemption is also reported.
- `school_attendance` keeps the stable source ID, original tooltip text, parsed fields, source date/type/lesson, first UTC `loaded_at`, and latest `updated_at`. `school_attendance_versions` retains immutable snapshots with their own UTC load time. An A → B → A change remains three observed versions; identical reruns create no new event.
- Calendar collection resolves tomorrow in `Europe/Warsaw`, sets year and month together, and enumerates nested leaf cells, including meetings and plain substitutions. Detail-backed entries are opened and their complete label/value fields are saved, including `Opis` and any eligibility conditions. A mismatched scheduled detail date fails visibly.
- The live read verified three plain entries for 2026-12-18, one detail-backed entry for 2026-12-17 including the complete description, and a valid empty calendar day after switching to 2027-01-01. No source text or identifiers are reproduced here.
- `school_calendar` stores each observed date/content version with original text, metadata, source link and UTC `loaded_at`/`last_seen_at`. A reminder key includes scheduled date, complete content fingerprint and an occurrence index for identical separate entries. Repeated runs do not resend the same reminder; edited content and the same content on a different date are separate reminders. Initial tomorrow entries are reported immediately; they are not suppressed by the attendance baseline.
- Both sections bypass announcement filtering and LLM processing. Source writes and outbox inserts commit atomically. The existing sender handles retries, multipart checkpoints and uncertain sends. Each section fails independently and is shown as an error in the daily collection report; a missing page is never presented as a successfully checked empty section.
- Collection checks the currently available attendance term, not historical archives. Missing attendance rows are not inferred to be deletions. Calendar monitoring reports tomorrow only; it does not crawl the full calendar history or announce cancellations. Full original text remains Polish.

## Regression coverage

`test/school-monitoring.test.js` covers first-section baseline, new records, corrections including A → B → A, transactional rollback, exact repeated-run deduplication, calendar changes, duplicate visible entries and Warsaw DST/year boundaries. `test/school-monitoring-dom.test.js` runs real Chromium against synthetic HTML and intercepted pages to cover tooltip HTML, plain nested calendar rows, login/layout failures, full detail descriptions and an atomic December-to-January form submission. All 13 tests passed inside the nonroot, read-only Docker image with network disabled.
