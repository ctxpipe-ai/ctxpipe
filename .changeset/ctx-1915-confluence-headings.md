---
"@ctxpipe/aws-cdk": patch
---

fix: **Connectors:** Confluence pages keep their headings as Markdown headings. Each page shows the time of its creation and of its last edit in Confluence, not the time of the first sync. A page gets the new format at its next sync. A space with more than 500 pages shows the cap message again, not "Invalid input". The Forge webhook accepts a call only from the Forge app of the connection.
