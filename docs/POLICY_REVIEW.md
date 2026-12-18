# Announcement filtering policy

The active filter has two outcomes: `include` and `exclude`. It returns a Polish `reason_pl` in the same response. The student's grade and optional class come from the private profile, not hardcoded rules.

Include notices for the configured grade/class or the whole school. Exclude notices explicitly limited to unrelated recipients and competition/sports results without relevant participation when the source supports that conclusion. If the audience or applicability cannot be established confidently, include the notice. Do not invent a class, condition or obligation.

The active Polish instructions are:

- [Filtering](../prompts/filter.pl.txt)
- [Polish shortening](../prompts/summarize.pl.txt)
- [Russian translation](../prompts/translate.pl.txt)

There is no semantic `review` outcome, extraction, independent verification or correction call. API failures are technical errors and are not exclusions. Both original-export buttons allow the parent to audit the digest and exclusions; excluded exports include the saved Polish reason.

Earlier decision records remain in SQLite for debugging. Historical held items are not automatically reprocessed or sent on upgrade.
