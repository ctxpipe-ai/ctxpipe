---
"@ctxpipe/aws-cdk": minor
---

feature: **Ingestion:** Ingestion runs its steps in sandboxes, and writes the knowledge of each code repository into the Workspaces that link it. It writes decision files for ADRs and other design records: KEP, RFC, PEP, and design folders. It also writes Team files from `OWNERS` files, FeatureGate files, and files for more code roots (Cargo path dependencies and nested workspaces, Go `main` packages). It has no count limits: a run of a large monorepo publishes all of its files, and only byte and time limits split the work. More than one re-ingestion can run at the same time, and ingestion uses at most half of the worker slots. A push ingestion skips the steps of a root whose files did not change, so a push costs less.
