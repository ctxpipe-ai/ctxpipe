---
"@ctxpipe/aws-cdk": patch
---

fix!: **Sign-in:** Better Auth moves to 1.7.25, with the fix for GHSA-965c-763c-88jm (CVE-2026-114607). ctxpipe does not enable the Magic Link plugin of that advisory. A migration adds the tables of the Better Auth 1.7 OAuth provider. Breaking: the API and MCP refuse a key-bound (DPoP) access token. A sign-in or an MCP authorization that started before the upgrade must start again.
