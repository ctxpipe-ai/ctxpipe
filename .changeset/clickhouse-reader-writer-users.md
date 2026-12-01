---
"@ctxpipe/aws-cdk": patch
---

improvement: Docker Compose self-host gives each service its own ClickHouse user. The migrate service keeps the admin user and makes `ctxpipe_reader` for the backend (read only) and `ctxpipe_writer` for the worker. The one-shot service `clickhouse-secrets` generates their passwords. A password that you set in `.env` (`CLICKHOUSE_READER_PASSWORD`, `CLICKHOUSE_WRITER_PASSWORD`) replaces the generated one.
