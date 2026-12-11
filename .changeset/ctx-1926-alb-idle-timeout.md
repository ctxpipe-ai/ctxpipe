---
"@ctxpipe/aws-cdk": patch
---

fix: **AWS CDK:** The load balancer closes an idle connection after 240 s, not 60 s. Thus a Workspace chat stream with a long model step or tool run no longer ends with "terminated".
