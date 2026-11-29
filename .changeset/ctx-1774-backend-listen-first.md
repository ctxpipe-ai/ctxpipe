---
"@ctxpipe/aws-cdk": patch
---

fix: The backend listens before the secret scrubber has compiled its rules. Before, on the `small` size (0.25 vCPU), the backend listened only after 30 to 40 s, so it failed the load balancer health check and the upgrade rolled back. A model call that comes before the compile ends waits for the scrubber, so no text goes to a model unscrubbed.
