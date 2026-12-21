---
"@ctxpipe/aws-cdk": minor
---

feature!: **AWS CDK:** `CtxPipe` can use AWS resources that you have. The stack makes each resource only when you omit its prop:
- `network`: a VPC and its subnets. While the sandbox host is on, give private subnets that only ctxpipe uses: Agent Vault on the host can connect to each address in them.
- `customDomain.hostedZone`: a Route 53 hosted zone, now optional.
- `customDomain.certificate`: an issued ACM certificate.
- `email`: the SES domain and sender.
- `loadBalancer`: the allowed CIDRs, or your own security group. Use a group that only this load balancer uses: a workload in the same group can reach the backend directly.

Without a zone, the stack output `DnsRecords` gives the records for your DNS admin. The backend sends mail through the SES API with its task role, so the stack makes no IAM user and no access key. Docker Compose can use the SES API too (`EMAIL_TRANSPORT=ses`). `customDomain.hostedZone` replaces `customDomain.hostedZoneId`, and the `smtpSecret` property and the `SmtpSecretArn` output are removed (see [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2)).
