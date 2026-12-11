---
"@ctxpipe/aws-cdk": minor
---

feature: **AWS CDK:** The new function `deploymentNeeds(props, { region })` gives the facts of this release for a set of props, with no AWS call. It gives the models that the stack calls, the Aurora PostgreSQL version and the CDK bootstrap version. It also gives the Service Quotas of the size, the SES sender, and the monthly cost of the size.
