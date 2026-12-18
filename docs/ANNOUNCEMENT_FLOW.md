# Announcement processing flow

```mermaid
flowchart TD
  A[New announcement from Librus] --> B[SQLite: original text, ID and load date]
  B --> C[Select original quote IDs]
  C --> D[Determine audience and filter relevance]
  D -->|Include| E[Shorten in Polish]
  D -->|Exclude| X[Keep original and exclusion reason]
  D -->|Uncertain| R[Hold for review and report the reason]
  E --> F[Translate Polish draft into Russian]
  F --> G[Verify against full source and apply code guards]
  G -->|Pass| H[Join accepted items into one digest without an LLM]
  G -->|First failure| I[One correction cycle]
  I --> G
  G -->|Still unsupported after correction| R
  H --> J[Durable Telegram outbox with part checkpoints]
  J --> K[Telegram digest]
  B -. All originals, including excluded and held .-> O[Originals download button]
  O -.-> K
```

Audience decisions use the configured grade/class. Explicit recipient grammar is checked in code. If allowed by the selected backend and configuration, an independent cloud filter can resolve semantic uncertainty; explicit conflicts and mixed/unscoped notices remain held. Extraction is a salience hint: filtering and verification retain the complete original.

Polish shortening and Russian translation are separate model calls. Verification checks the full original, the Polish draft and the Russian translation. Programmatic guards additionally reject shifting relative dates, unsupported numeric evidence, omitted pending-date qualifications, increased certainty about causes and changed institutional initials. A failed result receives at most one correction cycle, followed by another verification. A still unsupported result is held; API/configuration errors are retained separately for later processing.

`local` keeps all calls local. `cloud` uses configured OpenRouter models. `auto` normally starts eligible calls locally and uses configured cloud fallback, audience review and verification. Model verification is not a guarantee of factual accuracy; the documented live previews exposed errors even after model approval.

Every collection reports included, excluded, held and failed counts. Original downloads and source storage do not depend on filtering success. Private messages, grades, attendance and calendar reminders bypass this announcement pipeline.
