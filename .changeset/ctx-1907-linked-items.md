---
"@ctxpipe/aws-cdk": minor
---

feature!: MCP: search and read results list linked items. Each `search_knowledge` hit lists at most 3 linked items, and each unit that `read_file` opens lists at most 8. A linked item is a ref with a title and a relation, for example the pull request that closed an issue. A result never holds the text of a linked item. `search_knowledge` now gives 6 hits by default. Each snippet has at most 300 characters around the first query word. The result gives `served` one time for each Workspace, and its last line names the refs to open. A hit no longer has its own `served` or its `claims` summary: the linked items replace the summary, and `read_file` still gives all claims. A hit names its Workspace only when the search covers more than one. `read_file` takes up to 8 refs in `refs`, and it accepts `path` as another name for `ref`. Its result is `files`, with one entry for each ref. A ref that fails gives its error in its own entry.
