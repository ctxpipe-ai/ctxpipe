---
"@ctxpipe/aws-cdk": patch
---

fix: **Sandboxes:** The sandbox sweep of a deleted organization revokes the GitHub tokens and deletes the sandboxes that the organization left, and then its chain of sweeps ends. Before, each lock of the sweep failed on the deleted organization row, and the sweep failed every few minutes.
