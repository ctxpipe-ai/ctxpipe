# `@ctxpipe/aws-cdk-self-host`

An example that self-hosts ctxpipe on AWS with `@ctxpipe/aws-cdk`.

This directory is a private workspace package; it is **not** published.

## What it deploys

One CloudFormation stack whose resources are defined entirely by `CtxPipe`. See [packages/aws-cdk/README.md](../../packages/aws-cdk/README.md) for the construct reference.

## Prerequisites

1. **AWS credentials** for a sandbox account with permissions to create the resources listed in the package README.
2. **Region**: use one that supports SES (for example `us-east-1`).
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

The entrypoint [`bin/app.ts`](./bin/app.ts) reads CDK context and passes **`CtxPipeProps`**: optional `size`, `modelProvider`, and `customDomain`. Service image tag selection is internal to `@ctxpipe/aws-cdk` and release-managed. **Validation is performed inside `CtxPipe`**, not in this example.

At deploy time you can override values with CLI `-c` or by editing [`cdk.json`](./cdk.json). The defaults in `cdk.json` are placeholders (`app.example.com`, `Z0123456789ABCDEF`, `example.com`, the ARN of the decision key). With them, `cdk synth` works, but a deploy fails. Give your own values with `-c` for each deploy, smoke, and teardown.

| Context key      | Maps to                                                   |
| ---------------- | --------------------------------------------------------- |
| `domainName`     | `customDomain.domainName`                                 |
| `hostedZoneId`   | the id of `customDomain.hostedZone` (and `customDomain.hostedZoneId` of a version before 4.0.0) |
| `hostedZoneName` | the name of `customDomain.hostedZone`, for example `example.com` |
| `modelFast`      | `modelProvider.models.fast` → `MODEL_FAST_NAME`           |
| `modelMedium`    | `modelProvider.models.medium` → `MODEL_MEDIUM_NAME`       |
| `modelHigh`      | `modelProvider.models.high` → `MODEL_HIGH_NAME`           |
| `modelEmbedding` | `modelProvider.models.embedding` → `MODEL_EMBEDDING_NAME` |
| `modelVision`    | optional `modelProvider.models.vision` → `MODEL_VISION_NAME` |
| `size`           | optional `size` (`small` default, or `medium`/`large`)    |
| `orgSlug` | optional, only for a version before 4.0.0, which requires it (4.0.0 ignores it): the slug of the one organization |
| `auroraEngineVersion` | optional, only for an older version whose pinned Aurora minor AWS no longer offers for a new cluster (3.2.0 pins `16.4`): the engine version of the cluster, for example `16.13` |
| `decisionProvider` | `decisionModel.provider` (`openrouter`, `openai` or `gemini`): Bedrock has no decision model for the knowledge plane, so synth fails without it. Default `openrouter` (Jev) |
| `decisionApiKeySecretArn` | the ARN of the Secrets Manager secret that holds the decision provider's API key (the default is a placeholder) |
| `stackName`      | optional stack id/name (default `CtxpipeSelfHostE2E`)      |

Bedrock model specs use **dot** ids with optional **`reasoning.effort`** query params (see [`cdk.json`](./cdk.json)), for example `openai.gpt-oss-120b-1:0?reasoning.effort=low`. The backend adapter maps that to Bedrock OpenAI-compatible Chat Completions (`reasoning_effort`) — not raw OpenRouter syntax. Enable each model id in the Bedrock console for your deploy region before smoke-testing chat/embeddings.

The embeddings use Cohere Embed v4. `modelEmbedding` (`cohere.embed-v4:0`) is the model of the model proxy (`/v1/embeddings`). In a US or EU region, the knowledge store uses Cohere Embed v4 through the inference profile of the geography (`us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0`). In another region, it uses Titan Text Embeddings V2 in the region, which is about 10 times slower. Enable these models in the Bedrock console. At the default quotas of a new AWS account in a US region, the first knowledge projection of a Workspace of 2,000 chunks takes about 3 minutes.

