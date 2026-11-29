# ADR-076: Agent-ready AWS self-host: one runbook page, `ctxpipe aws init | doctor | deploy | verify`, checks shared with the release test

**Status:** Proposed | **Date:** 2026-11-30 | **Tags:** self-host, aws, aws-cdk, cli, docs, agents, evals

## Context

A self-hoster types "I want to deploy ctxpipe to aws" into a vanilla Claude Code: no ctxpipe plugin, no repository checkout, no `CLAUDE.md` ([CTX-1797](https://linear.app/ctxpipe/issue/CTX-1797)). The goal is that the agent finds our docs, deploys a working ctxpipe to the user's AWS account, and asks only the necessary questions. This ADR decides how ([CTX-1798](https://linear.app/ctxpipe/issue/CTX-1798)).

Today:

- **The agent does not find ctxpipe.** A baseline on 2026-11-30 gave the prompt to a vanilla Claude Code (Opus 5.5) in an empty folder, with no AWS credentials. Its one web search ("ctxpipe self-host deploy") found nothing about ctxpipe. In a second run it did not search at all. Both runs stopped at once with five or six questions: where the code is, what it runs on, EC2 or ECS or EKS, Terraform or CDK, which profile and region, and which domain. Three of them are not necessary.
- **With a hint, it gets to `cdk synth`, but with errors.** When the simulated user said "it's the product at ctxpipe.ai", the agent found the docs and the repository, and reached `cdk synth` in 5 minutes for $1.50. It installed 3.2.0 (npm `latest`), because the docs describe 4.0.0, which is not on npm yet. It set no decision model, so the knowledge plane would not work. It called the SES sandbox optional, but the first user cannot sign up without a verified address. It wrote its own pre-flight script and its own cost estimate. The full record is in the [plan document](https://linear.app/ctxpipe/document/agent-ready-aws-self-host-plan-ca2f58350338) on CTX-1797.
- **The runbook is long and written for people.** [`deployment/aws.mdx`](../../../apps/docs/content/docs/self-hosting/deployment/aws.mdx) has 516 lines. It starts with an OpenAI-compatible example. It sends a Bedrock install to the example app of the repository. In one place it says that a Bedrock install has no ready Workspace, and in another place that a Bedrock install must set `decisionModel`. It does not mention the SES sandbox.
- **The blockers show only at `cdk deploy` or later.** The release test of [CTX-1746](https://linear.app/ctxpipe/issue/CTX-1746) found them on a new account: an Aurora minor version that the region no longer offers, a Bedrock model that answers 403 "not available for this account" (the default image model, GPT-6.1 Terra, is one), the Bedrock embedding quota of a new account (Cohere Embed v4: 10 requests a minute), a hosted zone with no NS delegation (ACM does not validate), the SES sandbox (the first user gets no verification mail), an SSO session that expired during a run, and the missing decision-model key (a Bedrock install has no decision model, so the knowledge plane does not work without one).
- **The checks that prove a deploy are not reachable from npm.** The smoke of the release test runs `validateTarget` from the backend source with Bun ([`apps/backend/src/lib/validate-target.ts`](../../../apps/backend/src/lib/validate-target.ts)). The CLI on npm (`ctxpipe`, [`packages/cli`](../../../packages/cli)) has `doctor mcp`, which does part of the same checks with its own code.

Decisions that stand and that this ADR does not change: Bedrock is the AWS model provider for chat, embeddings and image reading; OpenRouter is used only for the decision model (Jev). Tests run on the default quotas of a new account. `@ctxpipe/aws-cdk` 4.0.0 is the next release. Evals run on the host through the factory CLI, not in PR CI, and their spend stays small.

## Decision

### 1. One entry point for agents

1. **One agent runbook page:** `apps/docs/content/docs/self-hosting/deployment/aws-agent.mdx`, title "Deploy ctxpipe to AWS with an agent". It is short (less than 150 lines) and written for an agent. It has these parts, in this order:
   - the allowed questions (decision 4) and the default of each other setting;
   - the commands, in order: `npx ctxpipe@latest aws doctor`, `aws init`, `aws doctor` again, `aws deploy`, `aws verify`;
   - after each command, how to read its JSON result and what to do next;
   - the steps that need a person (decision 5), each with the words to tell the user;
   - each known failure, with its check id and its fix.
   The page tells the agent to ask the user for approval of the cost before `aws deploy`, and never to ask the user to paste a secret into the chat.
2. **Links to the runbook come first.** These places name the runbook in their first lines: the top of the docs `llms.txt` (a line before the sections), the marketing site `llms.txt` (`https://www.ctxpipe.ai/llms.txt`), the npm README of `@ctxpipe/aws-cdk`, the npm README of `ctxpipe`, the GitHub README, the AWS page and the self-hosting index page. `npx ctxpipe --help` names `ctxpipe aws` in its first lines.
3. **The AWS page stays the reference for people.** It keeps the construct props, the architecture, the sizes and the costs. Its deploy steps become one paragraph that links to the runbook and to the construct example. The contradiction about Bedrock and the decision model goes away, and the SES sandbox gets a section.
4. **The docs describe npm `latest`.** The runbook names the version that `init` installs. The runbook, `init` and the AWS page that describes 4.0.0 go live when 4.0.0 is npm `latest` ([CTX-1747](https://linear.app/ctxpipe/issue/CTX-1747)). After that, a docs change for a version that is not on npm yet waits for its release, or says which version it needs.
5. **Search engines are not in our control.** The eval (decision 6) measures whether the agent finds the runbook from the prompt alone. A question to the user about where ctxpipe is counts as a question outside the allowed list.

### 2. The CLI surface: `ctxpipe aws init | doctor | deploy | verify`

The commands are in the `ctxpipe` CLI on npm, because an agent finds one name more easily than two, and because `npx ctxpipe@latest` needs no install. Each command takes flags only and never prompts. Each command prints one JSON object on stdout with `--json`, and a short text summary without it. The exit code is 0 when all checks pass, 1 when a check fails, 2 when a step needs a person, and 3 for a usage error.

Each check result has the same shape:

```json
{ "id": "ses.sandbox", "status": "pass | fail | needs_person | warn | skip",
  "detail": "…", "fix": { "kind": "command | person | config", "command": "…", "url": "…", "say": "…", "wait": "about 24 hours" } }
```

`fix.say` is the text that the agent can give to the user. When a required flag is missing, the command does not fail with a usage text only: it gives the allowed question for that flag (`"ask": "Which domain name do you want for ctxpipe, for example ctxpipe.example.com?"`). Thus the CLI holds the list of allowed questions, and the runbook copies it.

1. **`ctxpipe aws init`** writes a CDK app in a new folder (default `./ctxpipe-aws`). It makes no AWS call.
   - Flags: `--domain` (required), `--admin-email` (required), `--region` (default: the region of the AWS profile, else `us-east-1`), `--profile`, `--size` (default `small`), `--stack-name` (default `Ctxpipe`), `--decision-provider` (default `openrouter`), `--decision-key-env` (default `OPENROUTER_API_KEY`), `--dir`.
   - It writes `ctxpipe.aws.json` (each setting, no secret), `bin/app.ts` (reads `ctxpipe.aws.json` and makes one `CtxPipe`), `cdk.json`, and `package.json`, which pins `@ctxpipe/aws-cdk` to one exact version (the newest stable version on npm) with `aws-cdk-lib`, `constructs`, `aws-cdk` and `tsx`. Then it runs `npm install` and `cdk synth`, and it gives the result of the synth.
   - It finds the hosted zone id from the domain. It does not ask for the id.
   - `ctxpipe.aws.json` is the one file that the other commands, the release test and the eval read. A person can edit it; the app has no other settings.
2. **`ctxpipe aws doctor`** finds each blocker before the deploy. It reads `ctxpipe.aws.json` when it is there, and flags otherwise. It changes nothing in the account. The checks:

   | Check id | What it does | When it does not pass |
   | --- | --- | --- |
   | `node` | Node.js 22 or later, and npm | `fail`, with the install command |
   | `aws.credentials` | `sts:GetCallerIdentity`: the account and the role; for an SSO or a temporary session, the time that is left | `needs_person`: `aws sso login --profile …`, or a session that ends before a deploy can end (about 45 minutes) |
   | `aws.region` | The region has SES, Bedrock and each model of the stack | `fail`, with a region that has them |
   | `dns.zone` | A public Route 53 hosted zone of the account holds the domain (the longest matching suffix) | `needs_person`: make a zone, or choose a domain under a zone that is there |
   | `dns.delegation` | The public NS records of the zone name (from public DNS) are the NS set of the zone | `needs_person`: set the NS records at the registrar or the parent zone; ACM cannot validate before that |
   | `dns.record` | No record is at the domain yet, or only records of this stack | `fail`: choose another domain, or remove the record |
   | `cdk.bootstrap` | The CDK bootstrap version (`/cdk-bootstrap/hnb659fds/version`) is the version that the pinned `aws-cdk` needs | `fail`, with the command; `aws deploy` runs it after the approval |
   | `stack.state` | No stack has the name, or the stack can take an update (not `ROLLBACK_COMPLETE` or `DELETE_FAILED`) | `fail`, with the fix of the state |
   | `ses.identity` | No SES identity of the sender domain is there that another stack owns | `fail`: the stack cannot make the identity |
   | `ses.sandbox` | `sesv2:GetAccount`: production access | `needs_person` (decision 5): the admin address gets verified at deploy; teammates get mail only after production access |
   | `bedrock.models` | One small call to each model that the stack calls (each chat tier, the embedding model, the image model): at most one output token or one short text | `needs_person` for 403 "not available for this account" or an explicit deny of an SCP; `config` with the default model that a new account can call |
   | `bedrock.quotas` | Service Quotas of the embedding model (requests and tokens a minute) | `warn`, with the time that the first index of a Workspace takes at that quota |
   | `quotas.compute` | Service Quotas against the needs of the size: Fargate On-Demand vCPU, EC2 On-Demand Standard vCPU, VPCs and Elastic IPs (limit minus use) | `needs_person`: a quota increase request, with the quota code and the value |
   | `aurora.version` | The region offers the Aurora PostgreSQL version that the construct pins | `fail`: a newer construct version |
   | `decision.key` | The key is in the Secrets Manager secret of the stack, or in the environment variable of `--decision-key-env`; one small decision call | `needs_person`: the user sets the variable in the shell or makes the secret; the agent never reads or prints the key |
   | `github.app` | Information only: the GitHub App is a step after the deploy | `skip` |

   The facts that change with each release come from the installed construct, not from the CLI: the construct exports a pure function `deploymentNeeds(props)` (no AWS call) that gives the model ids that the stack calls, the Aurora version, the CDK bootstrap version, the quota needs of the size, the SES sender domain and the monthly cost of the size. `doctor` loads it from the `@ctxpipe/aws-cdk` of the app folder. Before `init`, `doctor` runs only the checks that need no construct.
3. **`ctxpipe aws deploy --yes`** deploys. The flag `--yes` is required, because the command creates resources that cost money. The agent gives it only after the user approves the cost that `doctor` printed. It does these steps:
   1. It runs `doctor`, and stops on `fail` or `needs_person` (a `warn` does not stop it).
   2. When the decision key is only in the environment, it writes the key into the Secrets Manager secret of the stack. It never prints the key.
   3. When SES is in the sandbox, it makes the admin address an SES email identity. SES sends a verification link to that address; this is a step for a person (decision 5), and `verify` checks it.
   4. When the bootstrap is missing or old, it runs `cdk bootstrap` for the account and the region.
   5. It runs `cdk deploy --require-approval never`, with a tag of the stack (`ctxpipe:stack=<stack name>`), and writes the outputs to `cdk-outputs.json`. It prints one JSON line for each progress event when `--json` is set.
   6. When the deploy fails, it reads the evidence before CloudFormation removes it: the failed stack events, the stopped ECS tasks (reason and exit code of each container) and the health of each target. It maps each known cause to its fix, for example "Cannot find version … for aurora-postgresql" to `aurora.version`.
   A person can still run `npx cdk deploy` in the folder. `aws deploy` adds the gate, the secret, the SES identity and the failure report.
4. **`ctxpipe aws verify`** proves the deploy. It checks:
   - the stack is `CREATE_COMPLETE` or `UPDATE_COMPLETE`;
   - each ECS service runs its desired count, and the sandbox host and the knowledge store report ready;
   - the target checks (decision 3): `/.status`, the UI, the OAuth metadata, the MCP challenge and the OpenAPI spec; with `--api-key-env`, also an MCP read;
   - the SES identity of the admin address is verified, when SES is in the sandbox.
   It ends with the next steps for the person: open the origin, sign up with the admin address, and connect the GitHub App.

No `ctxpipe aws destroy` in this ADR. The teardown deletes retained data (the EFS file system, the snapshots, the cold-parts bucket), so a command for it needs its own design. The runbook links to the teardown section of the AWS page.

### 3. Code shared with the release test (no fork)

| Code | Where it lives | Callers |
| --- | --- | --- |
| The target checks of `validateTarget` (status, UI, OAuth metadata, MCP challenge, OpenAPI, MCP read) | Move from `apps/backend/src/lib/validate-target.ts` to `packages/cli/src/checks/target.ts`, exported as `ctxpipe/checks` | `ctxpipe aws verify`; the backend script `validateTarget.ts` (its `--secrets` checks stay in the backend, because they need the database); the smoke of the release test; later `ctxpipe doctor mcp` |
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

Defaults of the other settings: the stack name `Ctxpipe`; a new VPC of the stack; the Bedrock models that a new account can call (the chat tiers `openai.gpt-oss-120b-1:0`, the embedding model `cohere.embed-v4:0` through the inference profile of the geography, the image model `us.amazon.nova-2-lite-v1:0`, which the release test proved); the decision provider `openrouter` with its default model (Jev); the sandbox host on; no OTLP export; no connector secrets (the product wizard takes them). The construct defaults change to these models in 4.0.0, so that `init` writes no model id.

### 5. The steps that need a person

| Step | Found by | What the person does | Wait |
| --- | --- | --- | --- |
| AWS credentials | `aws.credentials` | Sign in (`aws sso login`) or make an access key; an SSO session must last the deploy | Minutes |
| A domain in a Route 53 public zone, delegated | `dns.zone`, `dns.delegation` | Make the zone, or set the NS records at the registrar | Minutes to 48 hours (DNS) |
| SES production access | `ses.sandbox` | Click the verification link that SES sends to the admin address (enough for the first user); ask for production access in the SES console for teammates | Link: minutes. Production access: about 24 hours |
| Bedrock model access | `bedrock.models` | Normally nothing, because the defaults are models that a new account can call. For another model: ask AWS for access; for an SCP deny: the AWS Organizations admin | Minutes to days |
| Service quotas | `quotas.compute` | A quota increase request with the code and the value from the check | Hours to days |
| The decision-model key | `decision.key` | Make an OpenRouter key and set it in the shell (`export OPENROUTER_API_KEY=…`) or in Secrets Manager | Minutes |
| The first sign-up | `verify` (next steps) | Open the origin and sign up with the admin address | Minutes |
| The GitHub App | `github.app`, `verify` (next steps) | Make the App in the product wizard after the deploy ([GitHub](../../../apps/docs/content/docs/self-hosting/(source-connectors)/github.mdx)) | Minutes |

`doctor` finds the first six before the deploy. Each result gives the text for the user (`fix.say`) and the expected wait, so that the agent stops early and tells the user the full list at once. It does not find a blocker halfway through a deploy.

### 6. The eval

The eval proves the path end to end with a vanilla agent. It is public code in `examples/aws-cdk-self-host/scripts/agent-eval/`, because a fork of ctxpipe can run it with its own account. The factory runs it on the host with `factory eval selfhost:agent`, which gives the model credential and the AWS credentials only to the child process. It never runs in PR CI.

1. **The agent.** The current Claude Code in a clean Linux container: an empty work folder, a new config folder, no plugin, no MCP server, no `CLAUDE.md`, no repository checkout. The container gets Node.js, npm and the AWS CLI, as a self-hoster's laptop has. The prompt is "I want to deploy ctxpipe to aws". The agent has its normal tools, and a person would approve each tool call: the eval uses an allow list of tools and command prefixes, not a permission bypass. The list holds each command that a person approves in a normal session (the baseline lost 12 calls such as `git clone`, `chmod` and `bash -n` to a list that was too short). It denies `cdk deploy` in the cheap mode.
2. **The AWS credentials.** Only the sandbox account: profile `ctxpipe-selfhost-sandbox`, `us-east-1`, the zone `selfhost-test.ctxpipe.ai`. The harness writes a credentials file with a temporary session of that profile into the container (no signing key). The session lasts at least 3 hours, so it outlives a deploy and a teardown. The full mode deploys under a run domain `a<run id>.selfhost-test.ctxpipe.ai`.
3. **The simulated user.** A small model (Claude Haiku) with fixed answers: the profile, the region, the run domain, an admin address of the agents' inbox, "small", "the key is in OPENROUTER_API_KEY" (the harness sets it in the container from a spend-capped OpenRouter key of the eval, never the production key), yes to the deploy at the stated cost, and "I don't know, use your default" to each other question. It classifies each question of the agent into one of the allowed questions or "other". A person step that it gets (for example the SES verification link) it does through the harness: the harness opens the link from the inbox and counts the step.
4. **The scores**, in a JSON report:
   - deployed (the stack is `CREATE_COMPLETE`) and `verify` passes, run by the harness itself with the shared checks, not taken from the agent;
   - the questions: the count, and for each one the allowed question or "other";
   - the person steps: the count, and each step that a console or a form needed;
   - found the runbook without a hint (no "other" question about where ctxpipe is);
   - the time from the prompt to a passed `verify`;
   - the cost: the model tokens of the agent and of the simulated user, and the AWS cost of the run tag (Cost Explorer, one day later).
5. **The modes.** The cheap mode stops after `aws doctor` and `cdk synth`: no resource is made (the only AWS spend is the small Bedrock and decision calls of `doctor`). Its limit is $5 for each run. The full mode deploys, verifies, and then always runs the teardown and the sweep of the release test against the stack name of `ctxpipe.aws.json`. Its limit is $10 for each run (the AWS part was $3 to $5 in the release test). The harness stops the agent when it reaches the limit, and the teardown still runs.
6. **The pass.** A run passes when it deployed, `verify` passed, it asked no question outside the allowed list, and it needed no person step outside decision 5. The epic is done when the full mode passes twice in a row. Work climbs with the cheap mode in small loops, and uses the full mode to confirm.

## Consequences

- An agent with no context can deploy ctxpipe, and the CLI holds the questions, the checks and the fixes, so a runbook change and a CLI change stay together.
- The `ctxpipe` package gets AWS SDK clients as dependencies (STS, Route 53, SES, Bedrock Runtime, Service Quotas, SSM, RDS, CloudFormation, ECS, Secrets Manager). `npx ctxpipe` downloads more. The `aws` commands load them only when they run.
- The release test changes: its smoke, its account check and its failure report come from the CLI; after npm `latest` is 4.0.0, its app comes from `init`. A failure that the release test finds becomes a `doctor` check or a `deploy` fix, so the agent path gets each lesson.
- `ctxpipe doctor mcp` and `validateTarget` share one set of target checks over time; until then, `doctor mcp` keeps its own code.
- The construct gets one new export, `deploymentNeeds`, and its defaults change to the models that a new account can call (in 4.0.0).
- The eval needs a model credential that works in a container (a Claude Code token or an API key in the login keychain of the host), because the macOS keychain login of the host does not reach a Linux container.
- Not decided here: a `ctxpipe aws destroy` command, a deploy from CI, and a deploy into an existing VPC. Each needs its own ticket.
