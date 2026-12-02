---
"@ctxpipe/aws-cdk": patch
---

fix: A Workspace chat turn no longer ends with "terminated" when its stream sends no bytes for more than 60 s, for example during a long model step or a tool run. The load balancer closed such a connection after 60 s, the AWS default. It now closes an idle connection after 240 s, which is less than the 255 s of the backend.
