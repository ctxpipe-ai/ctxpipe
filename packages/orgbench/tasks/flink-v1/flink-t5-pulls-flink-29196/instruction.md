What I wrote in a pull request: Add `DataFrame.explode()` as specified in the FLIP, exposing collection expansion through the DataFrame API.

Brief change log

- Expand ARRAY, MAP and MULTISET columns using existing SQL UNNEST, including ROW-valued elements and duplicate occurrences.
- Preserve empty/null collections by default with LEFT JOIN; use CROSS JOIN when `ignore_empty_and_null=True`.
- Validate expressions and output names, preserve retained columns, and return a lazy DataFrame without modifying the input.

Runtime per-record code paths: no changes; delegates to existing UNNEST execution.

The existing UNNEST behavior that drops null ROW elements is tracked separately. It reproduces through direct Table API/SQL without this change. This PR does not fix that behavior; the separate reproduction is in that ticket.

A reviewer then wrote: "@beetle0915 Thanks for this great work! During reviewing this PR, I realized that it would also be great if we could support explode for multiple columns in zip style. I have created a dedicated ticket for this."

Why does explode delegate to the existing UNNEST rather than changing runtime behavior, why is the null ROW element problem left unfixed here, and which earlier proposal and discussion led to this API?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
