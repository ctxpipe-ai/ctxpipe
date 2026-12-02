On master, a cast to STRING of a widening numeric cast drops the inner cast, so the string is formatted from the original type instead of the intermediate one. No error is raised. 2.3.0 returns the expected values.

CREATE TEMPORARY VIEW v AS SELECT i, d, CAST(s AS FLOAT) AS f FROM (VALUES (2, CAST(1.50 AS DECIMAL(5, 2)), '-4.673360024033773')) AS t(i, d, s);

SELECT CAST(CAST(i AS DOUBLE) AS STRING) FROM v; -- '2', expected '2.0'
SELECT CAST(CAST(i AS DECIMAL(12, 2)) AS STRING) FROM v; -- '2', expected '2.00'
SELECT CAST(CAST(d AS DECIMAL(10, 4)) AS STRING) FROM v; -- '1.50', expected '1.5000'
SELECT CAST(CAST(f AS DOUBLE) AS STRING) FROM v; -- '-4.67336', expected '-4.6733598709106445'

Checked in batch mode. The optimized plan of the first query is Calc(select=[CAST(i AS VARCHAR(2147483647)) AS EXPR$0]). Reproduced on master (2.4-SNAPSHOT, built 2026-11-19). 2.3.0 (Calcite 1.36) is not affected.

Which earlier change on master caused this regression, and what is still open in the Calcite upgrade work?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
