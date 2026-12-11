---
"@ctxpipe/aws-cdk": minor
---

feature!: **AWS CDK:** `CtxPipe` can use AWS resources that you have: a VPC and its subnets (`network`), a Route 53 hosted zone (`customDomain.hostedZone`, now optional), an issued ACM certificate (`customDomain.certificate`), the SES domain and sender (`email`), and the access to the load balancer (`loadBalancer.allowedCidrs`, or your own `securityGroup`). The stack makes each resource only when you omit its prop. Without a zone, the stack output `DnsRecords` gives the records for your DNS admin. The backend sends mail through the SES API with its task role, so the stack makes no IAM user and no access key. Docker Compose can use the SES API too (`EMAIL_TRANSPORT=ses`). Breaking: `customDomain.hostedZone` replaces `customDomain.hostedZoneId`, and the `smtpSecret` property and the `SmtpSecretArn` output are removed (see [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2)).
