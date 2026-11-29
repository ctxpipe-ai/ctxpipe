-- The count of the chunks of each file version (CTX-1773).
--
-- The BM25 IDF of the lexical search needs N, the count of the chunks of
-- the active file versions of the tree view. A count from the chunks table
-- reads the key of each chunk of the Workspaces. Thus each file version
-- keeps its count of chunks, and each tree row has a copy, as it has the
-- other fields of its file version. The search adds up the copies over the
-- view.
--
-- The projection version 16 rebuilds each Workspace on its next run. The
-- rebuild writes each file version again, and this fills the new columns.
-- Until then, the rows have 0.
--
-- Each statement is idempotent: a second run changes nothing.

ALTER TABLE documents ADD COLUMN IF NOT EXISTS chunks UInt32 DEFAULT 0 AFTER mime;

ALTER TABLE trees ADD COLUMN IF NOT EXISTS chunks UInt32 DEFAULT 0 AFTER doc_kind;
