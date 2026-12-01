---
"@ctxpipe/aws-cdk": minor
---

feature!: MCP: each `search_knowledge` hit and each unit that `read_file` opens lists its linked items: the closing pull request of an issue, then the links in both directions, then the other relations, as refs with a title and a relation (at most 3 for each hit, 8 for each unit). A result never holds the text of a linked item. `search_knowledge` gives 6 hits by default, a snippet of at most 300 characters around the first query word, `served` once for each Workspace, and a last line that names the refs to open. `read_file` takes up to 8 refs in `refs` and accepts `path` as an alias of `ref`. Its result is `files`, one entry for each ref; a ref that fails gives its error in its entry.
