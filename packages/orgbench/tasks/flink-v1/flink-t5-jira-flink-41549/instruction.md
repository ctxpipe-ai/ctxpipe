Many queries produce an updating result (upsert sources, deduplication, aggregations, joins), but the place they write to only accepts appends: an append-only Kafka topic, an append-only sink, or an operator that requires insert-only input. Since {{TO_CHANGELOG}} was released, one use case keeps coming up: write inserts and updates to an append-only log and drop deletes. {{TO_CHANGELOG}} can do this, but it requires an {{op_mapping}} that drops deletes plus a projection that removes the op column.

A built-in {{TO_APPEND}} process table function converts an updating table into an append-only table in one call. INSERT and UPDATE_AFTER rows are emitted as INSERT rows, UPDATE_BEFORE and DELETE rows are dropped, and the output keeps the input schema. The function is stateless and has row semantics. An upsert input with an upsert key is consumed as emitted, without a {{ChangelogNormalize}}.

-- Input: upsert table 'customers' with primary key 'id'
-- +U[id:'c1', city:'Berlin']
-- +U[id:'c1', city:'Munich']
-- -D[id:'c1']
SELECT * FROM TO_APPEND(input => TABLE customers)
-- Output (append-only):
-- +I[id:'c1', city:'Berlin']
-- +I[id:'c1', city:'Munich']

The Table API exposes the same function as {{Table.toAppend()}}.

Why does this function have to be added when TO_CHANGELOG already exists, and what was decided earlier about TO_CHANGELOG and its op_mapping that leads to this need?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
