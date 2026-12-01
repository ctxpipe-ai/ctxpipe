---
"@ctxpipe/aws-cdk": patch
---

fix: Codesearch now indexes Ruby repositories. Before, scip-ruby failed on each Ruby repository, because the call gave it no folder. The call now gives the checkout folder. scip-ruby ignores the Sorbet config of the repository (`--no-config`). When Sorbet finds errors in the code, scip-ruby still writes a full index, and codesearch keeps it.
