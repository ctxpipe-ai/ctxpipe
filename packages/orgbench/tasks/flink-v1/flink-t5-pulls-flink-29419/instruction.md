What is the purpose of the change

This implements broadcast state for process table functions (PTFs) as proposed earlier. A table argument with `ArgumentTrait.BROADCAST_SEMANTIC_TABLE` is sent to all virtual processors next to tables with row or set semantics. State entries declared with `@StateHint(StateKind.BROADCAST)` are backed by Flink's broadcast state, shared across all sets, and can only be modified while processing a broadcast table. This enables the broadcast state pattern (e.g. dynamic rules or configuration) in SQL and the Table API.

`NOTIFY_STATEFUL_SETS` is out of scope and will be addressed separately. Support in `ProcessTableFunctionTestHarness` will follow in a separate PR.

Why was broadcast state added to PTFs in this way, and what was decided and discussed beforehand?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
