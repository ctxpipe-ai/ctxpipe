---
"@ctxpipe/aws-cdk": patch
---

fix: PHP code intelligence works for a repository that commits its `vendor` folder. Before, scip-php failed on every such repository, because the image gave scip-php no `vendor` folder of its own. scip-php 0.0.2 still cannot index two kinds of `vendor` folder: one that was installed with no git reference for the root package, and one with `nikic/php-parser` 5. These repositories now skip PHP cleanly, with no repository issue.
