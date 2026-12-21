---
"@ctxpipe/aws-cdk": patch
---

fix: **API:** The rate limit of an API key is 5,000 requests each hour. Before, a key with steady traffic got 1,000 requests in total, and then stayed blocked until it was idle for one hour.
