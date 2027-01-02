# @ctxpipe/aws-cdk

## 4.0.2

### Improvements

- 2b872ad: **API:** An unexpected error gives a general message in the API and in the chat, and the backend log has the error. For a chat turn, look for the step `workspace-chat-run-error`: an error that the chat engine reports has its message and, when the engine gives them, the code, the error type and the request id of the model provider.
- 83b7bd0: **MCP:** When you revoke an app in Connected apps, its next call is refused, and the app must ask you to authorize it again.
- e1e7101: **Security:** Postgres now applies row-level security for each organization to the job history too. The first migrate takes a short exclusive lock on the two job tables; when it cannot get the lock in 30 seconds, or when an open job names no organization, it stops with a message, and you can run it again.
- 52d9b3d: **Workspaces:** A failed index run or upgrade and the file explorer show a text that ctxpipe wrote, with the kind of the failure. The backend and worker logs have the error.

### Bug fixes

- d3addc6: **Ingestion:** the step that finds data stores and infrastructure now works in small pages and keeps each decision, so a large repository no longer uses up its time limit and ends as partial.
- 5c81864: **Organizations:** the delete of an organization also deletes its remaining data, for example its sandboxes and workflow runs, and the next deploy starts an unfinished delete again. The delete of a Workspace also deletes the change records of its chats, its merge lease and its waiting merges.
- 3eac1d9: **Workspaces:** the delete of a Workspace or a repository also deletes the history of its background jobs, in the hours after the delete. The history that another Workspace still uses stays with that Workspace.

## 4.0.1

### Features

- 82ed224: **Auth:** ctxpipe keeps an audit log of sign-ins and of changes to memberships, roles and API keys for 400 days, in the table `audit_events` of its database. An event holds ids, the time and the result, and no name, email or key.
- 78c025f: **UI:** The side navigation has a "Join Discord" link above "Star on GitHub".

### Improvements

- 037adab: **Auth:** ctxpipe encrypts the access and refresh tokens of GitHub, Google, Microsoft and Atlassian sign-in with `AUTH_SECRET` in the database. The backend encrypts the tokens that are already stored 15 minutes after it starts.
- 74d77b7: **Connectors:** A GitHub, Notion or Linear webhook event with no signing secret to check it now gets `401`, the same answer as a wrong signature, not `503`. The backend logs `github_webhook_secret_missing`, `notion_webhook_secret_missing` or `linear_webhook_secret_missing`.
- 687f2f1: **Images:** The backend, worker and docs images carry the license texts of third-party packages in `/licenses`.
- cdf562a: **Workspaces:** When ctxpipe loses its write access to a Workspace repository, the Workspace names the cause, shows the button that fixes it, and updates by itself after the fix. A temporary GitHub error no longer hides the last known state.
- f6e5bc5: **Workspaces:** Workspace settings starts with one list of what needs you, and each item gives its cause and one button. Each part of the Workspace is a closed row with its state, and you open a row for its details.
- 79f7bc1: **Workspaces:** a chat shows Sync, Create PR and Show PR above the message box, with a line that says where your changes are and what to do next. When a sync fails, the cause stays there until you try again or send a message.

### Bug fixes

- 347f6cf: **Confluence:** ctxpipe encrypts the Forge API token, the Forge app-system token and the Atlassian OAuth client secret of a Confluence connection in the database, as for the other connectors. The backend encrypts the values that are already stored 15 minutes after it starts, and deletes their copies in old workflow results.
- 33509ac: **Connectors:** when two syncs of an item from Linear, Notion, Slack or another connector overlap, ctxpipe keeps the newer copy whole and adds no merge markers. It also repairs a GitHub pull request or issue file that has old merge markers.
- 136fc4b: **Security:** The backend no longer sends a request to another host when the request path starts with `//`. Each path that the backend forwards to the UI goes only to the configured UI service.
- 08ce5fc: **Workspaces:** you can publish a chat that removes merge markers from the front matter of a file. Before, Sync and Create PR refused the fix, because ctxpipe could not read the fields of the damaged file and took them for new ones.

## 4.0.0

**ctxpipe 4.0.0.** With 4.0, the knowledge of a team is a set of git repositories that people and agents share. Each change that ctxpipe makes is a commit or a pull request, so a person can see what ctxpipe knows and correct it. Agents get a small set of MCP tools that give a few relevant results and the links to follow. For the operator, ctxpipe runs its chat and ingestion agents and each code indexer in sandboxes that hold no GitHub token and no model key. It also fits into the AWS setup that you have, and it runs on Amazon Bedrock.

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

### Features

- **Breaking:** 5aebf75: **AWS CDK:** `CtxPipe` can use AWS resources that you have. The stack makes each resource only when you omit its prop:
  - `network`: a VPC and its private subnets, and `agentSubnetCidr`, a free IPv4 range (/16 to /26) in which the stack makes the subnets of the agent sandboxes and of Agent Vault. Give private subnets that only ctxpipe uses: Agent Vault may connect to the addresses in them.
  - `customDomain.hostedZone`: a Route 53 hosted zone, now optional.
  - `customDomain.certificate`: an issued ACM certificate.
  - `email`: the SES domain and sender.
  - `loadBalancer`: the allowed CIDRs, or your own security group. Use a group that only this load balancer uses: a workload in the same group can reach the backend directly.
  
  Without a zone, the stack output `DnsRecords` gives the records for your DNS admin. The backend sends mail through the SES API with its task role, so the stack makes no IAM user and no access key. `customDomain.hostedZone` replaces `customDomain.hostedZoneId`, and the `smtpSecret` property and the `SmtpSecretArn` output are removed (see [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2)).

