---
"@ctxpipe/aws-cdk": patch
---

improvement: A new chunk in a document no longer makes the knowledge plane embed every chunk of that document again. Each stored vector gets a new reuse key once, so the first change of each document after the upgrade embeds all its chunks one more time.
