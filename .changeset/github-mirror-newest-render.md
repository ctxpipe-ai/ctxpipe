---
"@ctxpipe/aws-cdk": patch
---

fix: **GitHub mirror:** When two syncs of one pull request or issue overlap, the mirror file keeps the newest GitHub version. A merge model no longer rewrites, deletes or marks the file. When the order of two versions is not known, the file stays as it is and the sync fails with the reason.
