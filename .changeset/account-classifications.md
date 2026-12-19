---
"@ctxpipe/aws-cdk": minor
---

feature: Operators can classify users and organizations as customer, internal or test with `admin.classify-accounts`. The console views expose the effective class and any override. Before rolling back to a release without these columns, drop the two views as described in the upgrade guide.
