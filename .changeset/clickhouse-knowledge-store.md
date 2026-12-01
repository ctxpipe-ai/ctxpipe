---
"@ctxpipe/aws-cdk": minor
---

feature: Docker Compose self-host gets a ClickHouse service for the knowledge content, with its data on the `clickhouse_data` volume. The migrate service makes the ClickHouse tables. The one-shot service `clickhouse-secrets` generates the ClickHouse password.
