---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws deploy --yes` runs `ctxpipe aws doctor`, stops on a blocker, does the fixes that it can (the SES identity, `cdk bootstrap`, and a certificate with the DNS records for your DNS admin), and runs `cdk deploy`. When the deploy fails, it reads the failed stack events and tasks before the rollback removes them, and names the doctor check of each known cause.
