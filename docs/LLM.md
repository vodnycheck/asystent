# Announcement model processing

## Active workflow

1. Filter every original announcement sequentially. The model returns only `include` or `exclude`, plus a Polish reason. When relevance is uncertain, include it rather than inventing unrelated recipients.
2. Shorten included originals sequentially in Polish.
3. Translate those short Polish drafts sequentially into Russian.

The script joins completed translations into a digest. There are no additional model extraction, verification or correction stages. Invalid responses and network/configuration failures are technical errors and remain saved for retry. Completed stages are persisted and cached. The original source is retained regardless of the filter decision.

See the [flow diagram](ANNOUNCEMENT_FLOW.md).

## Backend settings

Only `SUMMARY_BACKEND=local` and `SUMMARY_BACKEND=cloud` are supported; `openrouter` is the user-facing alias for cloud. `/model local` and `/model openrouter` save the choice in `bot_preferences`. `/model` shows the selected backend and active model; `/model default` restores the explicit environment setting.

Local uses `OLLAMA_URL` and `OLLAMA_SUMMARY_MODEL`. Cloud uses `OPENROUTER_API_KEY` and the configured primary `OPENROUTER_SUMMARY_MODEL`. No automatic backend switching, independent verifier or alternate-model fallback is used. Retained request timeouts, JSON validation and cloud budget reservations protect execution; they do not judge relevance or rewrite content.

The migration changes legacy `auto` preferences to cloud while preserving explicit local/cloud preferences. The deployed private environment is set explicitly to cloud. Credentials never enter source control or Docker build context.

## Storage and diagnostics

- `announcement_jobs`: original source, binary decision with `reason_pl`, Polish draft, Russian translation, workflow/stage progress and technical errors.
- `announcement_recipes`: profile, policy and the three Polish instructions used for a recipe.
- `llm_attempts`: provider/model, stage, request outcome, timing and reported usage.
- `llm_stage_cache`: completed model results, provider-reported model name and usage.
- Original collection/decision snapshots: full originals and the per-check excluded set, including reasons.

`llm preview` works on selected saved sources without queuing a digest or sending Telegram. `llm process` processes eligible pending jobs and queues script-assembled digests; delivery is separate. Explicit `requeue` is required for old held/excluded records. Changing a prompt does not resend historical messages.

## Historical evidence

Earlier evaluation reports describe an older multi-stage workflow and its observed errors. They remain historical records, not the current runtime contract. The user intentionally replaced that workflow with the simpler three-stage design. Output quality is controlled through the original-text export buttons and inspection of saved exclusion reasons.
