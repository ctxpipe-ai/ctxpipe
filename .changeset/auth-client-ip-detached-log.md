---
"@ctxpipe/aws-cdk": patch
---

fix: **Sign-in:** The auth rate limit and the session use the client address that the nearest proxy appended to `X-Forwarded-For`. Thus a client cannot choose its address with its own header. On AWS CDK, the UI server calls the backend on its Cloud Map address, so the rate limit counts each browser, not the UI server. A page request with no session cookie goes to sign-in with no call to the backend.
