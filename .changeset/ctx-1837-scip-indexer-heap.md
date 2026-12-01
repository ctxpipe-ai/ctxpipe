---
"@ctxpipe/aws-cdk": patch
---

fix: codesearch gives the one SCIP indexer (`scip-python`, `scip-typescript`) a larger Node heap (CTX-1837). The heap is 80% of the codesearch memory, less the memory of the other users. These users are the service, one `zoekt-index` in each other indexer slot, and the indexer outside its heap. In a 6 GiB codesearch with two slots, the heap goes from 2304 MB to 2995 MB. In an 8 GiB codesearch (`medium`), it goes from 3072 MB to 4633 MB. In a 12 GiB codesearch (`large`), it goes from 4608 MB to 7910 MB. A large Python repository and a large TypeScript extension that stopped at the old heap limit now index. In a 4 GiB codesearch (`small`) with one slot, the heap goes from 3072 MB to 1996 MB, so that the indexer and the service stay below 80% of the memory.
