---
"@ctxpipe/aws-cdk": patch
---

fix: **Worker:** The worker sets its Node heap limit from the memory limit of its container (about 55%, up to 12 GiB), also on ECS and Fargate. Thus a large ingestion no longer stops at the default limit. A step that stops the worker three times ends with its cause, and the worker no longer restarts again and again. On a deploy, the worker gets 30 seconds from SIGTERM to SIGKILL (ECS `stopTimeout`, Compose `stop_grace_period`). To set another heap limit, set `--max-old-space-size` in `NODE_OPTIONS`.
