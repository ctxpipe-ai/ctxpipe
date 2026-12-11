---
"@ctxpipe/aws-cdk": patch
---

improvement!: **Sign-in:** When the deployment sends mail, each account with an email and a password must verify its address before it signs in. At a sign-in with an address that is not verified, ctxpipe sends a new link and shows "Verify your email to sign in". On AWS CDK, the deployment always sends mail, so ask for SES production access before the upgrade.
