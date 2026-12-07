---
"@ctxpipe/aws-cdk": patch
---

fix: codesearch checks each SCIP document on the wire before it decodes it. The merge and the graph read drop a document above the decode budget, and a document with a path field (or another field that must hold one value) more than once, so that the path check and the graph read the same path. A SCIP file above 1 GiB is skipped, and the output of an index run is limited to 1 GiB for each file and 2 GiB in all.
