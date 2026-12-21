---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws doctor` finds each known blocker before a deploy and gives the fix, with no change in the account. It checks the credentials, the region, the DNS zone or certificate, the VPC, the CDK bootstrap and the stack state. It also checks SES, Bedrock model access, the quotas, the Aurora version and the key of the decision model. Doctor sends the key to no service, and it names the provider and the endpoint that get the key. The texts tell you to sign in to AWS and to put the key in its secret yourself. Do this in your own terminal or in the AWS console, never in a command that an agent runs.
