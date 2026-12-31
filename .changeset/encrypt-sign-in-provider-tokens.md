---
"@ctxpipe/aws-cdk": patch
---

improvement: **Auth:** ctxpipe encrypts the access and refresh tokens of GitHub, Google, Microsoft and Atlassian sign-in with `AUTH_SECRET` in the database. The backend encrypts the tokens that are already stored 15 minutes after it starts.
