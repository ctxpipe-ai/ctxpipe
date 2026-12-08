---
"@ctxpipe/aws-cdk": patch
---

feature: The operator console reads the milestones of each user (`source-connected`, `workspace-ingested`, `mcp-connected`, `first-mcp-query`) in the view `console_read.milestones`, from the milestone rows of the CRM outbox and never their payload. A deployment that sends no sign-ups to a CRM has an empty view.
