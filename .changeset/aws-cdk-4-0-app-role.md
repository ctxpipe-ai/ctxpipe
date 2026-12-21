---
"@ctxpipe/aws-cdk": patch
---

improvement: **Database:** The services connect to Postgres as the new role `ctxpipe_app`, with row-level security, and only migrate uses the owner role. On AWS CDK, `cdk deploy` makes the role, and the services read the new `RuntimeDatabaseUrlSecret`. `DatabaseUrlSecret` keeps the owner URL for migrate. On Docker Compose, `POSTGRES_PASSWORD` is also the password of `ctxpipe_app`. When the role does not exist and has no password, migrate stops before it changes the database, and tells you how to fix it.
