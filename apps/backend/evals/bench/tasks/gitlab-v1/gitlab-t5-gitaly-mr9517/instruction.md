This MR must be understood in the context of the work to deprecate FindCommits RPC.

What: `ListCommits` now returns `NotFound` with a new `ListCommitsError` detail naming the offending revision when git-rev-list(1) reports an unknown name, unknown object ID, invalid range, or ambiguous short SHA. Other failures still return `Internal`. To support this, the gitpipe `Revlist` step now exposes the command's stderr via a `RevlistError`.

Why: `FindCommits` already returns `NotFound`, which Rails maps to an empty result. `ListCommits` returned `Internal`, forcing clients to parse the error message, so any wording change would turn an empty result into a 500. This blocks migrating `FindCommits` callers to `ListCommits`.

What was the larger deprecation plan behind this change, what had already been done for `ListCommits` to replace `FindCommits`, and what is still open before `FindCommits` can be removed?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
