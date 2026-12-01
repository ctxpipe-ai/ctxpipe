---
"@ctxpipe/aws-cdk": patch
---

improvement: ClickHouse on the knowledge store host has the memory limits of the hosted node: at most 70% of the host's memory, smaller caches, and a bound on the entries of the cold cache. The boot script of the host changes, so the next deploy replaces the host. The data volume stays, and the new host attaches it.
