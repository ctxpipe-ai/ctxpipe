---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws deploy --yes` runs `ctxpipe aws doctor` and stops on a blocker. Then it makes the secret of the decision model key and the SES identity, runs `cdk bootstrap` when needed, and runs `cdk deploy`. Without a Route 53 zone and without a certificate, it requests a certificate and gives the DNS records for your DNS admin. When the deploy fails, it reads the failed stack events and tasks before the rollback removes them, and names the doctor check of each known cause.
