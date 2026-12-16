# Attendance and calendar selector inspection

Inspected on 2026-12-16 in an authenticated parent session using the Polish Librus UI. Both sections were opened successfully, and an individual attendance record and calendar event detail were inspected. These are verified discovery notes; automated collection and notifications for these sections are not implemented yet.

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
