The require-on-conflict option defaults to true and is documented to throw when the query's upsert key differs from the sink's primary key and no ON CONFLICT clause is given. Setting table.exec.sink.upsert-materialize to FORCE suppresses that error, and the query plans with upsertMaterialize=[true].

Reproducer: the upsert key is the grouping key c, which is never written to the sink, so it cannot equal the primary key x.

CREATE TABLE src (a INT, b BIGINT, c STRING) WITH ('connector' = 'datagen', 'number-of-rows' = '5');
CREATE TABLE snk (x INT, y BIGINT, PRIMARY KEY (x) NOT ENFORCED) WITH ('connector' = 'blackhole');
SET 'table.exec.sink.upsert-materialize' = 'FORCE';
INSERT INTO snk SELECT MAX(a), COUNT(*) FROM src GROUP BY c;

With the default AUTO this fails with a ValidationException asking for an ON CONFLICT clause, but with FORCE it plans. Why is the ON CONFLICT requirement meant to apply to the sink upsert materializer, and what was decided about it in the design discussion and vote?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