Workspace chat and ingestion send each tier to the Bedrock Chat Completions API, so each tier must be an OpenAI model that this API serves. The example uses `openai.gpt-oss-120b-1:0`, because a new AWS account can call it. A new account gets the GPT-6 models (for example `openai.gpt-6-luna`) only after AWS enables them for the account. Until then, a call answers `403` with "is not available for this account".

Do not commit secrets; pass any local overrides via `-c` only when needed.

## Observability

`otel` is unset; to export, add `otel` in [`bin/app.ts`](./bin/app.ts) — see the [aws-cdk README](../../packages/aws-cdk/README.md#observability).

## Manual e2e

`e2e` deploys the stack, runs the smoke, and then runs the full teardown. Each step gets the same `-c` values. The teardown also runs when the deploy or the smoke fails, so a failed run leaves no cost.

```bash
pnpm --filter @ctxpipe/aws-cdk-self-host e2e -- \
  -c size="small" \
  -c domainName="app.example.com" \
  -c hostedZoneId="Z0123456789ABCDEF" \
  -c hostedZoneName="example.com"
```

To keep the stack for debugging, use `e2e:keep` with the same `-c` values. It does not run the teardown.

### Smoke

`smoke` waits until `GET https://<domainName>/.status` answers `{"status":"ok"}`. Then it runs the target checks of `ctxpipe/checks` (`packages/cli/src/checks/target.ts`): the status, the UI, the OAuth metadata, the authorization server, the MCP challenge, and the OpenAPI spec. Set `VALIDATE_API_KEY` to a personal API key of a test organization to add an MCP read (`list_workspaces`). A new stack has no organization, so without the key the smoke skips the MCP read.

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
- the final Aurora snapshot (`SNAPSHOT`), and the final Neptune snapshot that a stack of a version before 4.0.0 left
- the snapshot of the ClickHouse data volume (`SNAPSHOT`), also when the rollback of a failed update deleted the volume: the events of the stack still name that volume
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

## Release test

`release-test` tests the upgrade that a self-hoster does. It installs `@ctxpipe/aws-cdk` from npm, not from this workspace, in a temporary folder with `bin/app.ts` and `cdk.json` of this example. No npm install runs: the run unpacks the npm tarball of `@ctxpipe/aws-cdk`, and its dependencies (`aws-cdk-lib`, `constructs`) and the `cdk` and `tsx` programs are the copies of the workspace lockfile. The run does these steps:

1. Before it spends money, it checks that the AWS credentials are of the account in `--account-id`. It installs the `--to` version in a second folder and records the commit of its images. With `--require-checkout-match`, it stops when that version is not the code of the checkout (see below).
2. It deploys the `--from` version (default: npm `latest`) as a new stack `CtxpipeRelease-<run id>` on `r<run id>.<zone name>`.
3. It seeds the stack: one user, the organization `release-test`, an API key, and one small public repository.
4. It installs the `--to` version (default: npm `canary`) in the same folder, and deploys the same stack again. When a deploy fails, the run first records the evidence that the teardown deletes: the failed stack events, the newest events and stopped tasks (reason and exit code of each container) of each ECS service, and the health of each target.
5. It checks that the upgrade kept the stateful resources (Aurora, Neptune, EFS, the ClickHouse volume, the cold-parts bucket) and the seed (the user, the organization, the repository, the API key on MCP). A release can declare the delete of a stateful resource, for example 4.0.0 removes Neptune. The list is [`packages/aws-cdk/src/upgrade-exceptions.json`](../../packages/aws-cdk/src/upgrade-exceptions.json), which the upgrade-safety test of the package reads too. Such a delete passes only when its final snapshot exists. A replacement, an undeclared delete, or a delete with no snapshot fails.
6. It runs the smoke with a new API key. It makes a Workspace of the public `.ai/memory` folder of this repository, and waits for its hydrate and its knowledge projection.
7. It asks four questions of `apps/backend/evals/knowledge/fixtures/ctxpipe-memory.dataset.json` with `search_knowledge` over MCP. A question passes when the answer is not partial and a file that answers it is in the first 10 hits. Then `get_related` from the first answer must give results and not be partial.
8. It signs up and signs in a second user, and it runs one chat turn in the Workspace.
9. It always runs the teardown. Then it deletes the DNS records under the run's domain (the stack delete keeps the validation record of its certificate), the decision key secret and the SES identities of the run. It sweeps the account again each minute until nothing of the run is left, for at most 20 minutes. The sweep fails the run when a resource of the run is left: a stack, an instance, a volume, a snapshot, an Elastic IP, a network interface, an EFS, a bucket, a secret, an SES identity, a log group, an automated backup of Aurora, or a DNS record in the zone. The teardown and the sweep take the resources of the stack from CloudFormation: the resources that it lists, and each resource that its events name. A rollback of a failed update removes the new resources from the stack and keeps the retained ones (a bucket, a log group, a volume snapshot), so only the events still name them.

The run writes a JSON report (`--report`, default `release-test-report.json`): the versions, the models, the size, each step with its time and its error, the record of each failed deploy, the time from the process start to the listen of each backend task that the upgrade started (ECS registers a task in the target group before it listens, so a slow start fails the ALB health check), the start and end times, and the leftovers. It exits 1 when a step fails, when a step did not run, or with `--keep`. A failed check after the upgrade does not stop the run, so the report shows all failed checks. For the cost of a run, read the Cost Explorer cost of the account from the start to the end time of the report, one day later. The account runs only release tests, and Bedrock bills into it. The OpenRouter decision calls of one run cost cents.

Give these values with a flag or an environment variable:

| Flag | Variable | Value |
| --- | --- | --- |
| `--account-id` | `SELFHOST_ACCOUNT_ID` | The id of the AWS account of the runs. The run stops before any spend when the credentials are of another account |
| `--zone-id` | `SELFHOST_ZONE_ID` | A public Route53 hosted zone of the account that the runs share. The run adds its records and the teardown removes them. Not with `--domain` |
| `--zone-name` | `SELFHOST_ZONE_NAME` | The domain of that zone |
| `--inbox-command` | `SELFHOST_INBOX_COMMAND` | A command that gets `<address> --link <url prefix> --timeout <seconds>` and prints the first link of the newest mail to the address that starts with the prefix (for example `factory inbox wait`) |
| `--email-domain` | `SELFHOST_EMAIL_DOMAIN` | The domain of that inbox. The test addresses are `agent+selfhost-<run id>-<role>@<domain>` |

Other flags: `--from <version or tag>`, `--to <version or tag>`, `--size <small, medium or large>` (default `small`, the default of `CtxPipe`; the run that counts for a release uses the default), `--keep` (no teardown, for debugging), and `--require-checkout-match`. With `--require-checkout-match`, the run fails when the `--to` version is not the code of the checkout: the release build stamps the commit of its images (`PINNED_SERVICE_IMAGE_TAG`). At that commit, the construct source (`packages/aws-cdk/src`) and the source of the images (`apps/`, `shared/`, `scripts/chat-sandbox/`, `patches/`, and each other file that the image builds read; `scripts/lib/release/deployed-code.json` holds the full list, the key of the check reads the same list, and a test checks it against the Dockerfiles) must be the same as at HEAD. Tests, stories, screenshots and the docs site do not count, because the stack does not ship them. When the match fails because `main` changed after the newest canary, publish a canary of `main` (run the deploy workflow by hand), and run again.

The install runs its models on Bedrock through the task role. `MODELS` in `scripts/release-test.ts` sets the chat tiers and the image model; the embedding model is the default of each version. Enable these models in the account and Region first. Bedrock has no decision model, so the decisions of the knowledge plane go to OpenRouter. The run reads that key from one macOS login keychain item, `DECISION_KEY_ITEM` in `scripts/lib/release/decision-key.ts`. It reads the key only to write a Secrets Manager secret of the run, and the teardown deletes that secret. Run it in `us-east-1`: 3.2.0 embeds with `cohere.embed-v4:0`, which other US Regions serve only through an inference profile.

An account in the SES sandbox can send only to a verified address. Thus the run first makes each test address an SES identity, and opens the verification link of SES from the inbox.

```bash
AWS_PROFILE=<sandbox profile> AWS_REGION=us-east-1 \
  pnpm --filter @ctxpipe/aws-cdk-self-host release-test -- \
  --account-id 111111111111 \
  --zone-id Z0123456789ABCDEF --zone-name selfhost-test.example.com \
  --inbox-command "factory inbox wait" --email-domain agents.example.com
```

### With an existing network and DNS at Cloudflare (`--domain`)

With `--domain selfhost-test.ctxpipe.dev`, the run deploys as a customer with a VPC and DNS at Cloudflare does (ADR-076 decision 7.3), and takes no zone flags. Both versions must have the props of 4.0.0 (`network`, `customDomain.certificate`, `loadBalancer.allowedCidrs`), so give `--from` and `--to`: they have no default with `--domain`. One run at a time uses the name: the run stops before any spend when a record is at the name or below it.

- Before the deploy, it requests an ACM certificate of the name and writes its validation CNAME at Cloudflare. It passes the issued certificate to the construct (`-c certificateArn=…`).
- `-c newNetwork=1` makes a second stack, `CtxpipeRelease-<run id>-Network`: a VPC with public and private subnets and one NAT gateway. The ctxpipe stack goes into its private subnets. `-c allowedCidrs=…` sets the published Cloudflare IPv4 ranges, so that only Cloudflare reaches the load balancer.
- After each deploy, it reads the stack output `DnsRecords`, and writes those records at Cloudflare. The token can edit each record of the zone, so the harness writes and deletes only records at the name or below it, and writes none when the output names another host: the name as a proxied CNAME to the load balancer, and the DKIM CNAMEs (not proxied). It waits until SES finds the DKIM records, because the stack sends mail from the name.
- The name is behind Cloudflare Access. The smoke and the product checks run on the agent host and pass Access through its WARP client; the run has no service token.
- The teardown deletes the ctxpipe stack, then the network stack, the certificate and each Cloudflare record at the name or below it. The sweep also fails the run on the network stack, a certificate of the name, or a Cloudflare record at the name.

The Cloudflare API token has DNS edit on the zone (`ctxpipe.dev`). A person makes it once and adds it to the login keychain of the host: `security add-generic-password -s ctxpipe-selfhost-test-cloudflare-dns -a "$USER" -w` (the item is `CLOUDFLARE_TOKEN_ITEM` in `scripts/lib/release/cloudflare-dns.ts`). The run fails with the name of the item when it is missing.

With `--record-verify`, the first deploy records the AWS answers of `ctxpipe aws verify` for its tests (`packages/cli/test/aws/verify/record-answers.ts`, with `AWS_PROFILE`): `recorded-external-dns-pending.json` before the records exist (SES DKIM pending), and `recorded-external-dns.json` after the deploy.

```bash
AWS_PROFILE=<sandbox profile> AWS_REGION=us-east-1 \
  pnpm --filter @ctxpipe/aws-cdk-self-host release-test -- \
  --account-id 111111111111 --domain selfhost-test.ctxpipe.dev \
  --from canary --to canary \
  --inbox-command "factory inbox wait" --email-domain agents.example.com
```

The proof runs of 2026-11-29 took 58 to 105 minutes; a failed upgrade with its rollback took the longest. Use an account that holds nothing else: the sweep reads the whole account.

The AWS credentials must stay valid for the whole run. An SSO session that ends during the run stops the teardown. When the teardown fails, the run still deletes the decision key secret, so that the key does not stay in the account. A later stack delete then fails on `CtxPipeSecretsDecisionModelSecret…`, because its value refers to that secret. Delete the stack again and keep only that resource (`aws cloudformation delete-stack --stack-name <stack> --retain-resources <its logical id>`). Then run `pnpm teardown -- -c stackName=<stack>`, which deletes the kept secret.

The release test is also the check `build:selfhost-release:packages/aws-cdk/CHANGELOG.md` ([`scripts/checks/README.md`](../../scripts/checks/README.md), "Builds"). Only a change to `packages/aws-cdk/CHANGELOG.md` selects it, and that file changes only in a version PR. On the version-PR branch, set the values of the table and `AWS_PROFILE`, then run `factory check`. It runs the release test with `--require-checkout-match`, and stores its pass. The release test is a step of the release before the merge of the version PR ([`.changeset/README.md`](../../.changeset/README.md)): the `Merge gate` of the version PR does not read that pass.

### Rules for test stacks

- The sandbox account holds only ctxpipe stacks under test. The agents, evals, the release test runner and the scoring run on the agent host through the factory CLI, not in the sandbox account.
- A test stack gets a name under `ctxpipe.dev`, behind Cloudflare Access. Do not add a new domain for tests. A person adds the DNS record, as the DNS administrator of a customer does.
- Each feature works with `modelProvider` kind `bedrock`. Only the decision model uses OpenRouter. Release tests run at the default Bedrock quotas of a new account, never at raised quotas, so that they show what a new self-hoster gets.
- The construct goes into a customer's existing setup. Accept existing resources (a VPC, a certificate, DNS outside Route 53, for example Cloudflare), and create one only as the default.

## Upgrading an existing stack

Published `@ctxpipe/aws-cdk` versions are the upgrade unit. Bump the package and redeploy — no new `CtxPipe` props, no second `DATABASE_URL` in this example app, and no `psql`.

```bash
pnpm update @ctxpipe/aws-cdk
pnpm --filter @ctxpipe/aws-cdk-self-host cdk synth
pnpm --filter @ctxpipe/aws-cdk-self-host cdk deploy
```

`cdk deploy` runs the migrate task (creates `ctxpipe_app` when missing and rewrites the runtime `DATABASE_URL` secret), then rolls ECS. Do not retag images by hand.

### Expected runtime

- `cdk deploy`: roughly 25–30 minutes on first run (Aurora, the ClickHouse knowledge store, SES custom resource).
- `smoke`: polls `/.status` every 15 s for up to 20 minutes (ECS and migrations).
- `cdk destroy` / `teardown`: roughly 10–15 minutes for the stack delete, plus a short orphan-purge pass.

### When smoke fails

1. CloudWatch Logs for `ctxpipe-backend`, `ctxpipe-worker`, `ctxpipe-codesearch`, `ctxpipe-migrate`.
2. ECS service events and task health.
3. ALB target group health for `/.status`.

## Cost note

While the stack runs, these resources cost money all the time: the NAT gateway, Aurora, the ALB, the Fargate tasks, the sandbox host (EC2, `t4g.medium` at size `small`), and the ClickHouse knowledge store host (EC2, `t4g.large` at size `small`, with its EBS data volume). In `us-east-1`, the total is usually a few dollars per hour. Delete the stack when you are done.

After a delete, these leftovers continue to cost storage: the EFS file system, the final Aurora snapshot, the ClickHouse volume snapshot, and the cold-parts S3 bucket. Use `pnpm teardown`, not `cdk destroy` or the console, so that none of them stays.

## Cleanup caveats

The construct uses conservative removal policies. Aurora and the ClickHouse data volume take a snapshot on delete (`RemovalPolicy.SNAPSHOT`). A stack of a version before 4.0.0 also left a final Neptune snapshot. The codesearch EFS file system and the cold-parts S3 bucket stay (`RemovalPolicy.RETAIN`). Secrets Manager keeps deleted secrets in a recovery window. `pnpm teardown` removes all of them.
