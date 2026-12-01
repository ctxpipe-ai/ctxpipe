---
"@ctxpipe/aws-cdk": patch
---

improvement: The service images now use Bun 1.4.4, and the chat sandbox image has the updated Debian `ca-certificates`. The custom-resource Lambda functions now run on Node.js 24 (`nodejs24.x`). Bun 1.4.4 and the updated `ca-certificates` no longer trust eight eMudhra intermediate CA certificates that the root programs removed in October 2026. The older images still accept TLS connections through those intermediates.
