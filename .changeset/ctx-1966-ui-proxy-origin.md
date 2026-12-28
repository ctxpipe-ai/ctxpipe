---
"@ctxpipe/aws-cdk": patch
---

fix: **Security:** The backend no longer sends a request to another host when the request path starts with `//`. Each path that the backend forwards to the UI goes only to the configured UI service.
