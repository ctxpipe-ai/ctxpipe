---
"@ctxpipe/aws-cdk": patch
---

fix: **GitHub:** A connection that stores a copy of the credentials of the deployment App uses the current `GITHUB_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET`, and gets the webhooks of the App. Before, after a key rotation, GitHub refused each request of such a connection, and the old webhook secret still worked.
