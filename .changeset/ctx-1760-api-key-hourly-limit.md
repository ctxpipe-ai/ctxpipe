---
"@ctxpipe/aws-cdk": patch
---

fix: The rate limit of an API key is now 5,000 requests in each hour. Before, a key with steady traffic got 1,000 requests in total, and then stayed blocked until it was idle for one hour.
