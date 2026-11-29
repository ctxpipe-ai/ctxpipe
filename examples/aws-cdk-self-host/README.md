# `@ctxpipe/aws-cdk-self-host`

An example that self-hosts ctxpipe on AWS with `@ctxpipe/aws-cdk`.

This directory is a private workspace package; it is **not** published.

## What it deploys

One CloudFormation stack whose resources are defined entirely by `CtxPipe`. See [packages/aws-cdk/README.md](../../packages/aws-cdk/README.md) for the construct reference.

## Prerequisites

1. **AWS credentials** for a sandbox account with permissions to create the resources listed in the package README.
2. **Region**: use one that supports Neptune and SES (for example `us-east-1`).
3. **Tooling**: Node.js 24+, pnpm 11, AWS CLI for the same account.
4. From the repo root:

   ```bash
   pnpm install
   ```

5. **Bootstrap CDK** once per account/region:

   ```bash
   pnpm --filter @ctxpipe/aws-cdk-self-host cdk bootstrap
   ```

`pnpm cdk ...` in this example package now runs through Turbo and automatically builds `@ctxpipe/aws-cdk` first.

## Configuration

The entrypoint [`bin/app.ts`](./bin/app.ts) reads CDK context and passes **`CtxPipeProps`**: `orgSlug`, optional `size`, `modelProvider`, and `customDomain`. Service image tag selection is internal to `@ctxpipe/aws-cdk` and release-managed. **Validation is performed inside `CtxPipe`**, not in this example.

At deploy time you can override values with CLI `-c` or by editing [`cdk.json`](./cdk.json). The defaults in `cdk.json` are placeholders (`acme`, `app.example.com`, `Z0123456789ABCDEF`). With them, `cdk synth` works, but a deploy fails. Give your own values with `-c` for each deploy, smoke, and teardown.

| Context key      | Maps to                                                   |
| ---------------- | --------------------------------------------------------- |
| `orgSlug`        | `orgSlug`                                                 |
| `domainName`     | `customDomain.domainName`                                 |
| `hostedZoneId`   | `customDomain.hostedZoneId`                               |
| `modelFast`      | `modelProvider.models.fast` → `MODEL_FAST_NAME`           |
| `modelMedium`    | `modelProvider.models.medium` → `MODEL_MEDIUM_NAME`       |
| `modelHigh`      | `modelProvider.models.high` → `MODEL_HIGH_NAME`           |
| `modelEmbedding` | `modelProvider.models.embedding` → `MODEL_EMBEDDING_NAME` |
| `size`           | optional `size` (`small` default, or `medium`/`large`)    |
| `stackName`      | optional stack id/name (default `CtxpipeSelfHostE2E`)      |

Bedrock model specs use **dot** ids with optional **`reasoning.effort`** query params (see [`cdk.json`](./cdk.json)), for example `openai.gpt-oss-120b-1:0?reasoning.effort=low`. The backend adapter maps that to Bedrock OpenAI-compatible Chat Completions (`reasoning_effort`) — not raw OpenRouter syntax. Enable each model id in the Bedrock console for your deploy region before smoke-testing chat/embeddings.

The embeddings use Cohere Embed v4. `modelEmbedding` (`cohere.embed-v4:0`) is the model of the old knowledge store. In a US or EU region, the new knowledge store uses Cohere Embed v4 through the inference profile of the geography (`us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0`). In another region, it uses Titan Text Embeddings V2 in the region, which is about 10 times slower. Enable these models in the Bedrock console. At the default quotas of a new AWS account in a US region, the first knowledge projection of a Workspace of 2,000 chunks takes about 3 minutes.

Workspace chat and ingestion send each tier to the Bedrock Chat Completions API, so each tier must be an OpenAI model that this API serves. The example uses `openai.gpt-oss-120b-1:0`, because a new AWS account can call it. A new account gets the GPT-6 models (for example `openai.gpt-6-luna`) only after AWS enables them for the account. Until then, a call answers `403` with "is not available for this account".

Do not commit secrets; pass any local overrides via `-c` only when needed.

## Observability

