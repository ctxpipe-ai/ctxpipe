---
"@ctxpipe/aws-cdk": minor
---

feature: **Workspaces:** A Workspace can link a plain git repository by its `https` URL (Workspace settings > Sources > Add repositories > Paste URL). ctxpipe reads it with no credential, and a source file can pin a full commit SHA with the key `commit`. A self-hosted deployment with Docker sandboxes (`SANDBOX_PROVIDER=docker`) also accepts `http://`, another port, an IP address, or an internal host. ssh, `git://` and `file://` are not supported.
