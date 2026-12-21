CREATE OR ALTER MATERIALIZED TABLE can turn a regular table into an MT, which keeps the old table's data, but its partition keys come only from the statement and nothing ensures that they match the old table's partition keys.

If they're different, the existing data no longer match the MT's partitioning. The conversion succeeds without a warning, but afterwards:
 * If the partition key changes, batch reads of the MT fail.
 * If an unpartitioned table is converted with PARTITION BY, batch reads fail.
 * If a partitioned table is converted without PARTITIONED BY, reads work, but rows written before the conversion lose their partition column value (it becomes NULL).

The design proposal says that partition keys are inherited from the existing table, unless the statement overrides them, but the current impl does not inherit them.

Reproduction steps, on 2.4 with table.materialized-table.conversion-from-table.enabled: true:

CREATE CATALOG mt_cat WITH ('type' = 'test-filesystem', 'path' = '/tmp/flip578/catalog', 'default-database' = 'mydb');
USE CATALOG mt_cat;

CREATE TABLE orders (user_id BIGINT NOT NULL, amount BIGINT, ds STRING) WITH ('format' = 'json');
INSERT INTO orders VALUES (1, 30, '2026-11-02');

-- A regular table partitioned by ds, with one row
CREATE TABLE p (ds STRING, user_id BIGINT NOT NULL, amount BIGINT) PARTITIONED BY (ds) WITH ('format' = 'json');
INSERT INTO p VALUES ('2026-10-31', 100, 500);

-- Convert it, partitioned by a different key
CREATE OR ALTER MATERIALIZED TABLE p PARTITIONED BY (user_id) WITH ('format' = 'json') FRESHNESS = INTERVAL '30' SECOND AS SELECT ds, user_id, amount FROM orders;

SET 'execution.runtime-mode' = 'batch';
SELECT * FROM p;
-- TableException: Partition keys are: [user_id], incomplete partition spec: {ds=2026-10-31}

Expected behaviour: after a successful conversion, I would expect data the table held before conversion could still be read, and if the conversion can't guarantee that, it should be rejected with a clear error.

Why does the in-place conversion work this way, what was decided about it, and which earlier changes does it build on?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
