---
"@ctxpipe/aws-cdk": patch
---

improvement: **Worker:** The workflow worker claims the run that waits longest, from the organization that runs the fewest runs now. A large backlog of one organization no longer holds back the other organizations, and one organization alone still uses each free slot. An idle worker sends fewer queries to Postgres. The worker reports its queue depth as the OpenTelemetry gauge `openworkflow.queue.depth`.
