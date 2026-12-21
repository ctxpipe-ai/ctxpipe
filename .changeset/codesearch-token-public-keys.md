---
"@ctxpipe/aws-cdk": minor
---

improvement: **Codesearch:** The backend and the worker sign each codesearch token with an Ed25519 private key, and codesearch verifies it with the public key. `cdk deploy` makes the key pair and keeps it. On Docker Compose, set `CODESEARCH_TOKEN_PRIVATE_KEY` and `CODESEARCH_TOKEN_PUBLIC_KEYS` (see [Docker deployment](https://docs.ctxpipe.ai/docs/self-hosting/deployment/docker)). Without them, the backend signs with `AUTH_SECRET`, as before. In this release, codesearch still accepts the tokens of `AUTH_SECRET`, so that no token fails during the upgrade. A later release requires the key pair, and then codesearch holds no key that can sign a token.
