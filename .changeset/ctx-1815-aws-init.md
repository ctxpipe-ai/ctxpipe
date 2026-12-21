---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws init` writes a CDK app that deploys ctxpipe to your AWS account with `@ctxpipe/aws-cdk` 4.0.0. It can use a VPC and private subnets that you have (`--vpc-id`, `--private-subnet-ids`), an ACM certificate (`--certificate-arn`) and allowed CIDRs (`--allowed-cidrs`). You choose the decision model of the knowledge plane: `--decision-provider` (`openai`, `gemini` or `openrouter`, with no default), and optionally `--decision-model` and `--decision-base-url`. Its key is in one Secrets Manager secret for each provider and endpoint, so the key of one endpoint never goes to another. Each `ctxpipe aws` command prints one object with `--json`, and its exit code tells an agent what to do next.
