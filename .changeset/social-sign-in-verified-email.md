---
"@ctxpipe/aws-cdk": major
---

fix!: **Sign-in:** A social sign-in links to an existing user only when the provider says that the email is verified. If you use Microsoft sign-in, add the optional claims `verified_primary_email` and `verified_secondary_email` to the ID token in the Microsoft app registration. A provider that is already linked continues to work.
