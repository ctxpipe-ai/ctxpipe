---
---

The example app `aws-cdk-self-host` gets a real smoke script (it runs the backend's `validateTarget`), an `e2e` script that always tears down, and a teardown that also deletes the ClickHouse volume snapshot and the cold-parts bucket, only for the named stack (CTX-1742).
