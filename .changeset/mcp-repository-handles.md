---
"@ctxpipe/aws-cdk": patch
---

fix: **MCP:** Each repository handle names one repository, and the code tools and `read_file` read only the repositories that the Workspace links, also when another repository of the org has the same path on another host or port. A plain git source refuses a URL that ends with `.git` two times.
