# ADR-080: codesearch tokens are signed with an Ed25519 key, and codesearch holds only the public keys

**Status:** Accepted | **Date:** 2026-12-02 | **Tags:** codesearch, auth, security, aws-cdk, compose, release

Ticket: [CTX-1936](https://linear.app/ctxpipe/issue/CTX-1936). Decision: the CTO approved the change on 2026-12-02.

## Context

The backend signs a short-lived bearer token for each codesearch call. The token carries the org, the scope (a run revision or a Workspace) and the audience `codesearch`. Until this ADR, the backend signed with HS256 and `AUTH_SECRET`, and codesearch verified with the same `AUTH_SECRET`. The backend also uses `AUTH_SECRET` for Better Auth. A service that only verifies tokens must hold no key that can sign them.

## Decision

1. The backend and the worker sign each codesearch token with an Ed25519 private key (`alg: EdDSA`), from `CODESEARCH_TOKEN_PRIVATE_KEY` (PKCS8 PEM).
2. The protected header has a `kid`: the RFC 7638 JWK thumbprint of the key. Nobody configures it, so a new key needs no code change.
3. codesearch verifies with the public keys of `CODESEARCH_TOKEN_PUBLIC_KEYS` (one or more SPKI PEM blocks). It selects the key by `kid`, and it accepts only the algorithm of that key. It never holds the private key.
4. The claims, the issuer and the audience do not change.
5. Each environment has its own key pair, as a secret, never a repository value. Production and each preview have different keys.
   - `@ctxpipe/aws-cdk`: a custom resource makes the pair once in two Secrets Manager secrets and keeps it at each later deploy. Only the backend and the worker can read the private key secret. The codesearch service updates before the backend and the worker.
   - Hosted (factory): the private key is an app secret of the backend and the worker. The public key reaches codesearch by config.
   - Compose: the operator makes the pair with `openssl` and sets both values in `.env`.
6. A key change: give codesearch the old and the new public key, deploy, then give the backend and the worker the new private key, then remove the old public key.
7. The move takes two releases, so that no token fails during an upgrade:
   - Release 1: codesearch accepts the EdDSA tokens and the HS256 tokens of `AUTH_SECRET`. The backend signs EdDSA when it has the private key, else HS256.
   - Release 2: the private key and the public keys are required. codesearch rejects HS256, and no deploy gives `AUTH_SECRET` to codesearch.

## Consequences

- codesearch holds no key that signs a token or a session.
- An operator of Compose must make the key pair before release 2.
- A new environment of the hosted deploy needs its own key pair before it starts.
