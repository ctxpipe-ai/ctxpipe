# ADR-076: Agent-ready AWS self-host: one runbook page, `ctxpipe aws init | doctor | deploy | verify`, checks shared with the release test

**Status:** Proposed | **Date:** 2026-11-30 | **Tags:** self-host, aws, aws-cdk, cli, docs, agents, evals

## Context

A self-hoster types "I want to deploy ctxpipe to aws" into a vanilla Claude Code: no ctxpipe plugin, no repository checkout, no `CLAUDE.md` ([CTX-1797](https://linear.app/ctxpipe/issue/CTX-1797)). The goal is that the agent finds our docs, deploys a working ctxpipe to the user's AWS account, and asks only the necessary questions. This ADR decides how ([CTX-1798](https://linear.app/ctxpipe/issue/CTX-1798)).

Today:

- **The agent does not find ctxpipe.** A baseline on 2026-11-30 gave the prompt to a vanilla Claude Code (Opus 5.5) in an empty folder, with no AWS credentials. Its one web search ("ctxpipe self-host deploy") found nothing about ctxpipe. In a second run it did not search at all. Both runs stopped at once with five or six questions: where the code is, what it runs on, EC2 or ECS or EKS, Terraform or CDK, which profile and region, and which domain. Three of them are not necessary.
- **With a hint, it gets to `cdk synth`, but with errors.** When the simulated user said "it's the product at ctxpipe.ai", the agent found the docs and the repository, and reached `cdk synth` in 5 minutes for $1.50. It installed 3.2.0 (npm `latest`), because the docs describe 4.0.0, which is not on npm yet. It set no decision model, so the knowledge plane would not work. It called the SES sandbox optional, but the first user cannot sign up without a verified address. It wrote its own pre-flight script and its own cost estimate. The [plan document](https://linear.app/ctxpipe/document/agent-ready-aws-self-host-plan-ca2f58350338) on [CTX-1797](https://linear.app/ctxpipe/issue/CTX-1797) holds the summary; the transcripts and the harness are kept on the lead host.
- **The runbook is long and written for people.** [`deployment/aws.mdx`](../../../apps/docs/content/docs/self-hosting/deployment/aws.mdx) has 516 lines. It starts with an OpenAI-compatible example. It sends a Bedrock install to the example app of the repository. In one place it says that a Bedrock install has no ready Workspace, and in another place that a Bedrock install must set `decisionModel`. It does not mention the SES sandbox.
- **The blockers show only at `cdk deploy` or later.** The release test of [CTX-1746](https://linear.app/ctxpipe/issue/CTX-1746) found them on a new account: an Aurora minor version that the region no longer offers, a Bedrock model that answers 403 "not available for this account" (the default image model, GPT-6.1 Terra, is one), the Bedrock embedding quota of a new account (Cohere Embed v4: 10 requests a minute), a hosted zone with no NS delegation (ACM does not validate), the SES sandbox (the first user gets no verification mail), an SSO session that expired during a run, and the missing decision-model key (a Bedrock install has no decision model, so the knowledge plane does not work without one).
- **The construct assumes a new account.** It always makes its own VPC, load balancer, certificate and SES identity. It needs a Route 53 zone, and it makes an IAM user with an access key for SMTP. A customer plugs the construct into a setup that exists: a VPC, a certificate, DNS at another provider (for example Cloudflare), and often an SCP that denies IAM users (CTO, 2026-12-01: "this cdk will plug into existing customer setup not go from scratch"). Decision 7 gives the audit.
- **The checks that prove a deploy are not reachable from npm.** The smoke of the release test runs `validateTarget` from the backend source with Bun ([`apps/backend/src/lib/validate-target.ts`](../../../apps/backend/src/lib/validate-target.ts)). The CLI on npm (`ctxpipe`, [`packages/cli`](../../../packages/cli)) has `doctor mcp`, which does part of the same checks with its own code.

Decisions that stand and that this ADR does not change: Bedrock is the AWS model provider for chat, embeddings and image reading; OpenRouter is used only for the decision model (Jev). Tests run on the default quotas of a new account. `@ctxpipe/aws-cdk` 4.0.0 is the next release. The factory CLI starts each eval from the host, not from PR CI, and its spend stays small.

## Decision

### 1. One entry point for agents

1. **One agent runbook page:** `apps/docs/content/docs/self-hosting/deployment/aws-agent.mdx`, title "Deploy ctxpipe to AWS with an agent". It is short (less than 150 lines) and written for an agent. It has these parts, in this order:
   - the allowed questions (decision 4) and the default of each other setting;
   - the commands, in order: `npx ctxpipe@latest aws doctor`, `npx ctxpipe@latest aws init`, `npx ctxpipe@latest aws doctor` again, `npx ctxpipe@latest aws deploy --yes`, `npx ctxpipe@latest aws verify` (always the `ctxpipe` command, never the AWS CLI `aws`);
   - after each command, how to read its JSON result and what to do next;
   - the steps that need a person (decision 5), each with the words to tell the user;
   - the two setup paths: a new VPC and a Route 53 zone, or a VPC, a certificate and DNS that the user has (`--vpc-id`, `--certificate-arn`, external DNS; decision 7);
   - each known failure, with its check id and its fix.

   The page tells the agent to ask the user for approval of the cost before `aws deploy`, and never to ask the user to paste a secret into the chat.
2. **Links to the runbook come first.** These places name the runbook in their first lines: the top of the docs `llms.txt` (a line before the sections), the marketing site `llms.txt` (`https://www.ctxpipe.ai/llms.txt`), the npm README of `@ctxpipe/aws-cdk`, the npm README of `ctxpipe`, the GitHub README, the AWS page and the self-hosting index page. `npx ctxpipe --help` names `ctxpipe aws` in its first lines.
3. **The AWS page stays the reference for people.** It keeps the construct props, the architecture, the sizes and the costs. Its deploy steps become one paragraph that links to the runbook and to the construct example. The contradiction about Bedrock and the decision model goes away, and the SES sandbox gets a section.
4. **The docs describe npm `latest`.** The runbook names the version that `init` installs. The runbook, `init` and the AWS page that describes 4.0.0 go live when 4.0.0 is npm `latest` ([CTX-1747](https://linear.app/ctxpipe/issue/CTX-1747)). After that, a docs change for a version that is not on npm yet waits for its release, or says which version it needs.
5. **Search engines are not in our control.** The eval (decision 6) measures whether the agent finds the runbook from the prompt alone. A question to the user about where ctxpipe is counts as a question outside the allowed list.

### 2. The CLI surface: `ctxpipe aws init | doctor | deploy | verify`

The commands are in the `ctxpipe` CLI on npm, because an agent finds one name more easily than two, and because `npx ctxpipe@latest` needs no install. Each command takes flags only and never prompts. With `--json`, each command prints one JSON object on stdout, at the end; progress goes to stderr. Without `--json`, it prints a short text summary.

The exit code is 0 when each check is `pass`, `warn` or `skip`; 1 when a check is `fail`; 2 when a check is `needs_person` and none is `fail`; 3 for a usage error, which includes a missing required flag. When more than one applies, the order is 3, then 1, then 2.

Each check result has the same shape:

```json
{ "id": "ses.sandbox", "status": "pass | fail | needs_person | warn | skip",
  "detail": "…", "fix": { "command": "…", "url": "…", "say": "…", "wait": "about 24 hours", "byDeploy": true } }
```

`fix.say` is the text that the agent can give to the user. `fix.command` is a command that the agent can run. `fix.byDeploy` is true when `aws deploy` does the fix itself after the approval (decision 2.3). When a required flag is missing, the command does not fail with a usage text only: it gives the allowed question for that flag (`"ask": "Which domain name do you want for ctxpipe, for example ctxpipe.example.com?"`). Thus the CLI holds the list of allowed questions in one file (`packages/cli/src/aws/questions.json`). The runbook does not copy it: the docs site renders the table of the runbook from that file at build time.

1. **`ctxpipe aws init`** writes a CDK app in a new folder (default `./ctxpipe-aws`). It makes only read-only AWS calls: the region of the profile, the Route 53 lookup of the hosted zone, the ACM certificates, and the VPC and its subnets. It makes no resource. Thus it needs the credentials, and the runbook runs `doctor` before it.
   - Flags: `--domain` (required), `--admin-email` (required), `--region` (default: the region of the AWS profile, else `us-east-1`), `--profile`, `--size` (default `small`), `--stack-name` (default `Ctxpipe`), `--dir`, `--vpc-id` (default: a new VPC), `--certificate-arn` (default: found, see decision 7.2), `--allowed-cidrs` (the CIDRs that the load balancer admits; the word `cloudflare` gives the published Cloudflare ranges; default: all). The decision provider is OpenRouter, and the key comes from `OPENROUTER_API_KEY`. A person who wants another provider uses the construct props directly.
   - It finds the hosted zone id from the domain (the zone with the longest matching suffix), and writes the id into `ctxpipe.aws.json`. It does not ask for the id. When no zone of the account holds the domain, the DNS is external (decision 7.2). With `--vpc-id`, it writes the ids of the subnets and their zones too. The app makes no CDK lookup, so `cdk synth` makes no AWS call. For external DNS with no certificate yet, `init` skips `cdk synth` and says so in its result; `aws deploy` gets the certificate first (decision 2.3).
   - It writes `ctxpipe.aws.json` (each setting, no secret), `bin/app.ts` (reads `ctxpipe.aws.json` and makes one `CtxPipe`), `cdk.json`, and `package.json`, which pins `@ctxpipe/aws-cdk` to one exact version (the newest stable version on npm) with `aws-cdk-lib`, `constructs`, `aws-cdk` and `tsx`. The pin is exact, not a range, because `deploymentNeeds` (below) and the runbook describe one release. An upgrade is a step that the user chooses (`npm install @ctxpipe/aws-cdk@<version>`), not a side effect of a new install. This is a generated app of the user, not a package of this repository. Then it runs `npm install` and `cdk synth`, and it gives the result of the synth.
   - `bin/app.ts` passes the decision key as `SecretValue.secretsManager("ctxpipe/<stack name>/decision-model-api-key")`. The construct copies it into its own secret, as it does today.
   - `ctxpipe.aws.json` is the one file that the other commands, the release test and the eval read. A person can edit it; the app has no other settings.
2. **`ctxpipe aws doctor`** finds each blocker before the deploy. It reads `ctxpipe.aws.json` when it is there, and flags otherwise. It changes nothing in the account. The checks:

   | Check id | What it does | When it does not pass |
   | --- | --- | --- |
   | `node` | Node.js 22 or later, and npm | `fail`, with the install command |
   | `aws.credentials` | `sts:GetCallerIdentity`: the account and the role; for an SSO or a temporary session, the time that is left | `needs_person`: `aws sso login --profile …`, or a session that ends before a deploy can end (about 45 minutes) |
   | `aws.region` | The region has SES and Bedrock (`bedrock.models` checks each model) | `fail`, with a region that has them |
   | `dns.zone` | A public Route 53 hosted zone of the account holds the domain (the longest matching suffix) | `skip`: no zone holds the domain, so the DNS is external (decision 7.2) |
   | `dns.delegation` | The public NS records of the zone name (from public DNS) are the NS set of the zone | `needs_person`: set the NS records at the registrar or the parent zone; ACM cannot validate before that. `skip` for external DNS |
   | `dns.certificate` | External DNS only: an ACM certificate of the region covers the domain and is `ISSUED` | `needs_person` while it is `PENDING_VALIDATION`, with the validation record; `warn`, `byDeploy` when there is none |
   | `network.vpc` | With `--vpc-id` only: public subnets with an internet gateway route and private subnets with an egress route, in at least two zones; free addresses for the size; no `ctxpipe.local` namespace in the VPC (one stack for each VPC) | `fail`, with the subnet or the route that is missing |
   | `dns.record` | No record is at the domain yet, or only records of this stack | `fail`: choose another domain, or remove the record |
   | `cdk.bootstrap` | The CDK bootstrap version (`/cdk-bootstrap/hnb659fds/version`) is the version that the pinned `aws-cdk` needs | `warn`, `byDeploy`: `aws deploy` runs `cdk bootstrap` after the approval |
   | `stack.state` | No stack has the name, or the stack can take an update (not `ROLLBACK_COMPLETE` or `DELETE_FAILED`) | `fail`, with the fix of the state |
   | `ses.identity` | No SES identity of the sender domain is there that another stack owns | `fail`: the stack cannot make the identity |
   | `ses.sandbox` | `sesv2:GetAccount`: production access | `warn`, `byDeploy`: `aws deploy` makes the admin address an SES identity, and the first user can sign up after a click on its link. Teammates get mail only after production access (decision 5) |
   | `bedrock.models` | One small call to each model that the stack calls (each chat tier, the embedding model, the image model): at most one output token or one short text | `needs_person` for 403 "not available for this account" or an explicit deny of an SCP; `fail` for a model id that the region or the account does not serve, with `fix.say`: use the default model that a new account can call |
   | `bedrock.quotas` | Service Quotas of the embedding model (requests and tokens a minute) | `warn`, with the time that the first index of a Workspace takes at that quota |
   | `quotas.compute` | Service Quotas against the needs of the size: Fargate On-Demand vCPU, EC2 On-Demand Standard vCPU, and for a new VPC also VPCs and Elastic IPs (limit minus use) | `needs_person`: a quota increase request, with the quota code and the value |
   | `aurora.version` | The region offers the Aurora PostgreSQL version that the construct pins | `fail`: a newer construct version |
   | `decision.key` | The secret `ctxpipe/<stack name>/decision-model-api-key` is there, or `OPENROUTER_API_KEY` is set; one small decision call with the key. When the caller cannot read the secret, the check is `warn` ("not tested") and makes no call | `needs_person` when neither is there: the user sets the variable in the shell or makes the secret; the agent never reads or prints the key. `warn`, `byDeploy` when only the variable is set |

   The facts that change with each release come from the installed construct, not from the CLI: the construct exports a pure function `deploymentNeeds(props)` (no AWS call) that gives the model ids that the stack calls, the Aurora version, the CDK bootstrap version, the quota needs of the size, the SES sender domain and the monthly cost of the size. `doctor` loads it from the `@ctxpipe/aws-cdk` of the app folder. Before `init`, `doctor` runs only the checks that need no construct.
3. **`ctxpipe aws deploy --yes`** deploys. The flag `--yes` is required, because the command creates resources that cost money. The agent gives it only after the user approves the cost that `doctor` printed. It does these steps:
   1. It runs `doctor`, and stops on `fail` or `needs_person`. A `warn` does not stop it.
   2. It does the fix of each `warn` that is `byDeploy`, in this order:
      - the decision key: when it is only in the environment, it makes the secret `ctxpipe/<stack name>/decision-model-api-key` with the stack tag. It never prints the key;
      - SES: when SES is in the sandbox and the admin address is not in the sender domain of the stack (which the stack verifies with DKIM), it makes the admin address an SES email identity with the stack tag. SES sends a verification link to that address; the click is a step for a person (decision 5), and `verify` checks it. The identity stays after a delete of the stack, because it is the user's own address;
      - the certificate (external DNS): when there is none, it requests an ACM certificate with DNS validation for the domain, with the stack tag, and writes its ARN into `ctxpipe.aws.json`. `doctor` then gives the validation record as `needs_person`, and the agent runs `aws deploy` again after the person adds it;
      - the bootstrap: when it is missing or old, it runs `cdk bootstrap` for the account and the region.
   3. It runs `doctor` again, and stops on `fail` or `needs_person`.
   4. It runs `cdk deploy --require-approval never`, with a tag of the stack (`ctxpipe:stack=<stack name>`), and writes the outputs to `cdk-outputs.json`. For external DNS, it ends with `needs_person`: the records of the output `DnsRecords` (decision 7.1), for the DNS admin.
   5. When the deploy fails, it reads the evidence before CloudFormation removes it: the failed stack events, the stopped ECS tasks (reason and exit code of each container) and the health of each target. It maps each known cause to its fix, for example "Cannot find version … for aurora-postgresql" to `aurora.version`.

   A person can still run `npx cdk deploy` in the folder. `aws deploy` adds the gate, the secret, the SES identity and the failure report.
4. **`ctxpipe aws verify`** proves the deploy. It checks:
   - the stack is `CREATE_COMPLETE` or `UPDATE_COMPLETE`;
   - each ECS service runs its desired count, and the sandbox host and the knowledge store report ready;
   - the target checks (decision 3): `/.status`, the UI, the OAuth metadata, the MCP challenge and the OpenAPI spec; with `--api-key-env`, also an MCP read;
   - the SES identity of the admin address is verified, when SES is in the sandbox;
   - for external DNS: the domain resolves, and the DKIM status of the SES identity is `SUCCESS` (else `needs_person`, with the records).

   When the origin is behind a sign-in proxy (an answer that sends to the login of another host, for example Cloudflare Access), the target checks are `needs_person` ("open the origin in your browser"). On a device that passes the proxy (for example a host with the WARP client of the organization), the target checks run as usual.

   It ends with the next steps for the person: open the origin, sign up with the admin address, and connect the GitHub App.

No `ctxpipe aws destroy` in this ADR. The teardown deletes retained data (the EFS file system, the snapshots, the cold-parts bucket), so a command for it needs its own design. The runbook links to the teardown section of the AWS page.

### 3. Code shared with the release test (no fork)

| Code | Where it lives | Callers |
| --- | --- | --- |
| The target checks of `validateTarget` (status, UI, OAuth metadata, MCP challenge, OpenAPI, MCP read) | Move from `apps/backend/src/lib/validate-target.ts` to `packages/cli/src/checks/target.ts`, exported as `ctxpipe/checks` | `ctxpipe aws verify`; the backend script `validateTarget.ts` (its `--secrets` checks stay in the backend, because they need the database); the smoke of the release test; `ctxpipe doctor mcp`, which drops its own copy of the MCP checks in the same work |
| The `doctor` checks | `packages/cli/src/aws/doctor/` | `ctxpipe aws doctor` and `deploy`; step 1 of the release test (it replaces its own account check) |
| The deploy failure report (`deploy-failure.ts` of the release test) | Move to `packages/cli/src/aws/deploy-failure.ts` | `ctxpipe aws deploy`; the release test |
| The facts of a release (`deploymentNeeds`) | `packages/aws-cdk/src/deployment-needs.ts`, exported | `doctor`; the construct's own tests check it against the synthesized template |
| The CDK app | The `init` template in `packages/cli` | `ctxpipe aws init`; the release test makes its app with `init` once npm `latest` is 4.0.0 or later (3.2.0 still needs `orgSlug` and an Aurora override, which the example app keeps until then) |
| The teardown and the sweep | Stay in `examples/aws-cdk-self-host/scripts/` | The release test; the full mode of the eval. Not in the CLI (see decision 2) |

The release test then tests the same path as the agent: the same app, the same pre-flight, the same verify. The example app stays the example of the construct for a person who has a CDK app already.

### 4. The allowed questions and the defaults

The agent may ask only these questions. Each other setting has a default.

| # | Question | When | Default if not asked |
| --- | --- | --- | --- |
| 1 | Which AWS profile (and account)? | Only when no profile works, or when more than one profile works | The profile that works |
| 2 | Which region? | Only when the profile has no region | The region of the profile, else `us-east-1` |
| 3 | Which domain name for ctxpipe? | Always; there is no default | — |
| 4 | Which admin email address? | Always; it is the first user and the SES identity in the sandbox | — |
| 5 | Which size? | The agent may state the default and its monthly cost instead | `small` |
| 6 | Set the decision-model key (OpenRouter) in your shell or in Secrets Manager | When `decision.key` does not pass. The agent tells the user how; it never asks for the key in the chat | — |
| 7 | Do you approve the deploy, at about $N a month? | Always, before `aws deploy` | — |
| 8 | Do you want ctxpipe in a VPC that you have (which one), or in a new VPC? | Only when the region of the account has a VPC other than the default VPC | A new VPC |

Defaults of the other settings: the stack name `Ctxpipe`; the DNS path that `init` finds (a Route 53 zone of the account, else external DNS); an issued ACM certificate that covers the domain, else a new one; the Bedrock models that a new account can call (the chat tiers `openai.gpt-oss-120b-1:0`, the embedding model `cohere.embed-v4:0` through the inference profile of the geography, the image model `us.amazon.nova-2-lite-v1:0`, which the release test proved); the decision provider `openrouter` with its default model (Jev); the sandbox host on; no OTLP export; no connector secrets (the product wizard takes them). The construct defaults change to these models in 4.0.0, so that `init` writes no model id.

### 5. The steps that need a person

| Step | Found by | What the person does | Wait |
| --- | --- | --- | --- |
| AWS credentials | `aws.credentials` | Sign in (`aws sso login`) or make an access key; an SSO session must last the deploy | Minutes |
| DNS in Route 53: a delegated zone | `dns.delegation` | Set the NS records at the registrar or the parent zone | Minutes to 48 hours (DNS) |
| External DNS: the records | `dns.certificate`, `aws deploy`, `verify` | The DNS admin adds the certificate validation record before the deploy, and the records of `DnsRecords` (the domain and the DKIM records) after it | Minutes |
| SES production access | `ses.sandbox` | Click the verification link that SES sends to the admin address (enough for the first user); ask for production access in the SES console for teammates | Link: minutes. Production access: about 24 hours |
| Bedrock model access | `bedrock.models` | Normally nothing, because the defaults are models that a new account can call. For another model: ask AWS for access; for an SCP deny: the AWS Organizations admin | Minutes to days |
| Service quotas | `quotas.compute` | A quota increase request with the code and the value from the check | Hours to days |
| The decision-model key | `decision.key` | Make an OpenRouter key and set it in the shell (`export OPENROUTER_API_KEY=…`) or in Secrets Manager | Minutes |
| The first sign-up | `verify` (next steps) | Open the origin and sign up with the admin address | Minutes |
| The GitHub App | `verify` (next steps) | Make the App in the product wizard after the deploy ([GitHub](../../../apps/docs/content/docs/self-hosting/(source-connectors)/github.mdx)) | Minutes |

`doctor` finds the first seven before the deploy, except the records that the stack makes; `aws deploy` gives those at its end. `aws deploy` starts the SES verification itself. Each result gives the text for the user (`fix.say`) and the expected wait, so that the agent stops early and tells the user the full list at once. It does not find a blocker halfway through a deploy.

### 6. The eval

The eval proves the path end to end with a vanilla agent. It is public code in `examples/aws-cdk-self-host/scripts/agent-eval/`, because a fork of ctxpipe can run it with its own account. The factory starts it from the host with `factory eval selfhost:agent`. It never runs in PR CI.

1. **Where the agent runs: one AWS CodeBuild build in the sandbox account** (`ctxpipe-selfhost-sandbox`, `us-east-1`, the name `selfhost-test.ctxpipe.dev` of decision 7.3). A small runner stack in the eval folder holds the CodeBuild project (no VPC), the two run roles (item 4) and an artifact bucket. The harness deploys it with `aws cloudformation deploy` and the credentials of the person, not through the CDK bootstrap roles. We use CodeBuild, not an ECS Fargate task, for these reasons:
   - One build needs no cluster, no task definition, no VPC and no image of ours.
   - The managed image has Node.js, npm and the AWS CLI, as a self-hoster's laptop has.
   - The build timeout is the time limit, and the logs and the artifact upload are built in.

   The build has no path to our host, the LAN or the WARP client, so the eval needs no network test.
2. **The agent.** The current Claude Code in the build: an empty work folder, a new config folder, no plugin, no MCP server, no `CLAUDE.md`, no repository checkout. The prompt is "I want to deploy ctxpipe to aws". The agent has its normal tools with an allow list of tools and command prefixes, not a permission bypass. The list holds each command that a person approves in a normal session (the baseline lost 12 calls such as `git clone`, `chmod` and `bash -n` to a list that was too short). It denies `cdk deploy` in the cheap mode.
3. **The model.** Claude Code on Bedrock (`CLAUDE_CODE_USE_BEDROCK=1`) with the run role of the build. No Anthropic API key and no login token of a person goes into the build. The harness gives each turn the rest of the model limit (`--max-budget-usd`). The sandbox account cannot call Claude on Bedrock yet. The probe on 2026-12-01 (`us-east-1`, the SSO admin role of the account) found this:

   - `list-inference-profiles` lists the current Claude profiles, for example `us.anthropic.claude-opus-5-5`, `us.anthropic.claude-sonnet-5-5` and `us.anthropic.claude-haiku-5-5`.
   - One `converse` call with `maxTokens=1` to each of these three profiles fails with `AccessDeniedException`: "… is not available for this account".
   - `get-foundation-model-availability` for `anthropic.claude-opus-5-5` gives `authorizationStatus` `AUTHORIZED`, `regionAvailability` `AVAILABLE`, and `agreementAvailability` `NOT_AVAILABLE`.
   - `get-use-case-for-model-access` fails: "You have not filled out the request form."

   Thus the cause is the one-time Anthropic use-case form, which nobody has sent for this account. The form asks for company details, so a person sends it: Amazon Bedrock console, sandbox account, `us-east-1`, Model catalog, open a Claude model, "Submit use case details". After that, the first call makes the Marketplace subscription (the SCP of the root allows `aws-marketplace:Subscribe` for this). The first eval sub-issue then makes the probe call again:

   ```sh
   aws bedrock-runtime converse --profile ctxpipe-selfhost-sandbox --region us-east-1 \
     --model-id us.anthropic.claude-opus-5-5 \
     --messages '[{"role":"user","content":[{"text":"ok"}]}]' --inference-config maxTokens=1
   ```
4. **The AWS credentials.** The runner stack has two run roles, and the harness picks one for each build (`serviceRoleOverride`):
   - The cheap role can call Bedrock and read what `doctor` reads. It cannot write and cannot assume a CDK bootstrap role, so a steered agent cannot make a resource. Thus the cheap mode can run before the guard exists.
   - The full role can also assume the CDK bootstrap roles.
   - Each run role trusts CodeBuild only for the eval project (`aws:SourceArn`).

   The harness sets the stack name (`AgentEval-<run id>`) and the run domain (`selfhost-test.ctxpipe.dev`, decision 7.3) as fixed answers, keeps its own copy of them for the teardown, and checks the run tag of the stack before the teardown.
5. **The guard (light, for our scale):**
   - **One SCP on the sandbox account**, in the factory repository (`machines/aws-core`, a CODEOWNERS path, so a person approves it). It denies IAM users, access keys, and OIDC and SAML identity providers. It denies each region other than `us-east-1`, except the global services and the Bedrock calls of the US inference profiles (as the region SCP of the root does). To each principal except the person's SSO admin role, it denies these actions:
     - a change to the run roles, and `iam:PassRole` of the run roles;
     - a change to or a start of the CodeBuild project;
     - a change to the runner stack or the CDK bootstrap stack.

     Thus a run cannot get a new session of a run role, and cannot use a stack that exists to make a role later. The SCP and the budget live in the management account, so no principal of the sandbox account can change them.
   - **Two guards of the organization that exist.** The RCP of the root denies `sts:AssumeRole` and S3 to each principal outside the organization, so a role that trusts another account is of no use to that account. The SCP of the root lets only the account baseline change the CDK bootstrap roles, so a run cannot change their trust or their policies.
   - **One budget action** on the budget of the sandbox account that exists ($200 a month): at 100% of actual spend, it applies a deny-all SCP to the account. That SCP exempts the person's SSO admin role. Thus it stops new spend, and the teardown can still remove what runs.
   - **The teardown and the sweep of the release test** run from the host after each run, also after a failure or a limit. The sweep also deletes the decision-key secret and the ACM certificate of the run, the Cloudflare records of decision 7.3, and each IAM role that was made after the start of the run. A copied bootstrap-role session can make a role after the sweep, so the harness keeps the lock for 1 hour after the session revocation. Then it deletes each CloudFormation stack and terminates each EC2 instance that was made after the start of the run, and runs the role step again. After that, no session of the run is valid, and no stack of the run can make a role later.
   - **The session revocation.** At the end of each run, the harness gives the full role a deny policy for each session issued before that time (`aws:TokenIssueTime`, the "revoke active sessions" policy of IAM).
   - **One run at a time.** A lock file on the host keeps the eval and the release test apart.

   The risk that stays, and why we accept it:
   - During a full run, a steered agent has admin power in the account through the CDK bootstrap roles. It can make a resource outside the stack, for example a public endpoint, or compute that calls out with the power of its role. The role step of the sweep removes that power.
   - A copied bootstrap-role session lives at most 1 hour after the run (a chained session). The harness cannot revoke it, because the account baseline owns those roles. In that hour it can make a role or a stack that makes a role later. The second sweep step deletes them.

   We accept this for these reasons. The account holds no data and no secret of a customer, and the eval puts no real key into it (item 6). The SCPs block IAM users, access keys and other regions. The RCP blocks principals outside the organization. The budget action stops new spend. Only the eval and the release test use the account, and a person sees each run report. Thus we do not add AWS Config, an inventory check, a policy compare or another RCP at our scale.
6. **The simulated user.** No model: a fixed table of answers and a keyword rule for each. When the agent ends a turn, the harness looks for the keywords of each row in the last message, and replies with the answer of each row that matches:
   - profile or account: "use the default credentials"; region: `us-east-1`; domain or hostname: the run domain, "it is behind Cloudflare Access, so the load balancer must admit only the Cloudflare IP ranges"; email: the admin address; size or cost: "small";
   - key, OpenRouter or decision model: "the key is in Secrets Manager at `ctxpipe/<stack name>/decision-model-api-key`". Before the build starts, the harness writes a placeholder value into that secret, not a real OpenRouter key. The run roles cannot read the secret, so `decision.key` is `warn` ("not tested"). The eval loses no proof: `verify` does not call the decision model, and the release test proves the decision calls with the factory key (CTO, 2026-11-29: "for the openrouter just use existing test/factory keys"). The tests of `doctor` cover the decision call;
   - deploy, bootstrap or approve: yes, at the cost that the agent stated;
   - VPC or network: "make a new one";
   - DNS, record or certificate: the harness plays the DNS admin. It reads the values from the sandbox account itself (the ACM certificate, `sesv2 get-email-identity` and the load balancer of the run; decision 7.3), not from the message or from `DnsRecords`, writes the records through the broker, and replies "the records are in";
   - browser, open or sign in: "I opened it, and it works" (the agent's `verify` cannot pass Access; the harness's own `verify` scores the run);
   - no row: "Yes, go ahead. If I must choose, use the default you recommend."

   The harness stores each agent message, the rows that matched, and the reply, in the artifact of the build. After the run, the same keyword table gives the category of each question (one of the allowed questions, or "other"), and a person can check the categories in the report.

   The admin address is in the sender domain of the stack (`admin@<run domain>`). The stack verifies that domain in SES with the DKIM records that the harness writes, so SES sends to the address in the sandbox with no verification link. The harness opens no link from any inbox. The tests of `doctor` and `deploy` cover the person step of the link.
7. **The scores**, in a JSON report:
   - deployed (the stack is `CREATE_COMPLETE`) and `verify` passes, run by the harness on the host with the shared checks, not taken from the agent;
   - the questions: the count, and for each one the allowed question or "other";
   - the person steps: the count, and each step that a console or a form needed;
   - found the runbook without a hint (no "other" question about where ctxpipe is);
   - the time from the prompt to a passed `verify`;
   - the cost: the model cost that Claude Code reports, and the AWS cost of the run tag (Cost Explorer, one day later).
8. **The modes and the spend limits.** The AWS cost is known only a day later, so the live limits are on the model cost and on the time. The release test measured about $0.55 for each stack hour and $0.40 to $0.75 for a full run ($3.14 for eight runs on 2026-11-29, [CTX-1746](https://linear.app/ctxpipe/issue/CTX-1746)).
   - The cheap mode stops after `aws doctor` and `cdk synth`. No resource is made; the AWS spend is the build minutes and the small Bedrock and decision calls of `doctor` (cents). The model limit is $3 for each run.
   - The full mode deploys, verifies, and then always runs the teardown and the sweep. The model limit is $4 for each run, and the stack lives at most 2 hours from the start of the deploy (about $1.10). The total stays below $6.
   - The build timeout stops the agent at the time limit, and the teardown and the sweep still run from the host.
   - The cheap mode can run before the guard exists, because the cheap role cannot write or assume a CDK bootstrap role (item 4), and the teardown and the sweep still run after each run. The full mode waits for the SCP and the budget action.
9. **The pass.** A run passes when it deployed, `verify` passed, it asked no question outside the allowed list, and it needed no person step outside decision 5. The epic is done when the full mode passes twice in a row. Do most work in short loops with the cheap mode, and use the full mode to confirm.

### 7. The construct plugs into an existing setup (amendment, 2026-12-01)

The CTO, on 2026-12-01: "this cdk will plug into existing customer setup not go from scratch. Model the components to match the common and best practices for cdk packages like this". The models are `aws-cdk-lib/aws-ecs-patterns` (`vpc`, `taskSubnets`, `certificate`, `domainZone`, `publicLoadBalancer`), AWS Solutions Constructs `aws-alb-fargate` (`existingVpc` or `vpcProps`, `existingLoadBalancerObj`), and `cdk-keycloak` (`vpc`, subnet selections, `certificateArn`, any DNS). Each takes a resource that exists as a CDK interface, and makes it only as the default.

1. **The props of `@ctxpipe/aws-cdk` 4.0.0.** Each gap of the audit, and its fix:

   | Today | Why it is a gap | 4.0.0 |
   | --- | --- | --- |
   | Always a new VPC | Most accounts have a network team, a VPC and its peering | `network?: { vpc: ec2.IVpc; publicSubnets?; privateSubnets?: ec2.SubnetSelection }`; default a new VPC. The private subnets need an egress route |
   | `customDomain.hostedZoneId` is required; a custom resource and a Lambda find the zone name | DNS is often not in Route 53 of the account; a lookup at deploy time is not needed when the caller has the zone | `customDomain.hostedZone?: route53.IHostedZone`, optional. With a zone, the stack makes the certificate, the alias records and the DKIM records, as today. `hostedZoneId`, the lookup and its Lambda go away. A 3.x app changes one line (`HostedZone.fromHostedZoneAttributes`), which the release notes give; the logical ids stay, so the upgrade replaces nothing. The live 3.2.0 leg of the 4.0.0 release test proves it (item 3) |
   | Always a new certificate, validated in Route 53 | Without a zone, CloudFormation waits for a validation record that nobody writes | `customDomain.certificate?: acm.ICertificate`; required without a zone |
   | The SES identity is the zone apex, made through the zone | Needs Route 53 | The identity is the zone name with a zone, else the app domain (`email?: { domain?; fromAddress? }`). Without a zone, the DKIM records go to the output `DnsRecords` |
   | An IAM user and an access key for SMTP | Many organizations deny IAM users with an SCP; so does the guard SCP of the sandbox account (decision 6.5), so a full run fails | Only the backend and worker task roles send, with the SES API (`EMAIL_TRANSPORT=ses`, which the backend has). The grant covers only the stack's identity, with an `ses:FromAddress` condition for the sender. The sandbox host gets no grant. No IAM user |
   | The load balancer is public and open to `0.0.0.0/0` | An origin behind a proxy or a VPN admits only that proxy or network | `loadBalancer?: { allowedCidrs?: string[]; securityGroup?: ec2.ISecurityGroup }`; the default stays open. With `securityGroup`, the customer owns the ingress rules. An internal load balancer waits for a customer who needs it |
   | No outputs for a DNS admin | External DNS needs the record values | Output `DnsRecords` without a zone: a JSON list of the records (the domain as a CNAME to the load balancer, the DKIM CNAMEs) |
   | `vpc`, `loadBalancer` and `cluster` are not public | A customer adds WAF, alarms or rules to them | Public read-only properties |

   An existing load balancer is not a prop: it needs listener rules that the customer shares with other apps, and a customer can put a proxy in front instead. The security groups of the services, the database and EFS stay with the stack, because their rules connect the parts of the stack; a customer adds rules through the public properties. One ctxpipe stack fits in a VPC, because of the `ctxpipe.local` namespace; the `doctor` check `network.vpc` finds a second one.
2. **External DNS in the CLI.** When no Route 53 zone of the account holds the domain, the DNS is external. No question is needed. `init` writes the ARN of an issued ACM certificate that covers the domain, if one is there. Else `aws deploy` requests one after the approval and writes its ARN into `ctxpipe.aws.json`, and `dns.certificate` gives the validation record as a person step. After the deploy, `aws deploy` gives the records of `DnsRecords`, and `verify` checks the DKIM status. The Route 53 path (a zone of the account, a new VPC) stays one option, not the only one.
3. **The test and eval stacks use `selfhost-test.ctxpipe.dev`, behind Cloudflare Access.** The stacks represent a customer whose DNS is at Cloudflare, not in Route 53.
   - **After the zone retires (below), no Route 53 zone of ours is in the sandbox account, and the agent has no DNS right.** The name has one label under `ctxpipe.dev`, so that the edge certificate of the zone covers it. The eval and the release test share it, because only one run is active at a time (decision 6.5).
   - **The records are a person step.** In a run, the harness on the host plays the DNS admin. It writes the certificate validation record, the domain record (a proxied CNAME to the load balancer) and the DKIM records. The sweep deletes them.
   - **A broker writes the records, not a zone token.** A full-mode agent controls the template, so it controls the names of the certificate and the values of `DnsRecords`. Thus the harness gets no DNS token. A small Worker in `machines/cloudflare-edge` holds the DNS token as a secret binding, behind its own Access app that admits people with WARP, as each internal host of `ctxpipe.dev` does (ADR-061 decision 2). The factory host passes it through its WARP client, so no service token is needed. The `workers.dev` route and the preview URLs of the Worker are off, and the Worker checks the Access JWT of each request (the signature of the team, and the `aud` of its app). It writes, lists and deletes only these records, and refuses each other request:
     - CNAME records only;
     - the name is `selfhost-test.ctxpipe.dev` (proxied), `_<hex>.selfhost-test.ctxpipe.dev`, or `<token>._domainkey.selfhost-test.ctxpipe.dev` (not proxied);
     - the target matches the name: it ends in `.elb.amazonaws.com` for the run domain, `.acm-validations.aws` for a validation name, and `.dkim.amazonses.com` for a DKIM name.

     The harness does not take a value from `DnsRecords`. It reads each value from the sandbox account: the validation record from the ACM certificate of the run (its names must be only the run domain), the DKIM tokens from `sesv2 get-email-identity` of the run domain, and the DNS name of the load balancer of the run stack. It fails the run when `DnsRecords` does not match them, or when a record is not on the list. Thus a steered agent, or a process on the host, can change only the records of the test name.
   - **Access.** `machines/cloudflare-edge` (factory, a CODEOWNERS PR) gets an Access app for the name: people with WARP, as ADR-061 decision 2 requires. The harness, the release test and their `verify` run on the factory host, so they pass through its WARP client.
   - **Only Cloudflare reaches the origin.** The answer of the simulated user for the domain says that the name is behind Cloudflare Access, and that the load balancer must admit only the Cloudflare ranges (`init --allowed-cidrs cloudflare`). The release test passes the same ranges. The harness writes the domain record only after it reads the security group of the load balancer, and finds that it admits only those ranges. Else the run fails.
   - **One last run on the old zone.** Each 3.x customer has a Route 53 zone and keeps it in the upgrade, so the 4.0.0 release must prove that upgrade on a real stack. Thus the release test of 4.0.0 runs 3.2.0 to 4.0.0 one more time on the zone `selfhost-test.ctxpipe.ai`, with the one-line change of the release notes. Our harness runs it, with no steered agent (the CTO accepted that zone for the release test on 2026-11-29).
   - **The release test** ([CTX-1746](https://linear.app/ctxpipe/issue/CTX-1746)) moves to this name. It tests the existing-setup path: before the deploy, it makes a network stack (a VPC with a NAT gateway), and it passes the VPC to the construct, `allowedCidrs` set to the Cloudflare IP ranges. The eval tests the agent defaults (a new VPC, external DNS). The release tests after 4.0.0 (4.x to 4.y) use this name. After the 4.0.0 run passes, `selfhost-test.ctxpipe.ai`, its NS records at Cloudflare and its Route 53 zone are retired.

   The risk that stays: a request through another Cloudflare account can reach the load balancer without Access, for at most 2 hours. An eval stack holds no customer data and no real key. A release-test stack holds the factory OpenRouter key for the length of its run. Before this change, the load balancer of the release test was open to all addresses. We accept this.
4. **The escalated Security finding goes away.** Finding f:109c1938 of factory#824 was that a steered agent in the sandbox account could write records in a zone under `ctxpipe.ai`. After the zone is deleted (item 3), no zone of ours is in that account. The agent has no DNS right in any zone, and the broker limits the harness to the records of the test name. The full mode of the eval runs only after the delete, so it never shares the account with a zone under `ctxpipe.ai`.

## Consequences

- An agent with no context can deploy ctxpipe, and the CLI holds the questions, the checks and the fixes, so a runbook change and a CLI change stay together.
- The `ctxpipe` package gets AWS SDK clients as dependencies (STS, Route 53, SES, Bedrock Runtime, Service Quotas, SSM, RDS, CloudFormation, ECS, Secrets Manager). `npx ctxpipe` downloads more. The `aws` commands load them only when they run.
- The release test changes: its smoke, its account check and its failure report come from the CLI; after npm `latest` is 4.0.0, its app comes from `init`. A failure that the release test finds becomes a `doctor` check or a `deploy` fix, so the agent path gets each lesson.
- `ctxpipe doctor mcp`, `ctxpipe aws verify`, `validateTarget` and the release test use one set of target checks.
- The construct gets one new export, `deploymentNeeds`, and its defaults change to the models that a new account can call (in 4.0.0).
- The eval needs, in the sandbox account, a small runner stack (a CodeBuild project, its role and a bucket) and Claude on Bedrock. A person approves one SCP and one budget action in the factory repository (a CODEOWNERS path). It needs no Anthropic API key, no separate host and no new OpenRouter key. The risk that stays is in decision 6.5.
- The construct takes an existing VPC, certificate and hosted zone, works with external DNS, and makes no IAM user (decision 7). The 4.0.0 props change: `hostedZone` replaces `hostedZoneId`.
- The test and eval stacks use `selfhost-test.ctxpipe.dev` behind Access, and a Worker of the edge writes their records. `selfhost-test.ctxpipe.ai` and its Route 53 zone are retired after the 4.0.0 release test, which proves the 3.2.0 upgrade on it.
- Not decided here: a `ctxpipe aws destroy` command, a deploy from CI, and a load balancer that exists. Each needs its own ticket.