- **Breaking:** 680f9d0: **Bedrock:** Workspace chat, ingestion and the knowledge plane work with `modelProvider` kind `bedrock`. The backend signs each model call with the task role, so a sandbox holds no AWS credential. Each model is now optional, and the defaults are models that a new AWS account can call. The chat tiers use `openai.gpt-oss-120b-1:0`. In a US or EU Region, the embedding model is Cohere Embed v4, and the image model is Amazon Nova 2 Lite. Both go through the inference profile of the geography. Through such a profile, Bedrock can process the text in another Region of the same geography. In another Region, the knowledge plane embeds with Titan Text Embeddings V2 in the Region. The embedding calls keep to the quota of the account. Each chat tier must be an OpenAI model that the Bedrock Chat Completions API serves. Enable the default models in the Amazon Bedrock console before the deploy.
- **Breaking:** 90e750e: **Codesearch:** Each SCIP indexer, each `zoekt-index` run and each structural search runs in the checkout sandbox. Each job runs under its own user ID, can read only its own repository, cannot open a network socket, and gets no service settings or credentials. A job past its wall-clock limit ends as a skip with the reason `timeout`. The codesearch container runs as root with only the capabilities that the sandbox needs. A deploy stops the old codesearch task before it starts the new one, so codesearch is down for a short time at each deploy. C# repositories get no code graph for now, because the build host of scip-dotnet needs a socket. On Docker Compose, the Docker host needs Linux 5.19 or later, with Landlock in the active LSM list (Landlock ABI 2). Else codesearch does not start. The AWS CDK self-host needs no action.
- **Breaking:** 680f9d0: **MCP:** The MCP server at `/mcp` has read tools in place of `ctx_advisor`: `search_knowledge`, `read_file`, `follow_links`, `list_workspaces`, `list_files`, `search_code` and `find_symbol`. The server instructions teach one loop, "ask, open, follow": search with a short question, open the hits with `read_file`, and follow their linked items. An OAuth grant holds a set of organizations, which the user changes on the Connected apps page. The scopes are `ctxpipe:read` and `ctxpipe:write`. `ctx_advisor` is removed, and the server ignores the `?orgSlug=` URL parameter. A call names its organization with the `org` argument, and can omit it when the connection reads only one organization. In the canary builds, `follow_links` was `get_related`. There is no alias.
- **Breaking:** 1fec233: **Models:** The knowledge plane has a decision model setting: `decisionModel` on AWS CDK, and the `DECISION_MODEL_*` settings on Docker Compose. Set it for each `bedrock` install, and for each `openai-like` install whose `baseUrl` is not on OpenRouter. If the `baseUrl` is on OpenRouter, no decision model is set, and you set `MODEL_PROVIDER_ALLOWLIST`, the list must hold `typesafe`. `cdk synth` fails when the model settings cannot serve the knowledge plane, and the message names the props to change (see [Decision model](https://docs.ctxpipe.ai/docs/self-hosting/models#decision-model)).
- 5862878: **AWS CDK:** The new `connectorSecrets.githubAppSlug` sets `GITHUB_APP_SLUG` on the backend. Set it to the slug of your own GitHub App. Without it, the install links open the app of hosted ctxpipe.
- 5175f6f: **AWS CDK:** The new function `deploymentNeeds(props, { region })` gives the facts of this release for a set of props, with no AWS call. It gives the models that the stack calls, the Aurora PostgreSQL version and the CDK bootstrap version. It also gives the Service Quotas of the size, the SES sender, and the monthly cost of the size.
- 9a7f2d7: **AWS CDK:** `CtxPipe` deploys ClickHouse 26.10 on one Graviton EC2 host in a private subnet. The data is on an encrypted EBS volume, old parts go to a private S3 bucket, and a stack delete keeps a snapshot of the volume. Only the backend, the worker and the migrate task reach it, and the stack generates the passwords of its admin, reader and writer users. The `size` sets the instance and the volume: `small` t4g.large and 50 GiB, `medium` r7g.large and 100 GiB, `large` r7g.xlarge and 200 GiB. ClickHouse uses at most 70% of the host memory. `knowledgeStoreAlarms` holds a status check alarm and an alarm for a ClickHouse mutation that is pending for an hour or more. The VPC gets an S3 gateway endpoint.
- 0a5dff4: **AWS CDK:** `CtxPipe` runs each chat conversation and each ingestion shard in a Nitro isolated ECS task of its own, which reaches only its git repositories, the model proxy and its tools. At rest, this costs about $94 a month in us-east-1; `agentPoolSize: 0` lowers it to about $14, but each session then waits longer for its start.
- 3c09392: **Chat:** A new conversation starts from a base branch that you pick in the composer. Its session branch starts from that branch, each turn rebases on it, and its pull request targets it. The API adds `GET /workspaces/{slug}/branches` and an optional `baseBranch` on a conversation.
- 680f9d0: **Chat:** Each Workspace has a chat with Files, Diff and Graph panes. A turn continues on the server when the user leaves the page, and the answer is saved. The chat list can rename and delete a chat, and a dot shows the state of each chat. The Files pane shows a preview of images and downloads other binary files. The chat agent reads no config or prompt file from the Workspace (`opencode.json`, `.opencode/`, `AGENTS.md`, `CLAUDE.md`).
- 7fd42d8: **Connectors:** Add connection is a catalog with groups, a search, and one state for each provider. The Connectors page shows each connection as a tile. A connection that needs a reconnect, or that has an unfinished setup, offers Fix.
- b1c8f4d: **Connectors:** The new Buildkite connector mirrors pipelines into a Workspace: one `pipeline.md` file for each pipeline, and one file for each of its latest 25 finished builds. An organization owner or admin connects it with an API access token that has only `read_pipelines` and `read_builds`.
- bd33432: **Connectors:** The new Plain connector mirrors Help Centers, thread labels, or both into a Workspace. An organization admin connects it with a machine-user API key. The connector removes email addresses, phone numbers and links that carry a credential from the thread text.
- efa8dfd: **GitHub:** The optional settings `GITHUB_WEB_URL` and `GITHUB_REDIRECT_URI` let a forwarder serve the GitHub pages of the App of the deployment and its OAuth callback. Set both or neither. Without them, ctxpipe uses `https://github.com` and `{AUTH_BASE_URL}/.auth/api/v1/auth/callback/github`.
- 472dda4: **GitHub:** ctxpipe mirrors the issues of each linked repository into the Workspace, one file for each issue at `github/issues/<owner>/<repo>/<number>.md`, as it mirrors closed pull requests. When you link a repository, ctxpipe copies its 200 most recently updated issues. A renamed or moved repository keeps its mirrors under the new name. The pull request mirror shortens the comments of bots to their signal, with a link to the original. Action: give the GitHub App the repository permission **Issues: Read-only** and subscribe it to the **Issues** event. Then the owner of each installation must accept the change. Until then, ctxpipe mirrors no issues, and the rest works.
- e9c065f: **Images:** The service images (backend, worker, UI, codesearch and chat sandbox) publish for `linux/amd64` and `linux/arm64` under one tag. The codesearch image has scip-clang and scip-ruby for both architectures.
- fdbbdb3: **Ingestion:** Ingestion runs its steps in sandboxes, and writes the knowledge of each code repository into the Workspaces that link it. It writes decision files for ADRs and other design records: KEP, RFC, PEP, and design folders. It also writes Team files from `OWNERS` files, FeatureGate files, and files for more code roots (Cargo path dependencies and nested workspaces, Go `main` packages). It has no count limits: a run of a large monorepo publishes all of its files, and only byte and time limits split the work. More than one re-ingestion can run at the same time, and ingestion uses at most half of the worker slots. A push ingestion skips the steps of a root whose files did not change, so a push costs less.
- ba9f2cc: **Knowledge plane:** The knowledge plane reads PDF, DOCX, PPTX, XLSX, HTML and SVG files as text, and an image model reads images. The worker image holds the file converter. Each model provider has a default image model. `MODEL_VISION_NAME` (AWS CDK: `models.vision`) sets another (see [Model configuration](https://docs.ctxpipe.ai/docs/self-hosting/models)).
- fd88f5c: **Knowledge plane:** The worker indexes each Workspace into ClickHouse, the new knowledge store, and chat and MCP read the knowledge from it. Search mixes full-text and semantic results, and a decision model judges which results answer the question. The index and the search send Workspace text, images and questions to three models: an embedding model, an image model and a decision model (see [Knowledge plane](https://docs.ctxpipe.ai/docs/self-hosting/knowledge-plane)). Until the first index of a Workspace is complete, its knowledge tools give `workspace_not_ready`. On hosted ctxpipe, the first index took about 3 minutes at the median, and up to about 30 minutes for a large Workspace. When you delete an organization or a Workspace, ctxpipe also deletes its rows and their bytes in ClickHouse. Docker Compose adds the `clickhouse` service with the `clickhouse_data` volume, a read-only user for the backend and a writer user for the worker. The one-shot service `clickhouse-secrets` generates their passwords at the first start.
- cff22cc: **MCP:** Each `search_knowledge` hit lists up to 3 linked items, and each unit that `read_file` opens lists up to 8. A linked item is a ref with a title and a relation, for example the pull request that closed an issue. `search_knowledge` gives 6 hits by default and says plainly when nothing relevant matched. `read_file` takes up to 8 refs and gives one entry for each in `files`.
- 0662b44: **MCP:** Each result of `search_knowledge` and `follow_links` gives the times of the item in its source, and so does the front matter of `read_file`. The times are `createdAt`, `updatedAt` (the last change of its content), and `expiresAt` (when the author sets one). The `updatedAfter` filter uses `updatedAt`, so a format change of a mirror does not make each file look new. Each relation shows its own `validFrom` and `validTo`.
- c69f02d: **MCP:** Each tool call reads one Workspace. With no `workspace` argument, a tool uses the only Workspace of the organization. In an organization with more than one Workspace, the call fails and names the valid slugs. The code tools read only the repositories that the Workspace links: `search_code`, `find_symbol`, and `read_file` with a repository ref. A repository argument accepts the repository name alone. `search_code` reads a literal query as exact text and a regex query as one RE2 expression.
- 75fa0bc: **MCP:** The new read tool `file_history` gives the pull requests that changed a file or a folder, merged or closed without a merge, each with its reason and its linked issues, chat threads and docs. After the upgrade, it returns `workspace_not_ready` until ctxpipe has built the knowledge index of the Workspace again, which starts on its own.
- 7954ac7: **Models:** Before each model call, the backend removes from the text each secret that Kingfisher finds. Each found secret becomes `[REDACTED:<rule id>]`, and the user and password of a URL become `[REDACTED:url-credentials]`. This applies to the chat tiers, the embeddings, the image and decision models, and the OpenAI-compatible routes. Images are not scrubbed, and a secret that Kingfisher does not find goes to the model provider. The two model proxies of the backend convert a PDF file part to text before the call, so no file part goes to the model provider.
- 39ac3a3: **Operator jobs:** Migrate makes the Postgres role `ctxpipe_console`, which can only queue the `admin.*` jobs and read views with no secret column. The jobs can ban a user, which stops each sign-in and each credential of the user. They can also delete a user, revoke an early-access invite, set an organization feature, and classify users and organizations as customer, internal or test. They can link the separate verified accounts of one person, with no change to sign-in or access. The console views show the model cost of each organization for each hour. They also show the last place of each user, when a request has the Cloudflare location headers.
- 86f0d49: **UI:** The side navigation has a "Star on GitHub" link above Docs.
- 01a5c00: **UI:** The side navigation has a **Docs** link, and a "What's new" link to the weekly changelog of the docs site. A dot marks an entry that this browser has not opened. The app reads the date of the newest entry at build time, so it sends no request to another host. Workspace chat and the MCP server instructions point to the docs for questions about ctxpipe itself.
- 87f1c21: **Workspaces:** A Workspace can link a git repository that needs no credential by its `https` URL (Workspace settings > Sources > Add repositories > Paste URL). To read a fixed commit, set the key `commit` in the source file to a full commit SHA.
- 680f9d0: **Workspaces:** Each Workspace keeps the knowledge of a team in a git repository. It links code repositories for search, and the connectors write their mirrors into it. Each change is a commit or a pull request that a person can review. The sidebar shows when a Workspace ingests.
- f72c73a: **Workspaces:** Workspace settings show the status of each part (Upgrades, Sources, Knowledge graph, Repository) and name each part that needs a person. Each source shows its live work and its runs. The Upgrades card lists the format upgrades and the re-ingestions, with their progress and history. An owner or admin can turn automatic upgrades on or off, and can cancel a re-ingestion.

### Improvements

- **Breaking:** 680f9d0: **CLI:** The `ctxpipe` CLI needs Node.js 22.12 or newer.
- **Breaking:** be009fd: **Codesearch:** codesearch moves its data to a new, empty location and indexes each repository again. The EFS access point gets the root directory `/codesearch-v3`, and Docker Compose uses the volume `codesearch_data_v3`. Each repository folder has a name that an indexer job cannot derive. The CDK deploy removes the old `/codesearch` folder with a task. codesearch needs `CODESEARCH_DATA_TOKEN`, a random value of the deploy that stays the same at each later deploy. The CDK sets it. On Docker Compose, `pnpm start` writes one into `.env`; if you start Compose another way, run `node scripts/ensure-codesearch-data-token.mjs` first. After the upgrade, you can remove the old Compose volumes `repo_cache`, `zoekt_index_deploy` and `indexer_cache`.
- **Breaking:** 7534560: **Docker Compose:** The `postgres` service keeps its data on the named volume `postgres_data`, so `docker compose down` keeps the database. The `deploy` profile publishes no Postgres host port. The `backend`, `worker`, `ui` and `codesearch` services have health checks. Action: copy the Postgres data of 3.2.0 to `postgres_data` once, before the first start. Else Postgres makes an empty database. See "Move the Postgres data to the named volume" on the Docker page of the self-hosting docs. A backup job that used port 5433 must use `docker compose exec postgres …`.
- **Breaking:** e916b10: **GitHub:** To attach a GitHub installation, a user needs a linked GitHub account that can see it, or authorizes the GitHub App one time. ctxpipe makes no account link for that authorization. `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` must be the client ID and secret of the GitHub App in `GITHUB_APP_ID`, and the App must list the callback URL `{AUTH_BASE_URL}/.auth/api/v1/auth/callback/github`. For Workspace writes, the App also needs **Contents** and **Pull requests** set to **Read and write**.
- **Breaking:** b4345ae: **Knowledge plane:** The old knowledge stack is removed: the Neptune cluster on AWS CDK, the FalkorDB service on Docker Compose, the Postgres knowledge chunk tables, and the `GRAPH_DB_*` settings. ClickHouse holds all knowledge content, and there is no fallback. On the deploy, CloudFormation deletes the Neptune cluster, and AWS keeps a final snapshot. Delete the snapshot when you do not need it. The `orgSlug` prop has no effect, and you can remove it.
- **Breaking:** 2e9825d: **Sign-in:** When the deployment sends mail, each account with an email and a password must verify its address before it signs in. At a sign-in with an address that is not verified, ctxpipe sends a new link and shows "Verify your email to sign in". On AWS CDK, the deployment always sends mail, so ask for SES production access before the upgrade.
- 5862878: **AWS CDK:** The backend and the worker of the sizes `small` and `medium` get more memory, so that a peak of the knowledge plane does not stop them. `small`: backend 512 MiB to 2 GiB, worker 1 GiB to 2 GiB. `medium`: backend 1 GiB to 2 GiB, worker 2 GiB to 4 GiB. The CPU stays the same. Fargate costs about $8 a month more on `small` and $10 on `medium` (us-east-1).
- 12cedfb: **AWS CDK:** The load balancer closes an idle connection after 240 s, not 60 s. Thus a Workspace chat stream stays open during a long model step or tool run.
- 680f9d0: **AWS CDK:** The package has the MIT license, as the repository has.
- c9e61c2: **Codesearch:** The backend and the worker sign each codesearch token with an Ed25519 private key, and codesearch verifies it with the public key. `cdk deploy` makes the key pair and keeps it. On Docker Compose, set `CODESEARCH_TOKEN_PRIVATE_KEY` and `CODESEARCH_TOKEN_PUBLIC_KEYS` (see [Docker deployment](https://docs.ctxpipe.ai/docs/self-hosting/deployment/docker)). Without them, the backend signs with `AUTH_SECRET`, as before. In this release, codesearch still accepts the tokens of `AUTH_SECRET`, so that no token fails during the upgrade. A later release requires the key pair, and then codesearch holds no key that can sign a token.
- bd87d3e: **Codesearch:** codesearch indexes TypeScript and JavaScript with scip-tsrs, and Python with pyrefly, with less memory and time. A project with `.svelte` files still uses scip-typescript. codesearch runs one SCIP indexer at a time, beside at most one Zoekt index, and gives it a Node heap from the memory of the task. Thus a large repository no longer stops at the heap limit.
- 324bf04: **Codesearch:** codesearch needs less disk. It keeps one git clone of each repository, with a worktree for each checkout, and every hour it deletes the checkouts that no reader needs. It keeps the indexer caches of each repository apart, with a limit of 20 GB that removes the least recently used caches first. The first clone of a very large repository downloads only the commits that it needs, and an abandoned clone stops within about one minute.
- 21f43ba: **Connectors:** A burst of Linear webhooks gives one sync in each 10-minute window, not one sync for each event, and no event is lost. The Linear issue mirror writes `completedAt` and `canceledAt`. A Linear connection whose access token expired refreshes it again. Before, each call of such a connection failed, and its syncs stopped.
- 680f9d0: **Database:** The services connect to Postgres as the new role `ctxpipe_app`, with row-level security, and only migrate uses the owner role. On AWS CDK, `cdk deploy` makes the role, and the services read the new `RuntimeDatabaseUrlSecret`. `DatabaseUrlSecret` keeps the owner URL for migrate. On Docker Compose, `POSTGRES_PASSWORD` is also the password of `ctxpipe_app`. When the role does not exist and has no password, migrate stops before it changes the database, and tells you how to fix it.
- a626431: **Images:** The service images run on Node 26.13.1 and Bun 1.4.5, and build from base images that are pinned to a tag and a digest. They take the dependency updates up to 2026-12-07, among them React 19.3, Vite 8, Hono 4.13, OpenTelemetry JS SDK 2, evlog 2.37 and OpenCode 1.19.6. The codesearch and chat sandbox images use Debian 13. The custom-resource Lambda functions run on Node.js 24. The connectors use a new file name library. Thus an emoji or a special letter in a title can give a new file name at the next sync.
- ecb3eb1: **Knowledge plane:** Two paths of a Workspace that differ only in case (for example `Billing.md` and `billing.md`) are one document in search and reads. The hourly check repairs such paths. When the copies are the same, or ctxpipe owns the file, a commit keeps the lowercase path. Else a pull request merges the two edited copies for a person to review.
- 4b50dd5: **MCP:** A GitHub issue or pull request now also links to an issue whose number is in the label of a link, for example the name of a chat topic. The first sync after the update builds the knowledge index again.
- 8d469b3: **MCP:** Each hit of `search_knowledge` gives the full passages that match, not a short preview, and a short comment also shows the start of its issue or pull request. The field `text` replaces `snippet`, `lines` replaces `startLine` and `endLine`, the times are days, and `source` is removed.
- 3b86e14: **MCP:** Each linked item of `search_knowledge`, `read_file` and `file_history` gives the sentence that makes the link (`reason`), so an agent sees why to open it. A linked pull request also says if it merged (`state`).
- e1d17b2: **MCP:** The server instructions and the description of `search_knowledge` now name the content that a search can return, such as the Linear teams, the Slack channels and the number of GitHub repositories.
- bbc3fa2: **Models:** Only the model calls through OpenRouter are limited to endpoints with zero data retention and no data collection, and a model with no such endpoint fails. `MODEL_PROVIDER_ALLOWLIST` (AWS CDK: `modelProvider.providerAllowlist`) limits these calls to the OpenRouter providers that you name.
- dfb4630: **Sandboxes:** each sandbox run has its own share of the proxy limits of Agent Vault (200 requests per second, 256 at once), and the cleanup of leftover run vaults works with each sandbox provider.
- 6337bba: **Sign-in:** An invite link can give the invited address in its fragment (`#email=`), and the sign-up form fills it in. After an email sign-up, the "Check your email" page shows the address that the link went to. The OAuth consent page names the MCP client that asks for access, and the place that the browser goes back to. The organization step can deny the request. An organization name and a user name have at most 100 characters.
- 95f1531: **UI:** The product text says "ctxpipe" in place of "ctx|". Only the logo keeps "ctx|". The product UI is quieter and more even. It uses one set of text styles and space values, and no text is smaller than 12 px. Toasts and warnings are dark, with the color on the icon. A status dot pulses only while work runs, and a dialog closes at once.
- 45ed67a: **Worker:** The workflow worker claims the run that waits longest, from the organization that runs the fewest runs now. A large backlog of one organization no longer holds back the other organizations, and one organization alone still uses each free slot. An idle worker sends fewer queries to Postgres. The worker reports its queue depth as the OpenTelemetry gauge `openworkflow.queue.depth`.
- 01afceb: **UI:** After you connect GitHub, ctxpipe shows how to create your first Workspace or add code repositories to an existing Workspace.

### Bug fixes

- **Breaking:** 38c3fe9: **AWS CDK:** A new install works again. Version 3.2.0 pins Aurora PostgreSQL 16.4, which AWS retired (`Cannot find version 16.4 for aurora-postgresql`). The construct now pins 16.13, and an existing cluster on 16.4 to 16.11 moves to 16.13 in place, with a short database restart. Before the deploy, read the `EngineVersion` of the cluster. If it is higher than 16.13, set that version in your CDK app, because CloudFormation cannot move a cluster to a lower minor version.
- **Breaking:** 76e583c: **Models:** No self-host model setting points at OpenRouter by default: `MODEL_PROVIDER` has no default, and `cdk synth` fails with no `modelProvider`. `openai-like` and `azure` need `MODEL_PROVIDER_URL` and `MODEL_FAST_NAME`, while `bedrock` and `openrouter` keep their default tier models (see [Model configuration](https://docs.ctxpipe.ai/docs/self-hosting/models)).
- **Breaking:** 60de8c3: **Sign-in:** A social sign-in links to an existing user only when the provider says that the email is verified. If you use Microsoft sign-in, add the optional claims `verified_primary_email` and `verified_secondary_email` to the ID token in the Microsoft app registration. A provider that is already linked continues to work.
- **Breaking:** 5babf41: **Sign-in:** Better Auth moves to 1.7.25, with the fix for GHSA-965c-763c-88jm (CVE-2026-114607). ctxpipe does not enable the Magic Link plugin of that advisory. A migration adds the tables of the Better Auth 1.7 OAuth provider. The API and MCP refuse a key-bound (DPoP) access token. A sign-in or an MCP authorization that started before the upgrade must start again.
- 0c2e761: **API:** The rate limit of an API key is 5,000 requests each hour. Before, a key with steady traffic got 1,000 requests in total, and then stayed blocked until it was idle for one hour.
- e825d70: **AWS CDK:** A failed first deploy can roll back and be deleted cleanly. Before, the database URL writer gave a fixed physical ID on delete, and CloudFormation ended in `ROLLBACK_FAILED`.
- 0bfafa0: **Chat:** The chat agent of a Workspace can again search its knowledge, look up its graph and read the code of its repositories. Before, each of these tool calls failed with an "expected object" error.
- 62fc0d1: **Chat:** when a chat needs a GitHub connection, the page says so and names the place to connect it.
- 950b48c: **Codesearch:** Code intelligence covers more repositories:
  - each Cargo workspace root (a large root indexes again without its dependencies);
  - each Go module;
  - each Maven or Gradle root, also with a Maven wrapper that pins a hash;
  - each Dart package;
  - Ruby repositories, and PHP repositories that commit their `vendor` folder.
  
  Sometimes an indexer cannot index a part of a repository, for example because a build must download dependencies and the indexers have no network. Then the repository is `complete_with_issues`, and the issue names the gap. A repository on a host that redirects its URL to the URL with `.git` (for example gitlab.com) now clones.

- 5731931: **Codesearch:** The index of a repository no longer fails when its last step, or the check of its branch, takes more than 10 seconds. A check of a branch that no caller waits for stops, so that it does not delay the index of other repositories.
- c7ee415: **Codesearch:** codesearch reads and searches only inside the checkout and outside `.git`, opens no file through a symlink, and uses its own ast-grep config. It runs each git command on an explicit repository, with hooks and fsmonitor off and only the HTTP and HTTPS transports. It puts no search pattern or ID in the command line of a job. It checks each Zoekt shard and each SCIP file before it uses them, with size limits. Each route that changes the data of a repository accepts only the token of the backend for that operation and that repository. A search gives only the files of the repositories that it searched.
- 8d6b75a: **Connectors:** Confluence pages keep their headings as Markdown headings. Each page shows the time of its creation and of its last edit in Confluence, not the time of the first sync. A page gets the new format at its next sync. A space with more than 500 pages shows the cap message again, not "Invalid input". The Forge webhook accepts a call only from the Forge app of the connection.
- 4932c41: **Database:** Migrate waits at most 5 s for a database lock and tries again, so a deploy no longer fails while the old services run. A failed migrate names the Postgres statement and table.
- 7631c4c: **Database:** The backend, worker and codesearch images trust the Amazon RDS CA bundle. Thus a database URL with `sslmode=verify-full` to Aurora passes the certificate check. The database URLs of the construct do not change.
- 7534560: **Docker Compose:** The `deploy` profile passes the email, sign-in and GitHub App settings and `MODEL_VISION_NAME` from `.env` to the services. Before, a Compose deployment with no override file sent no verification email and showed no social sign-in. You can remove these settings from your `docker-compose.override.yml`.
- e2008b5: **GitHub mirror:** When two syncs of one pull request or issue overlap, the mirror file keeps the newest GitHub version. A merge model no longer rewrites, deletes or marks the file. When the order of two versions is not known, the file stays as it is and the sync fails with the reason.
- 5e20502: **GitHub:** A connection that stores a copy of the credentials of the deployment App uses the current `GITHUB_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET`, and gets the webhooks of the App. Before, after a key rotation, GitHub refused each request of such a connection, and the old webhook secret still worked.
- 3286940: **MCP:** Each repository handle names one repository, and the code tools and `read_file` read only the repositories that the Workspace links, also when another repository of the org has the same path on another host or port. A plain git source refuses a URL that ends with `.git` two times.
- 6a17abb: **Sandboxes:** The sandbox sweep of a deleted organization revokes the GitHub tokens and deletes the sandboxes that the organization left, and then its chain of sweeps ends. Before, each lock of the sweep failed on the deleted organization row, and the sweep failed every few minutes.
- 680f9d0: **Security:** The release has the fixes of these advisories. TanStack Start fixes a reflected cross-site scripting. With the MCP SDK 1.32, `/mcp` refuses a body over 4 MiB and a tool call with more than 10,000 input elements (GHSA-f897-62hf-6gxq, GHSA-46jr-4wx8-v453). zod 4.6.7 fixes GHSA-mrhx-c7xc-m3w5. The chat sandbox image has the glibc fix for CVE-2026-136270. The codesearch image has the Debian symfony update DSA-6724-1. The file converter, the secret scrubber and scip-tsrs use serde_json 1.0.157 (RUSTSEC-2026-0649, RUSTSEC-2026-0650, RUSTSEC-2026-0659). For a device login (`ctxpipe auth login`), the server accepts only the client ID of the CLI, and the approval page approves only when the person presses Approve (GHSA-q84f-53jg-9ppm). Approve only a login that you started in your own terminal, after you compare the code.
- 4a2657b: **Sign-in:** A user can turn on two-factor sign-in again. A migration marks an unfinished setup as unverified. It also turns two-factor off for a user who has it on but has no stored factor. That user can then sign in with the password and set up two-factor again. A lost factor cannot be recovered.
- ff67b26: **Sign-in:** The auth rate limit and the session use the client address that the nearest proxy appended to `X-Forwarded-For`, so a client cannot choose its address with its own header. This needs a proxy in front of the backend that appends the address, and no direct access to the backend.
- efd394a: **Telemetry:** The backend no longer stops when its OTLP collector is down at shutdown, and a failed export writes one log line each minute. On ECS, backend and worker telemetry carry the task ID as `service.instance.id` and report `process.memory.usage`. The backend writes model call spans as OpenTelemetry spans with the GenAI keys, with the usage and the cost of each call. The backend exports each trace, also when the `traceparent` header of a client asks for no sampling. To sample, set `OTEL_TRACES_SAMPLER`. Outgoing HTTP client spans carry only the stable HTTP attributes, for example `http.request.method` and `url.full`.
- 260e2c5: **Worker:** The worker sets its Node heap limit from the memory limit of its container (about 55%, up to 12 GiB), also on ECS and Fargate. Thus a large ingestion no longer stops at the default limit. A step that stops the worker three times ends with its cause, and the worker no longer restarts again and again. On a deploy, the worker gets 30 seconds from SIGTERM to SIGKILL (ECS `stopTimeout`, Compose `stop_grace_period`). To set another heap limit, set `--max-old-space-size` in `NODE_OPTIONS`.
- a22c972: **Workspace chat:** The backend no longer keeps the error output of a chat sandbox server for the life of the server, so its memory does not grow with that output. It reads all of the output and keeps none of it after the server starts.

## 3.3.0

### Minor Changes

- df99abc: Add `sandboxHost.agentVaultNetworkAllowlist`. Agent Vault on the sandbox host can then connect to a private git server, so ingestion can read a plain git repository from it. The stack adds each entry after the backend subnets. Synth rejects an entry that is not an IP address or CIDR, and an entry with a cloud metadata, link-local, loopback, or unspecified address, or a range that covers one.
- df99abc: Provision a `ctxpipe_app` Postgres role on `cdk deploy` and point runtime `DATABASE_URL` at it. Existing stacks keep the same `CtxPipe` props: bump `@ctxpipe/aws-cdk` and redeploy.
- df99abc: Git-backed Workspaces: each Workspace keeps its knowledge in a git repository. It links code repositories for search. Each Workspace has Workspace chat with Files, Diff, and Graph panes. Connectors write into a Workspace.

  New chat sandbox host: Workspace chat runs each conversation in its own Docker container. The containers run on a new EC2 host. `CtxPipe` creates this host unless you set `sandboxHost: { enabled: false }`.

  The host is a Graviton instance. The `size` prop selects `t4g.medium`, `t4g.large`, or `t4g.xlarge`. The Docker volume is 30, 50, or 100 GB. The cost is about $28, $54, or $107 a month in us-east-1.

  Docker runs over mutual TLS. The certificates are in Secrets Manager. CloudWatch alarms watch Docker disk and memory (`sandboxHostAlarms`).

  Two optional props change the host size: `sandboxHost.instanceType` (Graviton only) and `sandboxHost.dockerVolumeSizeGiB`.

  The host pulls the chat image `ghcr.io/ctxpipe-ai/chat-sandbox` on the first chat after a release. Each release publishes this image. Thus a release does not replace the host.

  Upgrade: there are no new required props. Run `pnpm update @ctxpipe/aws-cdk`, then `cdk deploy`. The upgrade only adds resources. It replaces nothing that holds data. It waits until the host is ready, then it rolls backend and worker.

- df99abc: The public MCP server at `/mcp` has new read-only tools: `list_workspaces`, `search_knowledge`, `search_code`, `find_symbol`, `read_file`, `list_files`, and `get_related`. The tool `ctx_advisor` is removed, so an MCP client that calls it must call the new tools. Each tool call names one organization with the `org` argument. An OAuth grant holds a set of organizations, and the user changes the set on the new Connected apps page. The server ignores the `?orgSlug=` URL parameter. The scopes are `ctxpipe:read` and `ctxpipe:write`.

  Upgrade: there are no new required props. Run `pnpm update @ctxpipe/aws-cdk`, then `cdk deploy`. The release runs database migrations for the organization sets and the knowledge search tables.

- df99abc: The sandbox host runs Agent Vault, which adds the credentials of chat sandboxes to their requests. Sandboxes hold no GitHub token or backend credential, and they reach the network only through the Agent Vault proxy (HTTP and HTTPS stay open). The stack generates the Agent Vault passwords in Secrets Manager and gives the owner password to the backend and the worker.
- df99abc: This release adds the chat sandbox host. It is on by default. To turn it off, set `sandboxHost: { enabled: false }`. Chat is off without the host.

  The default size (`size: "small"`) is one `t4g.medium` instance. It costs about $28 a month in us-east-1. The `medium` and `large` sizes cost about $54 and $107 a month.

  The first `cdk deploy` adds the host. It replaces nothing that holds data.

  Before you upgrade, set the GitHub App repository permissions to `Read and write` for `Contents` and `Pull requests`. Accept the changes for each installation.

  There are no new required props. Run `pnpm update @ctxpipe/aws-cdk`, then `cdk deploy`.

  The migrate task now runs the single migrate entry point. This entry point makes `ctxpipe_app` ready, applies the expand-only SQL, and runs the backfills.

  Before you upgrade, take a database snapshot. To roll back, restore the previous package version and the owner `DATABASE_URL` secret. See the Upgrades page.

### Patch Changes

- df99abc: A new Workspace on a GitHub repository that has no ctx| content now starts at the current format. An example is a new repository that you made with "Add a README". Before, such a Workspace started at format 0 and refused new sources until you ran the upgrade. Bootstrap now adds one commit with its files and `.ctxpipe/workspace.yaml`, and keeps the files that are there. A repository that has `.ctxpipe/`, `sources/` or `repositories/` keeps its format and gets the upgrade as before.
- df99abc: The first chat turn in a new conversation is faster. The final event no longer waits for the conversation title, and the first message uses the WebSocket that the page opened before.
- df99abc: A chat answer starts sooner. The chat agent no longer copies the repository for its own undo, watches its files, or builds a file search index before its first model call in each turn.

  The backend also stops reconnecting to the chat agent of a finished turn after that agent stops.

- df99abc: Workspace chat answers with fewer exploring steps. The agent gets a short summary of the Workspace: the searchable repositories and the largest knowledge folders with their file counts. The summary never lists file names and stays under 2,000 characters. A new conversation starts its sandbox when the composer gets focus, so the first turn waits less. Traces show the reasoning effort of each model call.
- df99abc: The first chat turn in a new Workspace no longer fails with "signal timed out". The browser now waits up to 4 minutes for the chat sandbox. A new hosted sandbox can take more than 30 seconds to start.
- df99abc: Add ast-grep and ripgrep to the chat sandbox image for the ingest skills.
- df99abc: Fix plain-HTTP Node fetch through the egress proxy in the chat sandbox image.
- df99abc: Codesearch opens a file without following a symlink at its last part. On Linux, it checks the opened file again before it reads it. The TypeScript indexer never writes through a symlink. The SCIP index keeps only documents inside the checkout and outside `.git`.
- 3130db7: Keep codesearch reads and searches inside the checkout and out of `.git`. Structural search uses the codesearch ast-grep config, not a config file from the repository.
- df99abc: Docker Compose: the `deploy` profile no longer publishes Postgres on host port 5433 (`CTXPIPE_POSTGRES_HOST_PORT`). If a backup job or a tool on the host used that port, run it through Compose, for example `docker compose exec postgres pg_dump -U ctxpipe ctxpipe > backup.sql`. The `infra` profile for local development still publishes the port.
- df99abc: API keys and read-only OAuth tokens now get 403 on routes that write directly to a Workspace. These routes need a signed-in session or an OAuth token with the `ctxpipe:write` scope.
- 841f2bd: Email/password accounts verify their email address before signing in when SMTP is configured. Unverified accounts are sent a fresh link when they sign in.
- df99abc: Pass the public auth origin to the UI task for browser telemetry
- 2efdf5f: GitHub connections that store a copy of the deployment App's credentials get the deployment App's webhooks again. A push starts re-ingestion, and a merged connector configuration pull request starts the connector sync.
- 6cdf18b: Attaching a GitHub installation now requires a linked GitHub account that can see it, or the organization's own App.
- df99abc: When you remove a GitHub connection, each Workspace that used it now shows a failed hydrate that tells you to reconnect GitHub. Before, the Workspace stayed in "pending" with no job to move it. When you connect GitHub, ctxpipe binds each GitHub Workspace that has no connection and whose repository the installation can read, and starts hydrate again. This includes Workspaces that you added by pasting a URL.
- e4e24ad: License the self-host construct under MIT, matching the repository.
- df99abc: Add Workspace no longer asks for an upgrade on a repository with no ctx| content. Before, a read of the repository before the bootstrap commit showed format 0 for a short time, and the form showed "Upgrade this Workspace before you add sources". The form now waits for the bootstrap commit, which sets the current format.
- df99abc: The migrate task runs the same steps and backfills as Docker Compose and the hosted deploy. When the `ctxpipe_app` role does not exist and no password is given, migrate stops with exit code 1 before it changes the database, and it tells you how to fix it.
- df99abc: Ingestion v2 reads a git repository that has no GitHub connection and needs no credential, as the old ingestion did. A plain git source file under `sources/git/` links it to a Workspace, and the format upgrade adds one for each such organization repository. ctx| reads it with no credential, checks the addresses of its host, follows no redirect, and reads no system or global git config. The sandbox can fetch only that repository path, and only while it prepares the source. A self-hosted deployment with Docker sandboxes (`SANDBOX_PROVIDER=docker`) keeps the behavior of main: a plain git URL can use `http://`, another port, an IP address, or an internal host, and the backend reads it with no credential and no redirect, through the proxy of its environment if there is one. Hosted ctx| and each other deployment read only public `https://` URLs on the default port. In each deployment, ssh, `git://`, and `file://` are not supported.
- df99abc: You can add a plain git repository to a Workspace by its https URL. In Workspace settings > Sources, open Add repositories and use the Paste URL tab. ctx| checks the URL with the plain git URL policy and opens a pull request that adds the source file under `sources/git/`. When the pull request merges, the first ingestion of the repository starts.
- 32fe59f: Strip characters Postgres jsonb cannot store from package extract results, so a step write is not rejected and retried.
- df99abc: A Workspace re-ingestion now waits while an ingestion run of one of its source repositories is active, so that its publish does not need a merge with that run. A failed upgrade now shows the step that failed, the cause in plain words, and the action that fixes it.
- df99abc: The runtime services read `DATABASE_URL` from a new `RuntimeDatabaseUrlSecret`, which holds the `ctxpipe_app` URL. `DatabaseUrlSecret` keeps the owner URL, as in earlier releases, and the migrate task reads it. If ECS or CloudFormation rolls back to the task definitions of an earlier release, those tasks start on the owner URL and see every row. Migrate also makes the webhook directory agree with the connections on each deploy, so connections that an earlier release added or deleted during a rollback get their webhooks again.
- 494f8d7: Accept a long TypeScript SCIP index immediately and read the result back, so a headers timeout does not fail an index that is still running.
- f415e4d: Upgrade TanStack Start past the reflected cross-site scripting fix so docs previews and the product UI are on a patched release.
- df99abc: The backend and worker images refuse `SANDBOX_PROVIDER=unsandboxed`. An unsandboxed agent runs only in local development, and it gets only an allow-list of the backend's environment variables.
- df99abc: A Workspace now gets its sandbox base. Before, the base build failed with "getLogger: no logger in context", so no Workspace got a base.

## 3.2.0

### Minor Changes

- ce5f396: Optional `otel` prop: one OTLP/HTTP base URL; the construct sets per-signal `OTEL_EXPORTER_OTLP_*_ENDPOINT`, headers (Secrets Manager), and `OTEL_SERVICE_NAME` on the backend, worker, UI, and codesearch tasks. No collector is deployed.

### Patch Changes

- 58b47fa: The backend and worker images run on Bun 1.4.2. Reading streamed model responses costs several times less CPU than on Bun 1.3, so concurrent advisor requests no longer saturate a small backend task. Bun 1.4 checks TLS certificates against the connection host: if `DATABASE_URL` or `GRAPH_DB_URI` reaches a TLS server by IP address or through a `localhost` port-forward, use the hostname on its certificate.
- 93ab07f: Default chat tiers are GPT-6 Luna with high reasoning (fast), GPT-6 Luna with xhigh reasoning (medium), and Xiaomi MiMo-V2.6-Pro (high) when `MODEL_*_NAME` is unset.
- c22338c: Read Linear through budgeted GraphQL documents: one request per page, a workflow step per page, and one git commit at the end. UTF-8 GitHub writes go in chunked trees instead of one blob post per file. A connector stays Syncing until indexing finishes.
- 3ec176f: Backend logs export to the OTLP collector in background batches, and the UI telemetry relay times out after 2s. A slow or unreachable collector no longer delays API responses.
- cca4146: Index every TypeScript project, including the root, in its own `scip-typescript` run (parents exclude nested project directories), with workspace packages linked into a temporary `node_modules`, a heap sized from the memory share, and wire-level shard merges. Partially failed TypeScript indexes report `complete_with_issues` with a short reason; repositories where TypeScript is only an incidental nested config soft-skip instead of failing. Graph queries load SCIP one document at a time, and monorepo packages gain `PART_OF` edges to their enclosing package.

## 3.1.14

### Patch Changes

- 6d6c5dc: Answer from the tool results gathered so far when ctx_advisor's tool loop reaches its step limit, instead of failing the call. Each tool call and its error is logged on the process logger, and the advisor rephrases an empty search or fixes a failed call at most once.

## 3.1.13

### Patch Changes

- 9ca0146: Get local memory into git and the graph. The Stop hook, `memory status` and `memory doctor` now report durable `.ai/memory` files left uncommitted, and the installed rule and skills tell agents to commit memory with the work it came from and to summarize that work in the pull request description. `memory init` now also installs the memory rule and skills for Claude Code (`.claude/rules/`, `.claude/skills/`), capture hooks for VS Code (`.github/hooks/ctxpipe-memory.json`) and a capture plugin for OpenCode (`.opencode/plugins/ctxpipe-memory.js`); a Claude Code hook that Cursor or VS Code also runs now stands aside when that tool has its own, so capture runs once. Ingestion reads `.ai/memory/lessons-learned.md` as an instruction source (below `AGENTS.md`), and extracts instruction files over 48,000 characters in chunks (split at headings, then paragraphs) instead of truncating them. Lessons already committed reach the graph the next time the file changes or the repository is re-indexed. `memory init` no longer replaces a team's `.ai/memory/README.md` because it mentions the current `memory-search` skill, and capture no longer proposes a glossary entry whenever a message mentions the glossary.

## 3.1.12

### Patch Changes

- a745669: Start scoped-mirror sync when config.yaml already matches after a context-repo rebind, and keep connector ingest from dying without a logger.
- a974425: Stop organisation invites from 403ing when the browser is signed in as a different email than the invitation.

## 3.1.11

### Patch Changes

- 23b1ccf: Allow Bearer-only MCP hosts to present personal or organisation API keys after OAuth resolution fails, without enabling Bearer API-key authentication on REST. Keep organisation key minting in Organisation settings instead of the personal API keys dialog.
- 0ffa523: Fix GitHub pull-request graph ingestion and retraction, and deduplicate PR mirror startup and content-sync workflows.
- 8cbc8c8: Store Linear OAuth app credentials on the connection so self-host can register the Linear app in the product UI without `LINEAR_*` env. Hosted env remains the fallback.
- b22e75e: Let self-hosters register a public Notion integration in the product UI so empty `NOTION_*` env still connects and receives signed webhooks. Hosted keeps the env-owned one-click path.
- 3b7c44a: Add optional PagerDuty OAuth connector secrets for self-hosted deployments.

## 3.1.10

### Patch Changes

- 9c9e889: Add API-key MCP auth as an OAuth alternative: `--auth api-key` writes a client-specific interpolation of `CTXPIPE_API_KEY` (never the secret) into repo or user MCP config. Mint organisation keys in Organisation settings; personal keys remain under User account. `doctor mcp` sends `x-api-key` when `CTXPIPE_API_KEY` is set in that process. Raise dashboard API-key rate limits so MCP is usable.
- 8c1fbd2: Fix ctx_advisor on Neptune-backed AWS CDK deploys: graph traversal now uses openCypher `size()` list predicates instead of Neo4j `ALL()`, and advisor failures emit on the process logger so they survive a sealed request event.

## 3.1.9

### Patch Changes

- b5f0149: Wait for codesearch index capacity instead of failing the backlog after about ten minutes.
- 762dc52: Colocate hosted Railway with Neon in US East (IPv4-first org SQL).

## 3.1.8

### Patch Changes

- 5d55a4b: Make SCIP ingest optional with graceful degradation so Zoekt OOM skips SCIP langs and extract can still complete.

## 3.1.7

### Patch Changes

- 272432c: Make Forge production deployment use its built-in pre-deployment lint so scope-driven major versions cannot be blocked by a divergent standalone check.

## 3.1.6

### Patch Changes

- 5e29c73: Capture durable Slack, Linear, Notion, and Confluence assets in context repositories with bounded downloads and safe reconciliation.

## 3.1.5

### Patch Changes

- 041401e: Inject size-derived OpenWorkflow and codesearch indexer concurrency so a single codesearch replica is not overloaded when worker count grows.

## 3.1.4

### Patch Changes

- 6982d66: Fan out in-workflow repository ingestion with `step.runWorkflow` so parent workflows sleep and free concurrency slots while children run.

## 3.1.3

### Patch Changes

- d93a844: Pass Notion connector credentials to the self-hosted backend and worker services.

## 3.1.2

### Patch Changes

- 049e626: Add GitHub repository sorting and distinguish queued repositories from active indexing.
- 2456609: Ship explicit Slack app-mention permissions, installation diagnostics, and safe OAuth failure handling for hosted and self-hosted connectors.

## 3.1.1

### Patch Changes

- c7aef1e: Ship DB-only Linear and Notion status reads and stop stable connector-page polling to prevent GitHub throttling from exhausting PostgreSQL connections.
- 34f8818: Allow optional Slack app credentials (`SLACK_CLIENT_*`, `SLACK_SIGNING_SECRET`) in connector secrets for self-hosted ECS.

## 3.1.0

### Minor Changes

- b694aaa: Add the production-ready Notion connector, including scoped page and database mirroring, recursive child-page sync, GitHub-backed Markdown output, OAuth refresh handling, and app-level webhook-driven updates.
- b5dd479: Raise codesearch Fargate memory to 4/8/12 GiB on small/medium/large so ingest peaks fit. Upgrading this package and running `cdk deploy` also rolls pinned backend, worker, UI, codesearch, and migrate images: Zoekt-optional `complete_with_issues` ingest, the memory-fit error instead of `fetch failed`, and the Postgres enum migration (run automatically on deploy).
- 412a83d: Add the Git-native Linear connector, including OAuth, signed incremental webhooks, reviewable scope configuration, content mirroring, deployment wiring, and self-hosting support.
- b694aaa: Add Notion OAuth and webhook secret injection to the self-hosted AWS construct.

### Patch Changes

- 5423a9d: Fix invited-user onboarding so successful invitation acceptance joins the intended organization and failed acceptance remains visible instead of redirecting users to organization creation.
- 3e6bd1e: Make Git sources usable at hundreds of repositories (virtualised list and picker, merge-on-save) and unify the connectors list and setup wizard chrome.
- aa4987a: Select TypeScript SCIP only when a root `tsconfig.json` / `jsconfig.json` exists, so nested-only configs no longer schedule `scip-typescript` (and fail ingest) when the indexer always runs with cwd at checkout root.
- 52370f7: Require organisation membership for MCP and org-scoped REST. Harden Streamable HTTP transport and add ctxpipe doctor mcp plus version-pinned MCPJam diagnostic scripts.
- c07af15: Large-repository indexing reliability: SCIP/Zoekt phase orchestration, bounded indexer concurrency, tenant-safe Zoekt identity, safer indexer child env, durable repository deletion, and related ingestion scale fixes.
- 602f56c: Harden Linear and Notion connector setup sync edges: keep wizards on the merge step while config PRs are in flight, initialise empty GitHub repos before content commits, pass the binding branch into repository ingestion, and improve Linear mirror readability (names and private media placeholders).

## 3.0.2

### Patch Changes

- de67036: Improve chat, graph, and repository indexing UX.

## 3.0.1

### Patch Changes

- 7f9e003: Improve deterministic library extraction during code ingestion by adding manifest-based prepass detection across major ecosystems, running LLM fallback only for ambiguous roots, and preserving per-claim extraction provenance for deterministic vs LLM findings.
- 04c6fa9: Validate Bedrock embedding model IDs in `CtxPipe` so non-Cohere values fail fast at synth/deploy instead of causing runtime ingestion failures. Also treat blank `models.embedding` as unset and keep the default `cohere.embed-v4:0`.
- 868094c: Reduce instruction-unit extraction latency on dense agent-rule files by preferring one unit per normative span, capping `source_excerpt` length, disabling reasoning on that call, and deduping identical excerpts before promotion.
- 67e5ebf: Mitigate Bedrock repository-ingestion stalls by using non-streaming chat models for code-ingestion agents and hardening the ingest OpenWorkflow step retry (3 attempts with backoff). Conversation/MCP UI streaming is unchanged.

## 3.0.0

### Major Changes

- aff4d60: Breaking: remove `modelProvider.defaultModel` and separate embedding provider overrides (`embedding.baseUrl`, `embedding.apiKey`, `CtxPipeEmbeddingOverrides`). Configure openai-like and bedrock tiers through the required `models` prop (`models.fast` required).

  Migration:
  - Replace `defaultModel: "..."` with `models: { fast: "..." }`.
  - Remove `embedding.baseUrl` / `embedding.apiKey` — embeddings use the same provider URL and credentials as chat.

  Add Amazon Bedrock model provider support: `modelProvider.kind: "bedrock"` with per-tier model IDs and ECS task-role IAM (`bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`). The backend calls Bedrock Runtime natively with SigV4 credentials from the task role; no `MODEL_PROVIDER_API_KEY` secret is created.

### Minor Changes

- a4e252d: Allow users to manually trigger re-indexing and fix un-indexing bug

### Patch Changes

- 26701a1: Resolve idle transaction error
- aff4d60: Fix size profile database instance classes so Aurora PostgreSQL and Neptune use AWS-supported combinations (t4g.medium floor for small; r6g for larger Neptune tiers).
- aff4d60: Run the codesearch ECS container as uid/gid 1000 so Git repo-cache checkouts on EFS match the access point POSIX owner and avoid dubious-ownership reindex failures.

## 2.1.0

### Minor Changes

- 99dbb8b: Supports users' API key/tokens

### Patch Changes

- c5e635c: Use pg pool for codesearch to prevent dead connections
- 7e89d75: Fix GitHub repository setup so registering an installation no longer ingests all accessible repos before the user saves their selection. Select-mode saves now prune unselected connection-linked repositories and sync only chosen repos.
- 8607284: Fix org creation from the side nav so users redirect to the new org setup flow and the org switcher list refreshes immediately after create.
- 2be3a58: Fix the repositories page so select-specific GitHub setup only shows selected repositories as pending indexing, instead of every GitHub-accessible repository.
- 4247441: Ship the Elastic License 2.0 text with the package.
- 5bb0d02: Fix repo ingestion workflow
- 42653ff: Fix transaction behaviour for workflow
- 6650690: Resolve issues with ingestion timing out
- e60a18b: Fix selected GitHub repository saves so newly selected repos are linked and visible in the repositories list immediately while ingestion starts.
- 5890062: Fine-tune system prompt

## 2.0.0

### Major Changes

- 787a625: bugfix on unindexing repos

### Patch Changes

- 1945265: added CLI snippet to MCP slide during onboarding, and improved onboarding performance
- aeb90f3: Fix GitHub repository Manage flow so connected organisations open the correct GitHub App scope popup.
- 5e1ec05: Interaction fixes to the knowledge-graph UI

## 1.1.2

### Patch Changes

- 55c4840: Simplify backend Langfuse tracing: attach the LangChain callback handler once at graph boundaries and remove duplicate per-node callback wiring that caused Langfuse runMap warnings.

## 1.1.1

### Patch Changes

- 5b60917: Change how docker image tag is pinned

## 1.1.0

### Minor Changes

- Added size props to @ctxpipe/aws-cdk to allow customers configure AWS resources sizing.

## 1.0.2

### Patch Changes

- Ensure @ctxpipe/aws-cdk always get the latest changes for self-hosted customers.
- Add missing steps to Github Self-Host instructions.

## 1.0.1

### Patch Changes

- a797ca4: Remove serviceImageTag as allowing consumers to configure this can cause issue as provided image tag might not be compatible with the infra deployed by ctxpipe-ai/aws-cdk

## 1.0.0

### Major Changes

- 4574794: Customers can now self-host Ctxpipe on AWS with our @ctxpipe/aws-cdk
