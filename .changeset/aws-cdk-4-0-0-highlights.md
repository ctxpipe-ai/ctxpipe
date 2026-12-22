---
"@ctxpipe/aws-cdk": major
---

release: **ctxpipe 4.0.0.** With 4.0, the knowledge of a team is a set of git repositories that people and agents share. Each change that ctxpipe makes is a commit or a pull request, so a person can see what ctxpipe knows and correct it. Agents get a small set of MCP tools that give a few relevant results and the links to follow. For the operator, ctxpipe runs its chat and ingestion agents and each code indexer in sandboxes that hold no GitHub token and no model key. It also fits into the AWS setup that you have, and it runs on Amazon Bedrock.

**Why 4.0 matters**

- **Knowledge that people can review.** Workspaces replace the graph database of 3.2.0. Each piece of knowledge is a file in git, with its history.
- **Better answers for agents.** A knowledge store on ClickHouse, a decision model and the "ask, open, follow" MCP tools replace the one advisor tool of 3.2.0.
- **A security overhaul.** The agents and the code indexers run in sandboxes with no GitHub token and no model key. Agent Vault adds the credentials to the requests of the agents.
- **An easier install.** The stack can use your VPC, DNS zone, certificate and email domain. It runs on Bedrock with models that a new AWS account can call.

This is the first release on npm after 3.2.0. Version 3.3.0 was not published, so its changes are in this release too, with one exception: the Docker sandbox host on EC2 (`sandboxHost`, `sandboxHostAlarms`) is in no release. On AWS CDK, the Nitro agent sandboxes replace it.

Before you upgrade, read [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).

**Highlights**

- **Workspaces.** A Workspace is a git repository that holds the knowledge of a team. It holds the files that ingestion writes from the code repositories that it links, and the files that people write. It also holds the mirrors of the connectors: GitHub issues and pull requests, Linear, Notion, Slack, Confluence, PagerDuty, Plain and Buildkite. Each change is a commit or a pull request. Thus a person can see what ctxpipe knows, review each change, and correct it.
- **The knowledge store on ClickHouse.** The worker indexes each Workspace into ClickHouse. Search mixes full-text and semantic results, and a decision model judges which results answer the question. PDF, Office and HTML files and images become searchable text. Thus an agent gets a few relevant results, not a long list. AWS CDK adds one ClickHouse host, and Docker Compose adds the `clickhouse` service.
- **MCP tools: ask, open, follow.** The MCP server at `/mcp` replaces `ctx_advisor` with read tools: `search_knowledge` (ask), `read_file` (open), `follow_links` (follow), and `list_workspaces`, `list_files`, `search_code` and `find_symbol`. Each result lists its linked items, for example the pull request that closed an issue. Thus an agent follows the links that matter, and does not read everything. The Claude plugin teaches this loop.
- **Workspace chat.** Each conversation starts from a branch that you pick, and its changes go to a pull request. A turn continues on the server when the user leaves the page. On AWS CDK, chat needs a Workspace repository on GitHub with a GitHub connection, and a plain git source must have a public `https://` URL. Docker Compose has neither limit.
- **A security overhaul: sandboxes with no GitHub tokens or keys, behind Agent Vault.** This release hardens how ctxpipe runs agents and code:
  - The agents of Workspace chat and of ingestion run in sandboxes that hold no GitHub token, no model key and no backend secret. Agent Vault keeps the short-lived credentials of each run and adds them to the outbound requests of the sandbox. Model calls go through the model proxy of the backend, which adds the provider key. Thus a prompt-injected agent cannot read a GitHub token or a model key. On AWS CDK, each agent runs in a Nitro isolated sandbox with its own kernel, and on Docker Compose in a container (new services `dind`, `chat-sandbox-image` and `agent-vault`). On AWS CDK, an agent reaches only its git repositories, the model proxy and its tools, so it cannot install packages or call other sites. On Docker Compose, a chat sandbox can still send HTTP and HTTPS requests to other hosts, with no credential. The GitHub token of a run is revoked when the run ends.
  - An ingestion sandbox can reach only the hosts of its run: it can fetch only its own repositories, and it cannot push.
  - Each SCIP indexer, each Zoekt index run and each structural search of codesearch runs in the checkout sandbox, under its own user ID. It can read only its own repository (Landlock), cannot open a network socket (seccomp), and gets no credentials. Thus code in a hostile repository cannot read other repositories or send data out during the index.
  - The backend signs its codesearch tokens with an Ed25519 key. This is the first step to a codesearch that holds no key that can sign a token. On Docker Compose, set the key pair in `.env` now (`CODESEARCH_TOKEN_PRIVATE_KEY` and `CODESEARCH_TOKEN_PUBLIC_KEYS`), because a later release requires it.
  - Before each model call, the backend removes from the text each secret that its scrubber finds.
- **Amazon Bedrock.** Chat, ingestion and the knowledge store work on Bedrock. Each model is optional, and the defaults are models that a new AWS account can call. The new function `deploymentNeeds()` lists the models, the Service Quotas and the monthly cost of a set of props before you deploy.
- **Your own AWS setup.** `CtxPipe` can use the VPC and subnets, the Route 53 zone, the ACM certificate, the SES domain and the load balancer security group that you have. Without a zone, the stack output `DnsRecords` gives the records for your DNS admin.
- **A new install must use 4.0.0.** Version 3.2.0 pins Aurora PostgreSQL 16.4, and AWS no longer offers 16.4. The first deploy of 3.2.0 fails with `Cannot find version 16.4 for aurora-postgresql`.

**Breaking changes**

