---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws init` writes a CDK app that deploys ctxpipe to your AWS account with `@ctxpipe/aws-cdk` 4.0.0, also into a VPC, with a certificate and with allowed CIDRs that you give (`--vpc-id`, `--private-subnet-ids`, `--certificate-arn`, `--allowed-cidrs`). Give the decision model of the knowledge plane with `--decision-provider` (`openai`, `gemini` or `openrouter`), and optionally `--decision-model` and `--decision-base-url`.
