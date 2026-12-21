---
"@ctxpipe/aws-cdk": patch
---

improvement: **AWS CDK:** The backend and the worker of the sizes `small` and `medium` get more memory, so that a peak of the knowledge plane does not stop them. `small`: backend 512 MiB to 2 GiB, worker 1 GiB to 2 GiB. `medium`: backend 1 GiB to 2 GiB, worker 2 GiB to 4 GiB. The CPU stays the same. Fargate costs about $8 a month more on `small` and $10 on `medium` (us-east-1).
