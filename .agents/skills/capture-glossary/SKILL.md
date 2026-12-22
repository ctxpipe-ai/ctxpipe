---
name: capture-glossary
description: Add or update a term in .ai/memory/glossary.md
---

# Capture glossary term

1. Add or update the term in `.ai/memory/glossary.md`.
2. Keep definitions project-specific and concise.
3. Cross-link ADRs when a term is decision-shaped.

## Close the candidate lifecycle

After durable Markdown is written (or you reject the candidate), close each id so it
leaves the open candidates. A candidate that would loosen a guardrail (step 2 of
`capture-lesson`) stays open:

```bash
bash .agents/hooks/memory-capture.sh memory capture promote <candidateId>
# or
bash .agents/hooks/memory-capture.sh memory capture dismiss <candidateId>
```

Include the `.ai/memory/` change in the commit for the work it came from.

## User reply

After closing candidates, reply with one short sentence naming only what was learned (for example: Learned to keep UI copy in US English).
If nothing was promoted, say nothing about what was learned.
When the digest counts personal lines, also tell the person in one sentence how many wait, and that `bash .agents/hooks/memory-capture.sh memory capture digest` names their file.
When a candidate stays open because it would loosen a guardrail, also name that conflict in one sentence.
Omit dismissals, candidate ids, and unchanged files or stores.


