-- The files that each mirrored pull request changed, for file_history
-- (ADR-051 section 13). The front matter of the mirror file holds them. No
-- other table finds a pull request by the path of a file: the CHANGED
-- relations name folders, and only of a merged pull request.
--
-- The rows belong to the file version of the pull request file, as the rows
-- of doc_refs do. KnowledgeStore writes and deletes them together with its
-- other rows. The sort key starts with the repository and the path, so a
-- lookup of a file or of a folder reads only the rows of that path.
--
-- repository: the normalized URL. state: merged, open, or closed (without
-- a merge). changed_at: the merge time, else the last update of the pull
-- request. file_path: the path of the file after the change. previous_path:
-- the old path of a renamed or copied file. path: the path of the lookup. It
-- is file_path, and a renamed file has a second row with its old path. One
-- row with an empty path says that the file list of the pull request stops
-- at the limit of the mirror.
--
-- The table has the same CHECK constraint, row policy, partitions and TTL as
-- the other knowledge tables (0001 and 0007). The projection version 18
-- rebuilds each Workspace, and the rebuild fills the table.
--
-- Each statement is idempotent: a second run changes nothing.

CREATE TABLE IF NOT EXISTS file_changes
(
    org_id String,
    workspace_id String,
    repository String,
    path String,
    doc_key String,
    version String,
    file_path String,
    status LowCardinality(String),
    previous_path String DEFAULT '',
    state LowCardinality(String),
    opened_at DateTime64(3, 'UTC'),
    changed_at DateTime64(3, 'UTC'),
    written_at DateTime('UTC') DEFAULT now(),
    CONSTRAINT org_wall CHECK org_id = getSetting('SQL_ctxpipe_org_id')
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(written_at)
ORDER BY (org_id, workspace_id, repository, path, doc_key, version)
TTL written_at + INTERVAL 30 DAY TO VOLUME 'cold';

CREATE ROW POLICY OR REPLACE knowledge_org_wall ON file_changes AS RESTRICTIVE
    USING org_id = getSetting('SQL_ctxpipe_org_id') TO ALL;
