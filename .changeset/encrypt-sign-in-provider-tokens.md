---
"@ctxpipe/aws-cdk": patch
---

improvement: **Auth:** ctxpipe encrypts the access and refresh tokens of GitHub, Google, Microsoft and Atlassian sign-in with `AUTH_SECRET` in the database. The first start of the backend encrypts the tokens that are already stored.
