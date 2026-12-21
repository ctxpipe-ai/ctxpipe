---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws doctor` finds each known blocker before a deploy and gives the fix, with no change in the account. It checks the credentials, the region, the DNS zone or certificate, the VPC, the CDK bootstrap, the stack state, SES, Bedrock model access, the quotas, the Aurora version and the key of the decision model. The texts tell you to sign in to AWS and to set the key yourself, in your own terminal or in the AWS console, never in a command that an agent runs.
