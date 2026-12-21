---
"@ctxpipe/aws-cdk": minor
---

feature: **Chat:** A new conversation starts from a base branch that you pick in the composer. Its session branch starts from that branch, each turn rebases on it, and its pull request targets it. The API adds `GET /workspaces/{slug}/branches` and an optional `baseBranch` on a conversation.
