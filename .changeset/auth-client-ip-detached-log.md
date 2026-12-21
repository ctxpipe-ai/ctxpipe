---
"@ctxpipe/aws-cdk": patch
---

fix: **Sign-in:** The auth rate limit and the session use the client address that the nearest proxy appended to `X-Forwarded-For`, so a client cannot choose its address with its own header. This needs a proxy in front of the backend that appends the address, and no direct access to the backend.
