---
"@ctxpipe/aws-cdk": patch
---

fix: The backend and the worker of the sizes `small` and `medium` get more memory, so that a peak of the knowledge plane does not stop them. On hosted ctxpipe, the backend task reached about 1.2 GiB and a worker task with two workflows about 1.8 GiB. `small`: backend 512 MiB → 2 GiB, worker 1 GiB → 2 GiB. `medium`: backend 1 GiB → 2 GiB, worker 2 GiB → 4 GiB. The CPU stays the same. Fargate costs about $8 a month more on `small` and $10 on `medium` (us-east-1).
