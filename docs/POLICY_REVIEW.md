# Announcement policy review

Status: implemented draft, awaiting the parent's editorial review. The live profile comes from ignored configuration; it is not encoded in these rules. Documentation is English; every instruction consumed by the models is Polish.

## Files to review

- [Filtering policy](../config/announcement-policy.pl.json): inclusion, exclusion and precedence.
- [Extraction instructions](../prompts/extract.pl.txt): exact quotations and complete source coverage.
- [Filtering instructions](../prompts/filter.pl.txt): evidence and uncertain cases.
- [Polish shortening instructions](../prompts/summarize.pl.txt): no translation in this call.
- [Translation instructions, written in Polish](../prompts/translate.pl.txt): translate only the short Polish draft into Russian.
- [Verification instructions](../prompts/verify.pl.txt): independently check shortening and translation against the full original.
- [Polish draft correction](../prompts/repair-summary.pl.txt): repair against the source before a separate translation.
- [Russian translation correction](../prompts/repair.pl.txt): translate the accepted Polish draft faithfully. Only one correction cycle is allowed, followed by another check.

## Proposed interpretation

| Case | Expected action |
| --- | --- |
| Whole-school or all-parent notice | Include, even when other grades are also mentioned. |
| Notice for the configured grade/class | Include. If class letter is unspecified, include the whole grade. |
| Practical schedule/payment/event notice restricted to unrelated classes | Exclude; a practical topic alone does not override the recipients. |
| Health or safety notice applying to the recipient or whole school | Include. |
| Competition results or sports honours without target-grade/class participation | Exclude when the source establishes the unrelated scope. |
| Audience or participation cannot be established reliably | Hold for review, with a Polish reason. An independent cloud decision can resolve a grammatical unknown only with exact source evidence and separate verification, when configured. A mentioned person's class or an activity name alone does not establish recipients. |
| No relevant new announcements | No announcement digest. Messages and grades still use their unchanged delivery path. |

The precedence for practical notices restricted to unrelated classes is an explicit interpretation of the recovered rules and should be confirmed during review. Ambiguous notices currently wait locally rather than arriving as unverified summaries; this behavior should also be reviewed.

## Output contract

One Russian digest contains a short translated title and one to three factual sentences for each included announcement. Original publication date, author and link are attached by code. No advice, inferred deadlines, inferred school year, assumed class letters or facts from another announcement may be added. Original sources remain available locally regardless of the filtering decision.

A meeting announcement alone must not become an obligation to attend. This was an observed local-model error; the verifier and correction instructions explicitly address it. Independent cloud checks improve this path but do not guarantee factual correctness. The explicit local mode remains available without cloud requests.

After editing a policy or prompt, run a private preview again. Pending work uses the new recipe; held/excluded items require explicit requeuing. Already queued or sent digests remain immutable. The review report is local under `reviews/`, not part of this public repository.

## Audience safety changes (2026-12-17)

- `rocznik` is the current grade number, not the pupil's age. A missing class letter means all classes of that grade.
- Filtering receives every original fragment, including headings and numeric/Roman class ranges; extraction cannot silently remove scope.
- Explicit activity titles and class subjects establish scope (for example synthetic “Wyjście klasowe 5B” and “klasa 4a wychodzi”). A winner's class or a lost item's owner class does not.
- Every independent practical part must be considered. A notice combining another class's cancellation with an unscoped cancelled activity remains held.
- With configured cloud verification in auto/cloud mode, at most one independent filtering call may resolve ambiguity. It sees the original fragments, not the previous decision. A semantic decision still requires exact source citations and separate full-original verification. It cannot contradict an explicit class restriction.
- Explicit local mode makes no cloud calls and holds scope it cannot safely establish. No held item is silently discarded, and no uncertain summary is labelled as a verified digest.

These are implemented safety/interpretation rules, not a claim that every real announcement has a determinable audience. The parent's editorial approval of the overall policy remains pending.

## Summary fidelity changes (recipe v5)

Relative “today/tomorrow/yesterday” must refer to the original publication day, not the day of a later run. Use publication-relative wording rather than guessing a year or computing a date. Preserve source uncertainty: a usual or possible explanation must not become the established cause of a particular event, even when attributed to the school. Preserve institutional Latin initials literally during translation. Generic code checks augment model verification and use its existing single correction/recheck cycle; unresolved issues remain held.

The final auto spot-check was not fully accepted: an exact-date qualification was omitted and the stated date lacked a selected evidence quote. Recipe v6 adds deterministic guards for both gaps and preserves the single repair limit. New live auto validation is a remaining task; the corrected cloud preview is separate.
