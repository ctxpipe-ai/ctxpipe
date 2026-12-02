---
"ctxpipe": minor
---

feature: `ctxpipe aws doctor` finds each known blocker before an AWS deploy (credentials and SSO time, region, DNS zone and delegation, CDK bootstrap, stack state, SES, Bedrock model access and quotas, compute quotas, the Aurora version, and the decision-model key), and gives the fix and the text for the user. It changes nothing in the account.
