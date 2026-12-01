---
"@ctxpipe/aws-cdk": patch
---

improvement: Hosted chat and ingest sandboxes run only on AgentCore now, so the Vercel Sandbox provider, its hosted Workspace bases, and its ingest egress proxy are removed. The backend and the worker refuse to start while a sandbox row of the Vercel provider stays. A 3.2.0 database has no sandbox table, so it has no such rows. The Vercel sandbox retirement step and its S3 bundle path for refused commits (`RETIRED_SANDBOX_BUCKET`) are removed too.
