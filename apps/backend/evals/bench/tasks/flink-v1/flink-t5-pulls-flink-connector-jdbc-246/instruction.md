Pins the Table sink's changelog behavior with tests before `JdbcDynamicTableSink` moves to Sink V2.

Brief change log:

- `TableBufferReducedStatementExecutorTest`: reduce by key, upserts before deletes, buffer kept for the retry
- `JdbcOutputFormatTest`: both upsert branches, append-only, NULL key, unknown key field, object reuse, failed flush replayed, flush on a closed connection
- `JdbcDynamicTableSinkITCase`: one buffer window with the upsert materializer off, `sink.parallelism` above the input with the key shuffle asserted; disabled for Trino like `testUpsert`

@eskabetxe Do you want to take a look at this one too?

@eskabetxe I've also added an assertion on the HASH edge in front of the sink in `testChangelogWithSinkParallelismAboveOne`. With `table.exec.sink.keyed-shuffle` set to `NONE`, the end state alone still passed 59 of 60 runs.

Why does the JDBC Table sink still have to move to Sink V2, and which earlier change left it on the legacy path?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
