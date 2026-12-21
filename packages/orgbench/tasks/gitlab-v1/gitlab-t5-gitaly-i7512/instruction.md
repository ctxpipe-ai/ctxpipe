`Merger.ThreeWayMerge` rebases ours' exclusive reftables on top of theirs. It trusts the reftable stack invariant (update indices increase up the stack) in a couple of places, e.g. `reftableMaxIndex` only reads the exclusive tables plus the last table, not shared middle tables.

If ours did not simply *extend* base's stack (e.g. ours compacted base's tables into one), stacking ours on top of theirs can silently shadow theirs' updates. The poc hit this; a fix merged to poc/scaling-git addresses the full case.

## Example

Refs in the MVCC backend are a stack of reftables; a ref's value is whatever the topmost table that mentions it says. Start from a base stack with one table `B` (update-index 1):

```
base:   [B]                 B = { main -&gt; C0 }
```

Two writers race from that base:

- **theirs** extends the stack with one new table that moves `main`:

  ```
  theirs: [B, T]            T (idx 2) = { main -&gt; C2 }
  theirs' refs: main -&gt; C2
  ```

- **ours** does not change `main` at all; it updates a different ref, `feature`, but while writing it **compacts** the stack into a single table `O` (a compacting Git rewrites tables rather than only appending). `O` therefore carries `main` forward at its *base* value even though ours never touched it:

  ```
  ours:   [O]               O (idx 1-2) = { main -&gt; C0, feature -&gt; F1 }
  ours' refs: main -&gt; C0, feature -&gt; F1
  ```

theirs wins the CAS, so the durable stack is `[B, T]`. The merge wants "theirs, with ours' change (`feature -&gt; F1`) applied on top."

**The bug (naive stacking).** Append ours' table on top: `[B, T, O']`. `O'` is topmost and mentions `main`, so it decides `main`'s value:

```
merged: [B, T, O']   -&gt;   main -&gt; C0  (theirs' C2 shadowed!), feature -&gt; F1
```

theirs' update to `main` is silently lost, and both writes reported success. A diff-only check misses it because ours' *diff* is only `{feature}` — `main -&gt; C0` is a carry-forward, not a change.

**What master does today (`checkValueLevelOverlap`).** It folds all three stacks and keys the ours side off **membership** (every ref an ours-exclusive table *mentions*), not diff. `O` mentions `main`; ours' value `C0` disagrees with theirs' `C2`, so the merge returns `ErrOverlap` and the client redrives. No lost update — but a redrive even though ours never really changed `main`.

**What this issue adds.** Write ours' changes into a single new table that holds only ours' *real* diff, `{ feature -&gt; F1 }` (dropping the carried-forward `main`). Then:

```
merged: [B, T, O_clean]   -&gt;   main -&gt; C2 (theirs kept), feature -&gt; F1 (ours kept)
```

Both updates survive and the merge succeeds with no redrive.

## Fix

Cheap guard proposed by Karthik: before rebasing, return `ErrOverlap` unless ours' stack extends base's (base is a prefix of ours). That turns the unsafe case into a safe client redrive without needing a full reftable reader. The complete fix (writing ours' changes into a single new table, tombstone-as-absent refDiff, `ErrBlockTooLarge` mapping) is the larger port, tracked separately.

**Update (2026-11-16): efficiency follow-up on `master`, not a correctness blocker.** As the example shows, `checkValueLevelOverlap` already converts the unsafe stacking into a safe `ErrOverlap` redrive, and production wires `ReadReftableRefs = reftable.ReadRefsAt` so the check is active. This issue removes the redrive by merging ours' real changes transparently.

Why is the merge on master still limited to the overlap check and redrive, how was the full fix for the compaction case designed and where did it land, and what is still open afterwards?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
