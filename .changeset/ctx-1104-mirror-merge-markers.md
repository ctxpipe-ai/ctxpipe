---
"@ctxpipe/aws-cdk": patch
---

fix: **Connectors:** a synced copy of an item from Linear, Notion, Slack or another connector no longer gets merge markers. When two syncs overlap, ctxpipe keeps the newer copy whole. It also copies a GitHub pull request or issue file with old merge markers again by itself.
