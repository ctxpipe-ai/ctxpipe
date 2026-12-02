---
"@ctxpipe/aws-cdk": minor
---

improvement: The backend signs its codesearch tokens with an Ed25519 key, and codesearch verifies them with the public key only. `cdk deploy` makes the key pair. On Docker Compose, set `CODESEARCH_TOKEN_PRIVATE_KEY` and `CODESEARCH_TOKEN_PUBLIC_KEYS` (see the Docker deployment page). A later release requires them.
