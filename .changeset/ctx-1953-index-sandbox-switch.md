---
"@ctxpipe/aws-cdk": patch
---

improvement: codesearch can index each repository in a separate sandbox task (ADR-081). The deploy selects this path with the six `INDEX_SANDBOX_*` settings. With none of them, codesearch indexes in its own container, as before. codesearch does not start with only some of them. The Zoekt phase answers 202 to a backend that asks for it with `Prefer: respond-async`, and the backend reads the phase back.
