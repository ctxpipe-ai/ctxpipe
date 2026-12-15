---
"@ctxpipe/aws-cdk": patch
---

fix: A social sign-in links to an existing user only when the provider says that the email is verified. For Microsoft, this needs the optional claim `verified_primary_email` or `verified_secondary_email` in the ID token. A provider that is already linked continues to work.
