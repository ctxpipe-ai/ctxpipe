---
"@ctxpipe/aws-cdk": patch
---

fix: PHP indexing no longer fails on a repository without a `vendor` folder. scip-php gives no index without the `vendor` folder of the repository, and the indexers download no dependencies. So a repository without `vendor/autoload.php` and `vendor/composer/installed.php` now skips PHP code intelligence cleanly, and the repository shows no issue for it. A repository that commits its `vendor` folder still gets a PHP indexing failure.
