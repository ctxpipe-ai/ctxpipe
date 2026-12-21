---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws init` writes a CDK app that deploys ctxpipe to your AWS account with `@ctxpipe/aws-cdk` 4.0.0. It can use a VPC and private subnets that you have (`--vpc-id`, `--private-subnet-ids`), an ACM certificate (`--certificate-arn`) and allowed CIDRs (`--allowed-cidrs`). Each `ctxpipe aws` command prints one object with `--json`, and its exit code tells an agent what to do next.
