---
"@ctxpipe/aws-cdk": patch
---

improvement: MCP `read_file` gives the state of a pull request in `frontMatter.state`: `open`, `merged`, or `closed` (closed without a merge). It comes from the front matter of the file at read time, so no new projection is necessary.
