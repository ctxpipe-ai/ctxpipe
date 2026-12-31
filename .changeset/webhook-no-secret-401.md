---
"@ctxpipe/aws-cdk": patch
---

improvement: **Connectors:** A GitHub, Notion or Linear webhook event with no signing secret to check it now gets `401`, the same answer as a wrong signature, not `503`. The backend logs `github_webhook_secret_missing`, `notion_webhook_secret_missing` or `linear_webhook_secret_missing`.
