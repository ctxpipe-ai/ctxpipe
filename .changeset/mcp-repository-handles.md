---
"@ctxpipe/aws-cdk": patch
---

fix: **MCP:** When the path of a repository is the host and the name of another repository of the org, its handle now starts with its own host, so each handle names one repository. `read_file` can then open its files, and the code tools do not read the other repository in its place. A plain git source refuses a URL that ends with `.git` two times.
