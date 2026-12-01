---
"@ctxpipe/aws-cdk": patch
---

improvement!: The Docker Compose `postgres` service keeps its data on the named volume `postgres_data`, so `docker compose down` keeps the database. The `backend`, `worker`, `ui`, and `codesearch` services have Docker health checks, and `docker compose ps` shows them as `healthy`.

Action: before this change, the Postgres data was on an anonymous volume. Copy it to `postgres_data` once, after you check out the new release and before you start the stack. Else Postgres makes an empty database. See "Move the Postgres data to the named volume" on the Docker page of the self-hosting docs. If your `docker-compose.override.yml` already mounts `postgres_data` at `/var/lib/postgresql/data`, you do not have to do a step.
