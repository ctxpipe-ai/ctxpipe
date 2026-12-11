---
"@ctxpipe/aws-cdk": patch
---

improvement: **Images:** The service images run on Node 26.13.1 and Bun 1.4.5, and build from base images that are pinned to a tag and a digest. They take the dependency updates up to 2026-12-07, among them React 19.3, Vite 8, Hono 4.13, OpenTelemetry JS SDK 2, evlog 2.37 and OpenCode 1.19.6. The codesearch and chat sandbox images use Debian 13. The custom-resource Lambda functions run on Node.js 24. The connectors use a new file name library. Thus an emoji or a special letter in a title can give a new file name at the next sync.
