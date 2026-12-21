---
"@ctxpipe/aws-cdk": minor
---

feature: **MCP:** Each `search_knowledge` hit lists up to 3 linked items, and each unit that `read_file` opens lists up to 8. A linked item is a ref with a title and a relation, for example the pull request that closed an issue. `search_knowledge` gives 6 hits by default, each with a snippet of at most 300 characters, and says plainly when nothing relevant matched. `read_file` takes up to 8 refs and gives one entry for each in `files`.
