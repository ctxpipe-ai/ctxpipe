---
"ctxpipe": minor
---

feature: `ctxpipe aws` deploys into a setup that you have. `init` takes `--vpc-id` with `--private-subnet-ids` (a VPC with public subnets, and the private subnets that only ctxpipe uses), `--certificate-arn` and `--allowed-cidrs` (IPv4 only; the word `cloudflare` gives the published Cloudflare IPv4 ranges). The Cloudflare ranges are shared by each Cloudflare account, so they do not prove that a request came through your zone, and they do not replace Cloudflare Access on the application. When no Route 53 zone of the account holds the domain, the DNS is external: `init` writes the issued ACM certificate that covers the domain, if there is one. `doctor` adds the checks `network.vpc` and `dns.certificate`. `deploy` requests the certificate when there is none, and at the end it gives the DNS records for your DNS admin.
