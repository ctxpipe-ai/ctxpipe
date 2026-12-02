---
"@ctxpipe/aws-cdk": patch
---

fix: On Bedrock, the knowledge projection now paces its embedding calls to the quota of the account, and it retries each throttled call. Outside a US or EU region, the knowledge plane embeds with Titan Text Embeddings V2. At the default quota of a new AWS account (60 calls a minute), the first projection of a Workspace then finishes; it embeds about 45 to 60 chunks a minute. Before, the projection stopped after about 7 minutes, and the Workspace got no knowledge projection. Each failed attempt of the projection step now logs its error (`knowledge-projection.step.project-knowledge-plane.attempt_failed`). A read of a branch whose last projection failed names the failure. When the projection of the default branch failed and the previous index answers, `search_knowledge` and `get_related` are partial, with the reason `projection_failed`.
