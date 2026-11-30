---
"@ctxpipe/aws-cdk": major
"ctxpipe": patch
---

feature!: `CtxPipe` can use an AWS setup that you have. Each new prop takes a resource that you have, and the stack makes the resource only when you omit the prop:

- `network`: an existing VPC (`vpc`), `privateSubnets` (subnets that only ctxpipe uses; required while the sandbox host is on, because Agent Vault on the host may connect to each address in them), and optional `publicSubnets`. Default: a new VPC, as before. One ctxpipe stack fits in a VPC (the Cloud Map namespace `ctxpipe.local`).
- `customDomain.hostedZone`: a Route 53 hosted zone, now optional. It replaces `customDomain.hostedZoneId`.
- `customDomain.certificate`: an issued ACM certificate. Synth fails when you give neither a zone nor a certificate.
- `email`: the SES domain (`domain`) and the sender (`fromAddress`). Default: the zone name, else the app domain.
- `loadBalancer`: `allowedCidrs` (IPv4 only; default: all addresses), or your own `securityGroup`. Give a security group that only this load balancer uses.

Without a zone, the new stack output `DnsRecords` gives the records for your DNS admin: the domain as a CNAME to the load balancer, and the three DKIM CNAMEs. The construct has the new read-only properties `vpc`, `loadBalancer` and `cluster`. `deploymentNeeds(props, { region })` takes no `hostedZoneName`, and it tells whether the stack makes a VPC (`network.createsVpc`). The app of `ctxpipe aws init` and `ctxpipe aws doctor` give the hosted zone in the new form.

The stack makes no IAM user and no access key. The backend and the worker send mail through the SES API with their task roles (`EMAIL_TRANSPORT=ses`). The `smtpSecret` property and the `SmtpSecretArn` output are gone.

Action for a 3.x app: change one line.

```ts
// 3.x
customDomain: { domainName: "app.example.com", hostedZoneId: "Z0123456789ABCDEF" },
// 4.0.0
customDomain: {
  domainName: "app.example.com",
  hostedZone: route53.HostedZone.fromHostedZoneAttributes(stack, "Zone", {
    hostedZoneId: "Z0123456789ABCDEF",
    zoneName: "example.com",
  }),
},
```

The upgrade keeps the certificate, the alias records, the SES identity and its DKIM records. CloudFormation deletes the lookup of the zone name and its Lambda, the SES SMTP IAM user and its access key, and the SMTP secret.
