---
"@ctxpipe/aws-cdk": patch
---

improvement: **AWS CDK:** The load balancer closes an idle connection after 240 s, not 60 s, so that a Workspace chat stream stays open during a long model step or tool run.
