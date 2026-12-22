# Maintain `@ctxpipe/aws-cdk`

Rules for agents that change the construct or its self-host example.

## `@ctxpipe/aws-cdk` self-host deploy ordering
- **Rule:** run Postgres migrations as an internal CloudFormation custom resource that launches ECS `MigrateTask` (`RunTask` + `DescribeTasks` polling), then add explicit dependencies from ECS services to that custom resource so app rollout waits for schema readiness; keep migration task definition output internal-only.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## `@ctxpipe/aws-cdk` auth secret ownership
- **Rule:** treat Better Auth `AUTH_SECRET` as construct-managed infrastructure secret; generate it in Secrets Manager and inject task env from a named JSON key (`AUTH_SECRET`) instead of requiring callers to pass secret values into CDK props/context.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## `@ctxpipe/aws-cdk` self-host upgrades stay `cdk deploy`
- **Rule:** AWS self-hosters pick up construct-managed infra (new DB roles, secret rewrites, migrate-time provisioning) by bumping `@ctxpipe/aws-cdk` and running `cdk deploy`. Do not add `CtxPipe` props, a second connection string in the operator CDK app, or operator `psql` for work the construct can do. When that operator-visible behavior changes, update [`packages/aws-cdk/README.md`](README.md) and `apps/docs` self-hosting upgrade/AWS pages so the story remains bump-package-then-deploy.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** user requirement (RLS two-role split; candidate `2f0d95e99ba317d8`)

## `@ctxpipe/aws-cdk-self-host` CDK command orchestration
- **Rule:** define Turbo task `cdk:exec` with `dependsOn: ["^build"]` and wrap user-facing `pnpm cdk ...` to run through Turbo so workspace dependency `@ctxpipe/aws-cdk` is built automatically before synth/deploy/destroy flows.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md
