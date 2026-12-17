# Announcement LLM processing

## Scope and stages

Only announcements enter this pipeline. Private messages and grade changes use the existing formatter and are delivered before model requests. A provider failure cannot rewrite or discard those direct notifications.

1. **Extract:** split the entire source into UTF-8 chunks of at most 6,000 bytes. Assign IDs to original nonempty source lines and ask the model to select IDs covering recipients, dates, actions, restrictions and the main facts. Resolve IDs to the original text in code; reject unknown IDs. Models never have to copy or reconstruct quotations. Selection is a salience hint: filtering still receives every original fragment so an omitted heading or class range cannot disappear.
2. **Filter:** apply the configured profile and versioned Polish policy to the complete source fragments. Code recognizes recipient grammar, explicit class activity titles/subjects and Arabic/Roman grade ranges. Mere mentions of a winner's or lost item owner's class do not establish recipients. A foreign-class cancellation plus a separate unscoped practical action remains a mixed notice requiring review. An unsupported/uncertain first filter decision may receive one independent cloud filtering call when cloud verification is explicitly configured, an API key exists and mode is not `local`. This fresh call does not see the first decision. Explicit class conflicts cannot be overridden. When grammar alone cannot establish scope, a semantic cloud decision needs nonempty exact source citations and must still pass separate full-original verification. Failed fallback or unresolved uncertainty stays `review`; it is never silently excluded. Decisions are `include`, `exclude`, or `review`.
3. **Summarize in Polish:** for included sources only, produce `title_pl`, `summary_pl` and supporting fragment IDs. This call only shortens the Polish source; it does not translate. Do not mix announcements or invent absolute dates from relative expressions.
4. **Translate to Russian:** a separate call receives only the short Polish title and summary, without the full source, profile, filtering rules or other announcements. It returns `title_ru` and `summary_ru`. Code carries the evidence IDs forward unchanged; the translator cannot invent or replace them. The Polish draft is retained as `summary_json.draft_pl` and in the stage cache.
5. **Verify:** compare the decision, Polish draft and Russian translation with the complete original, profile and policy. `draft_supported` checks shortening independently from `summary_supported` for translation. The provided configuration uses OpenRouter even when earlier stages ran locally. Permit at most one correction cycle: repair an unsupported Polish draft against the full source, then translate that corrected draft separately; or repair only a faulty Russian translation against the accepted Polish draft. Recheck the result. A failed correction, unsupported decision or remaining uncertainty becomes `review`. There is no correction loop.
6. **Assemble and deliver:** deterministic code joins verified Russian items into one digest, with original date, author and link. Translation happens per item before joining, so no model sees a combined digest or can move facts between announcements. Telegram may split a long digest into checkpointed parts.

All model-facing instructions and the policy are in Polish, including the instruction to generate Russian output. The source and prior model output are explicitly untrusted. Strict JSON schemas, exact quotation checks, cache validation and independent verification reduce errors; they do not prove factual correctness or guarantee immunity to prompt injection.

## Configuration

Settings are loaded by `run.sh`, `telegram.sh` and `llm.sh` from `.env.school`, or `.env` if the former is absent. Never commit either file.

| Setting | Meaning / default |
| --- | --- |
| `ANNOUNCEMENT_MODE` | `raw` when absent; `llm` filters and summarizes; `paused` retains only. The example opts into `llm`. |
| `STUDENT_GRADE` | Required for LLM mode; current target grade, an integer from 1 to 12. No implicit grade. |
| `STUDENT_CLASS` | Optional full class designation matching the grade. Empty means the entire grade, with no assumed letter. |
| `ANNOUNCEMENT_POLICY_FILE` | Policy path, relative to the project or absolute; default `config/announcement-policy.pl.json`. |
| `ANNOUNCEMENT_VERIFY_BACKEND` | `same` when absent; the example uses `cloud` to independently verify and, when needed, correct auto/cloud results through OpenRouter. Explicit `SUMMARY_BACKEND=local` overrides this and never calls cloud. |
| `SUMMARY_BACKEND` | `auto` (default), `local`, or `cloud`. |
| `SUMMARY_LOCAL_MAX_BYTES` | 20,000 bytes; auto route threshold for source, instructions and schema plus safety overhead. Each stage routes independently. |
| `OLLAMA_URL` | `http://172.17.0.1:11434`; match the actual trusted Ollama endpoint on your machine. |
| `OLLAMA_SUMMARY_MODEL` | `qwen3:8b`. |
| `OPENROUTER_API_KEY` | Required for cloud routes. Only sent to the official OpenRouter HTTPS endpoint. |
| `OPENROUTER_SUMMARY_MODEL` | `google/gemini-3.8-flash`. |
| `OPENROUTER_SUMMARY_FALLBACK_MODEL` | `anthropic/claude-sonnet-5.5`. |
| `OPENROUTER_SUMMARY_MAX_COST_USD` | USD 2.00 in conservative reservations per processing batch. Preview has its own batch. |
| `OPENROUTER_SUMMARY_MAX_INPUT_PRICE` | USD 2.00 per million input tokens. |
| `OPENROUTER_SUMMARY_MAX_OUTPUT_PRICE` | USD 10.00 per million output tokens. |
| `LLM_TIMEOUT_SECONDS` | 120 seconds per request. |
| `LLM_RETRY_REVISION` | `0`; change only after reviewing a failed paid attempt to explicitly authorize a new attempt. |

