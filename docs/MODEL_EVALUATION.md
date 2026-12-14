# Model evaluation

## Scope

These are small source-based checks, not a representative accuracy benchmark. Offline tests validate control flow using mocked providers; live checks evaluate a few synthetic school announcements. Private school sources, reports and SQLite caches stay under ignored local paths. The local model uses four CPU threads and a 32,768-token configured context; timing comparisons are not controlled performance benchmarks.

No OpenAI model or the model powering the coding chat was invoked through an API for comparison. The coding agents reviewed outputs against source text manually. That is distinct from a repeatable model-to-model evaluation. Other installed models are not considered tested merely because their names appear in Ollama's catalogue.

## Earlier combined shortening and translation

| Model / route | Evidence from the earlier synthetic checks |
| --- | --- |
| Local `qwen3:8b` | Added mandatory attendance to a meeting announcement that did not require it. Its own verifier accepted the addition. Also inferred a schoolwide audience for an activity with unspecified recipients; a program guard held the item for review. Some Russian wording was unnatural. |
| OpenRouter `google/gemini-3.8-flash` | Correctly classified the four simple audience cases and detected the unsupported attendance obligation in the local draft. A correction removed it, and the recheck passed. This does not establish general accuracy. |
| Hybrid local generation plus cloud verification | Kept local generation, caught the observed factual addition with Gemini, and held unsupported audience decisions. |
| OpenRouter `anthropic/claude-sonnet-5.5` | Smoke requests confirmed availability and structured output; no complete quality comparison was performed. |

The four cases were a whole-school closure, an unrelated-grade cancellation, a target-grade meeting and an activity with unknown audience. Their final routing statuses reflected model decisions plus program guards, not raw model accuracy.

## Separate transformations

Recipe v3 uses distinct calls for Polish shortening and Russian translation. The translator receives only the shortened Polish text. An independent checker sees the full source, Polish draft and Russian result. Digest assembly uses code. This makes errors attributable to a particular transformation and keeps a mistaken summary from being confused with a translation error; it does not itself guarantee factual correctness.

Live synthetic reports for this version are kept privately under `reviews/`. Record actual models, stage outcomes, source fidelity, unsupported obligations, audience scope and corrections when comparing runs. Keep generated prose separate from the reference judgment.

### Recipe v3 check on 2026-12-14

Separate coding subagents updated and ran the offline tests and independently ran the live synthetic checks. All 42 offline tests passed. Live checks used two sources: a target-grade meeting with a date, time and room but no attendance obligation; and a whole-school closure asking parents not to bring children. Production school records and Telegram were not used.

| Route | Observed source fidelity | Time for both cases | Reported cloud cost |
| --- | --- | --- | --- |
| Local `qwen3:8b` | Added mandatory attendance in the Polish meeting draft. Translation faithfully carried the false claim into Russian; the same local model's verification approved it. Closure facts were preserved, with awkward Russian wording. | About 113 seconds | USD 0; local compute cost not measured |
| Local `qwen3:4b-instruct-2507-q4_K_M` | Added an unsupported audience restriction in the meeting and invented mandatory parental presence during the school closure. Its own verification approved both outputs. Faster did not mean more accurate on these cases. | About 69 seconds | USD 0; local compute cost not measured |
| 8B generation plus Gemini verification | Detected the unsupported Polish attendance obligation, repaired the Polish draft, translated it in a separate call, then passed the recheck. The accepted closure retained awkward Russian wording. | About 11 additional seconds, reusing cached local generation; not total end-to-end time | USD 0.005844 |

Both local runs returned `ready` for both cases despite the noted factual errors. That internal status is not a reference accuracy score. Splitting shortening and translation made the error's origin clear, but did not make local self-verification dependable. The current production route keeps independent cloud verification; the local model selection was not changed on the basis of two cases.

Private reports are `reviews/staged-synthetic-local.json`, `reviews/staged-synthetic-local-4b-instruct.json` and `reviews/staged-synthetic-hybrid.json`. Only the configured 8B hybrid route was cloud-verified in this check; the 4B outputs were manually reviewed. No direct OpenAI/chat-model API benchmark was performed.