`otel` is unset; to export, add `otel` in [`bin/app.ts`](./bin/app.ts) — see the [aws-cdk README](../../packages/aws-cdk/README.md#observability).

## Manual e2e

`e2e` deploys the stack, runs the smoke, and then runs the full teardown. Each step gets the same `-c` values. The teardown also runs when the deploy or the smoke fails, so a failed run leaves no cost.

```bash
pnpm --filter @ctxpipe/aws-cdk-self-host e2e -- \
  -c orgSlug="acme" \
  -c size="small" \
  -c domainName="app.example.com" \
  -c hostedZoneId="Z0123456789ABCDEF"
```

To keep the stack for debugging, use `e2e:keep` with the same `-c` values. It does not run the teardown.

### Smoke

`smoke` waits until `GET https://<domainName>/.status` answers `{"status":"ok"}`. Then it runs the backend's `validateTarget` checks: the status, the UI, the OAuth metadata, the MCP challenge, and the OpenAPI spec. Set `VALIDATE_API_KEY` to a personal API key of a test organization to add an MCP read (`list_workspaces`). A new stack has no organization, so without the key the smoke skips the MCP read. The smoke runs the checks with Bun (`apps/backend/src/scripts/validateTarget.ts`), so install Bun.

```bash
# The origin from -c domainName (or cdk.json)
pnpm --filter @ctxpipe/aws-cdk-self-host smoke -- -c domainName=app.example.com

# Any origin, with the MCP read
VALIDATE_API_KEY=... pnpm --filter @ctxpipe/aws-cdk-self-host smoke https://app.example.com
```

`--timeout-minutes <n>` sets the longest wait for `/.status` (default 20).

### Teardown

`teardown` deletes the CloudFormation stack and then the resources that the removal policies keep:

- the codesearch EFS file system (`RETAIN`)
- the final Aurora and Neptune snapshots (`SNAPSHOT`)
- the snapshot of the ClickHouse data volume (`SNAPSHOT`)
- the cold-parts S3 bucket of ClickHouse (`RETAIN`), with its objects
- the secrets in their recovery window, and the log groups of the stack

The teardown deletes only resources of the stacks with the given name: the live stack and each deleted stack that CloudFormation still lists (90 days). It gets their ids from CloudFormation, not from a name pattern. Thus it also cleans up after an earlier run with the same stack name. It uses `DeleteStack` directly, so it also works when `cdk destroy` cannot synth the app. At the end, it checks that no NAT gateway, ALB, running ECS service, EBS snapshot, or bucket of the stack is left, and exits 1 if one is.

```bash
# Preview first
pnpm --filter @ctxpipe/aws-cdk-self-host teardown -- --dry-run -c stackName=CtxpipeSelfHostE2E

# Apply
pnpm --filter @ctxpipe/aws-cdk-self-host teardown -- -c stackName=CtxpipeSelfHostE2E
```

| Flag | Meaning |
| --- | --- |
| `--dry-run` | Print actions only |
| `-c stackName=…` | The stack name (default `CtxpipeSelfHostE2E`) |

`teardown` keeps the CDK bootstrap stack (`CDKToolkit`) and the imported Route53 hosted zone. CloudFormation deletes the SES identity with the stack. `destroy` (`cdk destroy`) deletes only the stack and leaves all of the leftovers above.

The scripts read `-c stackName=…` and `-c domainName=…` first, then `CDK_STACK_NAME` and `DOMAIN_NAME`, then `cdk.json`.

## Upgrading an existing stack

Published `@ctxpipe/aws-cdk` versions are the upgrade unit. Bump the package and redeploy — no new `CtxPipe` props, no second `DATABASE_URL` in this example app, and no `psql`.

```bash
pnpm update @ctxpipe/aws-cdk
pnpm --filter @ctxpipe/aws-cdk-self-host cdk synth
pnpm --filter @ctxpipe/aws-cdk-self-host cdk deploy
```

`cdk deploy` runs the migrate task (creates `ctxpipe_app` when missing and rewrites the runtime `DATABASE_URL` secret), then rolls ECS. Do not retag images by hand.

### Expected runtime

- `cdk deploy`: roughly 25–30 minutes on first run (Aurora, Neptune, SES custom resource).
- `smoke`: polls `/.status` every 15 s for up to 20 minutes (ECS and migrations).
- `cdk destroy` / `teardown`: roughly 10–15 minutes for the stack delete, plus a short orphan-purge pass.

### When smoke fails

1. CloudWatch Logs for `ctxpipe-backend`, `ctxpipe-worker`, `ctxpipe-codesearch`, `ctxpipe-migrate`.
2. ECS service events and task health.
3. ALB target group health for `/.status`.

## Cost note

While the stack runs, these resources cost money all the time: the NAT gateway, Aurora, Neptune, the ALB, the Fargate tasks, the sandbox host (EC2, `t4g.medium` at size `small`), and the ClickHouse knowledge store host (EC2, `t4g.large` at size `small`, with its EBS data volume). In `us-east-1`, the total is usually a few dollars per hour. Delete the stack when you are done.

After a delete, these leftovers continue to cost storage: the EFS file system, the final Aurora and Neptune snapshots, the ClickHouse volume snapshot, and the cold-parts S3 bucket. Use `pnpm teardown`, not `cdk destroy` or the console, so that none of them stays.

## Cleanup caveats

The construct uses conservative removal policies. Aurora, Neptune, and the ClickHouse data volume take a snapshot on delete (`RemovalPolicy.SNAPSHOT`). The codesearch EFS file system and the cold-parts S3 bucket stay (`RemovalPolicy.RETAIN`). Secrets Manager keeps deleted secrets in a recovery window. `pnpm teardown` removes all of them.
