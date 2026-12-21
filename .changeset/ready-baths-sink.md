---
"@ctxpipe/aws-cdk": minor
---

feature: **Operator jobs:** Migrate makes the Postgres role `ctxpipe_console`, which can only queue the `admin.*` jobs and read views with no secret column. The jobs can ban a user, which stops each sign-in and each credential of the user. They can also delete a user, revoke an early-access invite, set an organization feature, and classify users and organizations as customer, internal or test. They can link the separate verified accounts of one person, with no change to sign-in or access. The console views show the model cost of each organization for each hour. They also show the last place of each user, when a request has the Cloudflare location headers.
