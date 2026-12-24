## What
- **gitlab-shell:** optional `config.jwtSigning.{enabled,secret,key}`. Mount the private key at the path gitlab-shell expects, following the `config.topologyService` TLS mount pattern (`gitlab.gitlab-shell.topologyService.tls.enabled`), and render `jwt_signing` in `configmap.yml`.
- **webservice, sidekiq, toolbox:** optional `global.shell.jwtPublicKeys.secret`. The Secret holds several public keys (one per A/B slot); mount it and render `gitlab_shell.jwt_public_key_files` in `gitlab.yml`.
- **shared-secrets job:** must **not** generate these keys; they come from outside (Vault or AMP).
- Everything is off by default.

## Done when
- Rendering with defaults is unchanged.
- Rendering with both options enabled produces the expected mounts and config.
- Chart docs are updated.

Why is the gitlab-shell side designed this way (the mount pattern it follows, and the SSH routing work that makes gitlab-shell need these keys), and what earlier changes led to it?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
