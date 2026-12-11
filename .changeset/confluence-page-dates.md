---
"@ctxpipe/aws-cdk": patch
---

fix: Each Confluence page now shows the time when it was created and the time of its last edit in Confluence. Before this change, each page showed the time of the first sync. The next sync of each Confluence source writes the real times into the pages that are already in ctxpipe.
