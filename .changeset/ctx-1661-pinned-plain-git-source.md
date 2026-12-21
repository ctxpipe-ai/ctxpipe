---
"@ctxpipe/aws-cdk": minor
---

feature: **Workspaces:** A Workspace can link a plain git repository by its `https` URL (Workspace settings > Sources > Add repositories > Paste URL). ctxpipe reads it with no credential. A source file can pin a full commit SHA with the key `commit`. Ingestion reads the pinned commit only when each plain git source of the organization that names the repository pins the same commit; else it reads the tip of the branch. The read with no credential and the pin apply only while no GitHub connection holds the repository. With a GitHub connection, ingestion reads it with the GitHub App. A self-hosted deployment with Docker sandboxes (`SANDBOX_PROVIDER=docker`) also accepts `http://`, another port, an IP address, or an internal host. ssh, `git://` and `file://` are not supported.
