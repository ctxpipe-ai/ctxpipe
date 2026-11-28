---
"ctxpipe": patch
---

fix: A repository that you set up with CLI 0.2.0 now moves its old lesson and decision records into the current memory layout. ctxpipe reads lessons and decisions only from that layout.

CLI 0.2.0 kept each record as one file: `.ai/memory/lesson/<id>.md` and `.ai/memory/decision/<id>.md`. `memory init` and the repair of the old `memory hook` and `memory mcp` commands now move these records, in each repository that has `.ai/memory`:

- Each lesson becomes an entry in `lessons-learned.md`.
- Each decision becomes a `decisions/ADR-NNN-<id>.md` file, with a row in `decisions/index.md`. The number comes after the highest ADR number in `decisions/`.

The text of each record stays the same. A heading in the text goes one level below the title of its entry. Each moved record has a comment with its old path. Thus a run that stopped before it removed the old files does not add the record a second time. After the move, the old files and the empty folders go. A second run changes nothing.

A record that does not fit stays where it is, and the output names it with the reason: no frontmatter, frontmatter that does not parse, merge conflict markers, or a path that goes through a symlink. The move never reads a record through a symlink. The repair continues to exit with code 0, to write nothing to stdout, and to write one line to stderr.

`memory doctor` has a new `layout` check. It shows a warning for each 0.2.0 record folder, with the number of records, and names `npx ctxpipe memory init` to fix it.
