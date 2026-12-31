---
"@ctxpipe/aws-cdk": patch
---

feature: **Auth:** ctxpipe keeps an audit log of sign-ins and of changes to memberships, roles and API keys for 400 days, in the table `audit_events` of its database. An event holds ids, the time and the result, and no name, email or key.
