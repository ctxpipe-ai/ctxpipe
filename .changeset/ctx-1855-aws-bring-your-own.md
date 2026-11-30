---
"ctxpipe": minor
---

feature: `ctxpipe aws` deploys into a setup that you have. `init` takes `--vpc-id` (a VPC with public and private subnets), `--certificate-arn` and `--allowed-cidrs` (the word `cloudflare` gives the published Cloudflare ranges). When no Route 53 zone of the account holds the domain, the DNS is external: `init` writes the issued ACM certificate that covers the domain, if there is one. `doctor` adds the checks `network.vpc` and `dns.certificate`. `deploy` requests the certificate when there is none, and at the end it gives the DNS records for your DNS admin.
