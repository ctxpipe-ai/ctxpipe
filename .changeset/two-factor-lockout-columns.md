---
"@ctxpipe/aws-cdk": patch
---

fix: **Sign-in:** A user can turn on two-factor sign-in again. A migration marks an unfinished setup as unverified. It also turns two-factor off for a user who has it on but has no stored factor, so that the user can sign in with the password and set it up again. A lost factor cannot be recovered.
