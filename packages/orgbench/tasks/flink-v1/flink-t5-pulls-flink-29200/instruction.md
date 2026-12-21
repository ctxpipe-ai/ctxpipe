A lookup join put only the temporal table's `ObjectIdentifier` in its digest, while a `TableSourceScan` digests `RelOptTable#getQualifiedName`, which `TableSourceTable` extends with the digest of every pushed-down `SourceAbilitySpec`. Once a dim-side filter is pushed into the source there is nothing left to tell two lookup joins apart, so the planner merges them. A `UNION ALL` over the same table with two different filters then emits one branch's rows under the other branch's filter, or nothing at all when the non-matching branch comes first.

This appends the ability spec digests to the `table` item. It does not close the gap with the scan entirely: the scan also digests its table hints, so two lookup joins differing only in an `OPTIONS` hint still merge. The diagnosis and the reproduction are @morazow's, from an earlier pull request which the stale bot closed rather than rejected. Putting the spec digests in the existing `table` item instead of adding a separate one is what @xuyangzhong asked for in review on that PR. The test run passes apart from an open flake unrelated to lookup joins.

What led to this fix, and what is still open around it?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