- AWS CDK: the package needs `aws-cdk-lib` 2.278.0 or later.
- AWS CDK props: `customDomain.hostedZone` replaces `customDomain.hostedZoneId`. The `smtpSecret` property and the `SmtpSecretArn` output are removed, because the backend sends mail through the SES API. The `orgSlug` prop has no effect.
- Model settings: no model setting points at OpenRouter by default. On Docker Compose, set `MODEL_PROVIDER`: it has no default. With `openai-like` or `azure`, also set `MODEL_PROVIDER_URL` and `MODEL_FAST_NAME`, because these providers have no default URL and no default model names. `bedrock` and `openrouter` keep their default tier models.
- Model settings: set the decision model (`decisionModel` on AWS CDK, `DECISION_MODEL_PROVIDER` and `DECISION_MODEL_API_KEY` on Docker Compose) when the model settings do not choose OpenRouter. On AWS CDK, that is each `bedrock` install, and each `openai-like` install whose `baseUrl` is not on `openrouter.ai`. On Docker Compose, it is each install except `MODEL_PROVIDER=openrouter` and `openai-like` with a URL on `openrouter.ai`. When such an OpenRouter install sets no decision model, the decision model is Jev through the same key. A `DECISION_MODEL_API_KEY` with no `DECISION_MODEL_PROVIDER` does not select a decision model. The decision provider is `openai`, `gemini` or `openrouter`, and an OpenAI-compatible decision server needs its base URL. On AWS CDK, `cdk synth` fails when the decision model is missing. The decision model gets the search text and the section text, so on Bedrock this text goes to the provider of `decisionModel`, outside Bedrock.
- Bedrock: each chat tier must be an OpenAI model that the Bedrock Chat Completions API serves. In a US or EU Region, the default embedding model and image model change when the stack does not set them. Enable the default models in the Amazon Bedrock console before the deploy.
- The old knowledge stack is removed: Neptune on AWS CDK, FalkorDB on Docker Compose, and the `GRAPH_DB_*` settings. AWS keeps a final snapshot of the Neptune cluster.
- Aurora PostgreSQL moves to 16.13 in place, with a short database restart.
- Codesearch: the data moves to a new, empty location (the EFS root directory `/codesearch-v3`, or the Compose volume `codesearch_data_v3`), and codesearch indexes each repository again. codesearch is down for a short time at each deploy.
- Docker Compose: Postgres keeps its data on the named volume `postgres_data`, and it has no host port. Copy the data of 3.2.0 to the volume one time, before the first start.
- Docker Compose: the Docker host needs Linux 5.19 or later, with Landlock in the active LSM list (Landlock ABI 2). Else codesearch does not start.
- Docker Compose: codesearch needs `CODESEARCH_DATA_TOKEN`. `pnpm start` writes one into `.env`. If you start Compose another way, run `node scripts/ensure-codesearch-data-token.mjs` first.
- Sign-in: when the deployment sends mail, each user who signs in with an email and a password must verify the address one time. On AWS CDK, the deployment always sends mail.
- Sign-in: a social sign-in links to an existing user only when the provider says that the email is verified. For Microsoft sign-in, add the optional claims `verified_primary_email` and `verified_secondary_email` to the ID token.
- GitHub: the GitHub App needs **Contents** and **Pull requests** set to read and write, and **Issues** read-only. `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` must be the client of the GitHub App in `GITHUB_APP_ID`.
- API: the API and MCP refuse a key-bound (DPoP) access token.
- MCP: the tool `ctx_advisor` is removed. The server ignores the `?orgSlug=` URL parameter. A tool call names its organization with the argument `org`. It can omit `org` when the connection reads only one organization, and `list_workspaces` with no `org` lists the Workspaces of each allowed organization.
- MCP, for clients of the canary builds: `get_related` is now `follow_links`, with no alias. `search_knowledge` takes one `workspace`, not a `workspaces` list. In an organization with more than one Workspace, each data tool needs `workspace`. The code tools read only the repositories that the Workspace links. The knowledge tools have no `validAt` and no `validBetween`: use `updatedAfter`. `read_file` gives its result in `files`.
- The `ctxpipe` CLI needs Node.js 22.12 or newer.

**Upgrading from 3.2.0**

Follow each step of [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2). The page also gives the added monthly cost. In short:

1. Take a database snapshot.
2. Change the permissions of the GitHub App. The owner of each installation must then accept them. Make sure that the GitHub sign-in client is the client of the App. For Microsoft sign-in, add the verified email claims.
3. Pick the provider and the model of the decision model, and put its key in Secrets Manager or in `.env`. On Bedrock, enable the default models in the Bedrock console.
4. AWS CDK: ask for SES production access, so that each user gets the verification mail.
5. AWS CDK: read the `EngineVersion` of the Aurora cluster. If it is higher than 16.13, set that version in your CDK app.
6. AWS CDK: run `pnpm add @ctxpipe/aws-cdk@^4.0.0 aws-cdk-lib@^2.278.0`. Change the props above, and add `decisionModel` if your install needs it. Run `cdk deploy`. If CloudFormation rolls the deploy back, a snapshot of the new ClickHouse data volume stays. Delete it, or keep it for the next try.
7. Docker Compose: check the kernel of the Docker host. Check out the tag `@ctxpipe/aws-cdk@4.0.0`. Set `MODEL_PROVIDER` and the Ed25519 key pair in `.env`. Copy the Postgres data to `postgres_data`. Run `node scripts/ensure-codesearch-data-token.mjs`, then build and start the `deploy` profile.
8. After the upgrade, create the Workspaces, because the upgrade makes none. Link the repositories to them. Wait for the first projection of each Workspace. Update your MCP clients. On AWS CDK, delete the final Neptune snapshot when you do not need it.
