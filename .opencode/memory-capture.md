<!-- BEGIN ctxpipe-memory-capture -->
## Local memory (ctxpipe)

Durable facts live in Markdown under `.ai/memory/` (see `index.md`). Candidates go to
gitignored `.ai/memory/events/`; promote with capture skills — never auto-write ADRs
from capture alone.

To review the candidates on request, do these steps:

1. List the open candidates.
2. For a lasting rule, write durable Markdown with a capture skill.
3. Update the matching `index.md`.
4. Close each id with `promote` or `dismiss`.

```bash
npx -y ctxpipe memory capture summary
npx -y ctxpipe memory capture promote <candidateId>
# or: npx -y ctxpipe memory capture dismiss <candidateId>
```

Commit `.ai/memory/` changes with the work they came from, on that work's branch, and
summarize the work in its pull request description (what changed, why, what was ruled out).
<!-- END ctxpipe-memory-capture -->
