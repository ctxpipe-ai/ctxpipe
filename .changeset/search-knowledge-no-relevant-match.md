---
"@ctxpipe/aws-cdk": patch
---

improvement: MCP `search_knowledge` says plainly when it found nothing relevant (CTX-1665). On the first page, a `noRelevantMatch` line names the searched Workspaces and filters when no unit matched, or when the top p(answers) of the knowledge plane is under 0.35. The hits stay in the result.
