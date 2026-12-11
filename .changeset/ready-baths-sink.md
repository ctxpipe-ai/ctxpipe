---
"@ctxpipe/aws-cdk": minor
---

feature: **Operator jobs:** Migrate makes the Postgres role `ctxpipe_console`, which can only queue the `admin.*` jobs and read views with no secret column. These jobs can ban a user, which stops each sign-in and each credential of the user, delete a user, and set an organization feature. Each new session records the time of the last sign-in of the user, and the place from the Cloudflare location headers when the request has them. A self-hosted deployment records no sign-up for a CRM, so the table `crm_intake_outbox` stays empty.
