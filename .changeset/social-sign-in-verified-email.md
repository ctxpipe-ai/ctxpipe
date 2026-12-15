---
"@ctxpipe/aws-cdk": patch
---

fix: A social sign-in links to an existing user only when the provider says that the email is verified. A provider that is already linked continues to work.
