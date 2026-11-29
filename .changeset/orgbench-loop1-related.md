---
"@ctxpipe/aws-cdk": patch
---

improvement: MCP `read_file` and `search_code` give a `related` field for a repository file. It holds the refs of the test files of that file, found by the usual name conventions, nearest first. `read_file` also gives a few files that import it. A failed or slow lookup gives no field and never fails the tool.
