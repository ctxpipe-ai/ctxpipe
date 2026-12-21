---
"@ctxpipe/aws-cdk": patch
---

improvement: **Codesearch:** codesearch indexes TypeScript and JavaScript with scip-tsrs, and Python with pyrefly, with less memory and time. A project with `.svelte` files still uses scip-typescript. codesearch runs one SCIP indexer at a time, beside at most one Zoekt index, and gives it a Node heap from the memory of the task. Thus a large repository no longer stops at the heap limit.
