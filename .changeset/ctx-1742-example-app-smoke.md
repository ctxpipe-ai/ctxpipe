---
---

The example app `aws-cdk-self-host` gets a smoke script. The script runs the backend's `validateTarget` checks. The `e2e` script always runs the teardown. The teardown also deletes the ClickHouse volume snapshot and the cold-parts bucket. It deletes only resources of the named stack (CTX-1742).
