---
"@ctxpipe/aws-cdk": patch
---

improvement: An invite link can give the invited address in its fragment (`#email=`). The invite page then fills the email field of the sign-up form with that address, and the person can change it. The page removes the fragment from the address bar, and browser telemetry removes a url-encoded address too.
