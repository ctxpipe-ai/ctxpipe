---
"@ctxpipe/aws-cdk": patch
---

fix: Confluence page headings now stay Markdown headings (`#` to `######`) in the mirrored files. Before, each heading became a plain line, so search could not split a page into its sections. A page gets the new format when it syncs again: when someone edits it, or on the next full sync of its space.
