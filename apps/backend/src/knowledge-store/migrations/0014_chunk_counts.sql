-- The count of the chunks of each file version (CTX-1773).
--
-- The BM25 IDF of the lexical search needs N, the count of the chunks of
-- the active file versions of the tree view. A count from the chunks table
-- reads the key of each chunk of the Workspaces. Thus each file version
-- keeps its count of chunks, and each tree row has a copy, as it has the
-- other fields of its file version. The search adds up the copies over the
-- view.
--
-- A row that an earlier release wrote has no count (NULL). The previous
-- release also writes such rows while both releases run (ADR-053). When an
-- active row of the view has no count, the search counts as before: all
-- chunks of the Workspaces. The projection version 16 rebuilds each
-- Workspace on its next run, and the rebuild writes each row again with its
-- count.
--
-- Each statement is idempotent: a second run changes nothing.

ALTER TABLE documents ADD COLUMN IF NOT EXISTS chunks Nullable(UInt32) AFTER mime;

ALTER TABLE trees ADD COLUMN IF NOT EXISTS chunks Nullable(UInt32) AFTER doc_kind;
