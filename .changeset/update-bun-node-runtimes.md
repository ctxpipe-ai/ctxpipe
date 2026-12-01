---
"@ctxpipe/aws-cdk": patch
---

improvement: The service images now use Bun 1.4.4 and Node 24.22.1, and the chat sandbox image uses Node 24.22.1 with the updated Debian `ca-certificates`. The custom-resource Lambda functions now run on Node.js 24 (`nodejs24.x`). These releases no longer trust eight eMudhra intermediate CA certificates that the root programs removed in October 2026. The older images still accept TLS connections through those intermediates.

Upgrade: follow [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).
