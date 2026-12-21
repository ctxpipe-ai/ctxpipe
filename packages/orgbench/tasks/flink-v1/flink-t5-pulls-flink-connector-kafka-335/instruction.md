This pull request makes `main` build and test against Flink 2.3 next to 2.2, so that the next release can support both. `flink.version` stays at 2.2.1, the lowest supported version. Only tests needed changes. On 2.3.0, `main` fails to compile `KafkaSinkITCase`, and 26 table tests fail once it compiles.

This picks up an earlier pull request, which moved the build to 2.3.0 only.

Brief change log:
  - `KafkaSinkITCase` uses `JobResult.isSuccess()`, since `getApplicationStatus()` was removed in 2.3
  - Flink 2.3 rejects an insert whose upsert key differs from the primary key of the sink unless it has an `ON CONFLICT` clause, which 2.2 does not parse. `KafkaTableTestBase` adds `ON CONFLICT DO DEDUPLICATE` on 2.3 and later, which keeps the previous behaviour. It is used by `UpsertKafkaTableITCase` and `KafkaChangelogTableITCase`. Two Table API inserts became SQL, because `InsertConflictStrategy` does not exist in 2.2.
  - `KafkaTableITCase` casts `TIME(3)` to `TIME(0)` before casting it to a string, because 2.3 renders the precision of `TIME`
  - PR CI runs against 2.2.1 and 2.3.0, the weekly build also runs `main` against 2.3-SNAPSHOT

Why did Flink 2.3 break these Kafka connector tests (the ON CONFLICT requirement and the TIME precision rendering), and what happened to the earlier attempt to move to 2.3.0?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