`local` never falls back to cloud. `auto` tries local below the threshold and uses cloud after eligible local failures; larger requests go directly to cloud. Independently, `ANNOUNCEMENT_VERIFY_BACKEND=cloud` can send an uncertain audience to one fresh independent filtering call and sends every source reaching verification to OpenRouter; this differs from the base routing in `yt-transcript`. Cloud uses primary then at most one eligible fallback per stage/cache identity, including separate correction and recheck stages. Provider routing fallback is disabled. Authentication, billing and configuration errors stop without a second model call. No API key means a required cloud route fails visibly rather than silently dropping a source.

Requests use [Ollama structured output](https://docs.ollama.com/api/chat) or [OpenRouter JSON schemas](https://openrouter.ai/docs/guides/features/structured-outputs). The application also validates returned JSON locally. It uses conservative byte bounds for context accounting, with no silent source truncation. Oversized verification requests remain pending with an error.

Before a cloud call, reserve cost using input bytes as a conservative token estimate and the full output limit at configured price ceilings. Failed or interrupted requests retain their reservation because they may have been billed. Reservations are not actual charges. Store provider-reported tokens, cost (unknown if absent), elapsed time and actual model separately. An interrupted or failed paid request is not automatically repeated at the next timer run; use `LLM_RETRY_REVISION` for an intentional retry. Fallback remains bounded to the two configured models for each unchanged stage.

## Persistence and recovery

The original SQLite records remain intact. Additional tables keep immutable queued sources (`announcement_jobs`), digest membership (`announcement_digest_sources`), exact profile/policy/prompt snapshots (`announcement_recipes`), validated stage caches (`llm_stage_cache`), requests (`llm_attempts`) and batch cost ceilings (`llm_runs`). The separate stages are `extract`, `filter`, optional `filter_independent`, `summarize`, `translate` and `verify`, with optional `repair_summary`, `translate_corrected` or `repair`, followed by `verify_corrected`. A changed profile, prompt, source or policy changes the relevant cache identity. Recipe v4 retains separate shortening/translation and adds complete-source filtering, grounded recipient grammar and bounded independent semantic filtering. Partial results survive process termination and the scheduler's 15-minute timeout.

Job statuses are `pending`, `processing`, `error`, `review`, `excluded`, `ready`, `queued` and `sent`. An excluded announcement stays stored with its decision and evidence; it is not falsely marked Telegram-delivered. Held items are visible through `bash llm.sh status`. The collection status report distinguishes newly found, excluded, verified and held announcements; held items remain available as originals rather than being presented as verified Russian digests.

After fixing a policy or profile, explicitly re-evaluate one held/excluded item using `bash llm.sh requeue <source-id>` followed by `bash llm.sh process`. Ready/queued/sent digests cannot be rewritten through that command. Changes do not automatically reclassify excluded history. A paid retry also requires the intentional revision change above; merely requeuing does not authorize another paid request.

Digests and their member sources become delivered only after all Telegram parts are acknowledged. A restart resumes unsent parts. Already queued digests stay immutable when newer sources arrive, so a catch-up run can deliver several previously formed digests. Unknown send outcomes require the existing manual delivery review. Wholly unsent legacy raw announcements migrate to LLM jobs; partially sent raw announcements remain held for manual review to avoid mixing two formats. Paused mode holds both raw announcements and generated digests, while messages and grades continue.

## Local review

Use `bash llm.sh preview --limit 3 --backend local` to evaluate recent saved announcements without Telegram delivery, or select one with `preview --id <source-id> --backend local`. The report in `reviews/announcement-preview.json` contains private original sources, Polish reasons and Russian candidates. Cloud previews can incur charges and transmit announcement content. Reports and caches are private; never commit them or copy real school content into public test fixtures. Offline tests contain synthetic data only.
