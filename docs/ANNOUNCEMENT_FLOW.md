# Announcement processing flow

The active workflow has exactly three model stages. Each phase processes announcements one at a time: finish filtering the batch, then shorten included items, then translate their drafts.

```mermaid
flowchart TD
  A[New announcements: original text and load date in SQLite] --> B[1. Filter each original: include or exclude]
  B -->|Exclude| X[Save decision and Polish reason]
  B -->|Include| C[2. Shorten each included original in Polish]
  C --> D[3. Translate each Polish draft into Russian]
  D --> E[Script joins translated items into one digest]
  E --> F[Durable Telegram delivery]
  A -. All original texts .-> G[Download all announcements from this check]
  X -. Original texts and saved reasons .-> H[Download excluded announcements from this check]
  G --> F
  H --> F
```

There is no extraction call, audience-review call, LLM verification, repair cycle or semantic review category. Basic response/schema validation remains: an invalid or failed API result is a technical error, never a successful exclusion. Successful intermediate stages are persisted so a failed translation does not require repeating filtering or shortening. No model assembles the digest.

## Explicit model selection

- `/model local`: all three stages use the configured Ollama model.
- `/model openrouter`: all three stages use the configured primary OpenRouter model.
- `/model`: show the chosen backend and model without changing it.

There is no `auto` backend or cross-provider fallback. Settings survive restarts. On upgrade, the former auto preference is explicitly migrated to OpenRouter; existing local/OpenRouter choices are preserved.

## Auditing

The binary decision, `reason_pl`, originals, publication/load dates and per-stage provider/model records remain in SQLite. An immutable per-check decision snapshot determines excluded exports, even if a job is later reprocessed. Both buttons are available for the associated check, including when every announcement is excluded. Empty exclusions produce a clear reply. Old all-originals buttons and `/originals YYYY-MM-DD` remain supported.

Previous complex-workflow records are retained for audit. Historical review items and previously delivered digests are not silently requeued or resent when this version starts. A deliberately requeued item uses the new three-stage workflow.
