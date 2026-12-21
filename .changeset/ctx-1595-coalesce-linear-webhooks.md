---
"@ctxpipe/aws-cdk": patch
---

improvement: **Connectors:** A burst of Linear webhooks gives one sync in each 10-minute window, not one sync for each event, and no event is lost. The Linear issue mirror writes `completedAt` and `canceledAt`. A Linear connection whose access token expired refreshes it again. Before, each call of such a connection failed, and its syncs stopped.
