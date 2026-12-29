---
"@ctxpipe/aws-cdk": patch
---

fix: **Connectors:** when two syncs of an item from Linear, Notion, Slack or another connector overlap, ctxpipe keeps the newer copy whole and adds no merge markers. It also repairs a GitHub pull request or issue file that has old merge markers.
