## What does this MR do?

Adds `ConflictKind` and the `mvcc_conflict_kind` error metadata key, and classifies MVCC commit conflicts in the middleware: `ErrOverlap` -> `overlap`, `ErrManifestPointerConflict` -> `cas_exhausted`. An RPC that registers its own conflict error (UserMergeBranch) keeps the sentinel out of the chain, so `LocalCache.Commit` attaches the metadata itself.

Second of three small extractions peeled off a larger MR (jcai) to shrink that 4k-line MR.

On top of it, one follow-up commit:

- Moves the `ErrOverlap` sentinel next to the rest of the conflict vocabulary (it is defined by the merge in the larger MR, so this MR would not build on `master` without it). The sentinel now lives with the rest of the conflict vocabulary; when the larger MR rebases it drops its own copy.
- Corrects the kind comments to say the metadata tells the conflicts apart **in logs**, not as a client-facing contract (addresses Karthik's review point on client visibility).

knayakgl: Agreed, but this is still okay.

Why does the MVCC code need to tell `overlap` and `cas_exhausted` conflicts apart, and how did the conflict handling and the earlier failures lead to this change?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
