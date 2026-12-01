---
"@ctxpipe/aws-cdk": patch
---

improvement: Docker Compose self-host gives each service its own ClickHouse user. The migrate service keeps the admin user and makes `ctxpipe_reader` for the backend (read only) and `ctxpipe_writer` for the worker.
