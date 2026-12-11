---
"@ctxpipe/aws-cdk": patch
---

improvement!: **Docker Compose:** The `postgres` service keeps its data on the named volume `postgres_data`, so `docker compose down` keeps the database. The `deploy` profile publishes no Postgres host port. The `backend`, `worker`, `ui` and `codesearch` services have health checks. Action: copy the Postgres data of 3.2.0 to `postgres_data` once, before the first start (see "Move the Postgres data to the named volume" on the Docker page of the self-hosting docs). Else Postgres makes an empty database. A backup job that used port 5433 must use `docker compose exec postgres …`.
