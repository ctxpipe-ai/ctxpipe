---
"@ctxpipe/aws-cdk": major
---

feature!: **AWS CDK:** `CtxPipe` can use AWS resources that you have. The stack makes each resource only when you omit its prop:
- `network`: a VPC and its private subnets, and `agentSubnetCidr`, a free IPv4 range (/16 to /26) in which the stack makes the subnets of the agent sandboxes and of Agent Vault. Give private subnets that only ctxpipe uses: Agent Vault may connect to the addresses in them.
- `customDomain.hostedZone`: a Route 53 hosted zone, now optional.
- `customDomain.certificate`: an issued ACM certificate.
- `email`: the SES domain and sender.
- `loadBalancer`: the allowed CIDRs, or your own security group. Use a group that only this load balancer uses: a workload in the same group can reach the backend directly.

Without a zone, the stack output `DnsRecords` gives the records for your DNS admin. The backend sends mail through the SES API with its task role, so the stack makes no IAM user and no access key. `customDomain.hostedZone` replaces `customDomain.hostedZoneId`, and the `smtpSecret` property and the `SmtpSecretArn` output are removed (see [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2)).
