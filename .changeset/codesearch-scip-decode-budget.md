---
"@ctxpipe/aws-cdk": patch
---

fix: codesearch makes an estimate of the decode heap of each SCIP document and external symbol on the wire before it decodes it. The merge and the graph read drop an entry above the budget, an entry with a path field (or another field that must hold one value) more than once, and the entries of an index after the budget of the index, so that the path check and the graph read the same path. A SCIP file above 1 GiB is skipped, and the output of an index run is limited to 1 GiB for each file and 2 GiB in all.
