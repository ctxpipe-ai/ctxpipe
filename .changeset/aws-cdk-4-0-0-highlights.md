---
"@ctxpipe/aws-cdk": major
---

feature!: These are the highlights of 4.0.0, the first release on npm after 3.2.0. Version 3.3.0 was not published, so the changes of [its section](https://github.com/ctxpipe-ai/ctxpipe/blob/main/packages/aws-cdk/CHANGELOG.md#330) are also new in 4.0.0. Before you upgrade, read [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).

**Highlights**

- **Workspaces.** A Workspace keeps the knowledge of an organization in a git repository. It links code repositories for search, and the connectors write into it. Each Workspace has a chat with Files, Diff, and Graph panes.
- **The knowledge plane on ClickHouse.** The worker indexes each Workspace into ClickHouse, the new knowledge store. Chat and MCP read the knowledge from it. A decision model judges which results answer a question. By default, this model is Jev on OpenRouter. AWS CDK adds one ClickHouse host. Docker Compose adds the `clickhouse` service.
- **The chat sandbox host.** Workspace chat runs each conversation in its own Docker container, and ingestion runs its steps in containers too. On AWS CDK, the containers run on a new EC2 host, which is on by default. Agent Vault on the host adds the credentials to the requests of each sandbox, so a sandbox holds no GitHub token.
- **The MCP read tools.** The MCP server at `/mcp` has the read tools `list_workspaces`, `search_knowledge`, `get_related`, `list_files`, `read_file`, `search_code`, and `find_symbol`. They replace `ctx_advisor`.
- **A new install must use 4.0.0.** Version 3.2.0 pins Aurora PostgreSQL 16.4, and AWS no longer offers 16.4. The first deploy of 3.2.0 fails with `Cannot find version 16.4 for aurora-postgresql`.

**Breaking changes**

- AWS CDK props: `customDomain.hostedZone` replaces `customDomain.hostedZoneId`. The `smtpSecret` property and the `SmtpSecretArn` output are removed, because the backend sends mail through the SES API. The `orgSlug` prop has no effect.
- Model settings: a `bedrock` install, and an `openai-like` install whose `baseUrl` is not on OpenRouter, must set `decisionModel`. If it does not, `cdk synth` fails. The decision model gets each search and the text of the sections that it ranks, so on Bedrock this text goes to the provider of `decisionModel`, outside AWS. On Bedrock, each chat tier must be an OpenAI model. In a US or EU region, the default Bedrock embedding model and image model change when the stack does not set them.
- The old knowledge stack is removed: Neptune on AWS CDK, FalkorDB on Docker Compose, and the `GRAPH_DB_*` settings. AWS keeps a final snapshot of the Neptune cluster.
- Aurora PostgreSQL moves to 16.13 in place, with a short database restart.
- Sign-in: when the deployment sends mail, each user who signs in with an email and a password must verify the address one time. On AWS CDK, the deployment always sends mail.
- GitHub: the GitHub App needs **Contents** and **Pull requests** read and write, and **Issues** read-only. `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` must be the client of the GitHub App in `GITHUB_APP_ID`.
- MCP: the tool `ctx_advisor` is removed.
- MCP: the server ignores the `?orgSlug=` URL parameter. Each tool call names its organization with the argument `org`. A call without `org` works only when the API key or the OAuth grant holds one organization.
- MCP: the knowledge tools have no `validAt` and no `validBetween` arguments. Use `updatedAfter`.
- MCP: in an organization with more than one Workspace, `read_file`, `list_files`, `get_related`, `search_code`, and `find_symbol` need the argument `workspace`.
- MCP: the code tools read only the repositories that the Workspace links.
- API: the API and MCP refuse a key-bound (DPoP) access token.
- Docker Compose: Postgres keeps its data on the named volume `postgres_data`, and it has no host port. Copy the data of 3.2.0 to the volume one time, before the first start.
- The `ctxpipe` CLI needs Node.js 22.12 or newer.

**Upgrading from 3.2.0**

Follow each step of [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2). In short:

1. Take a database snapshot.
2. Change the permissions of the GitHub App. The owner of each installation must then accept them.
3. Prepare the model settings of the knowledge plane. On Bedrock, put a key for the decision model in Secrets Manager. Enable the default models in the Bedrock console.
4. AWS CDK: ask for SES production access, so that each user gets the verification mail.
5. AWS CDK: read the `EngineVersion` of the Aurora cluster. If it is higher than 16.13, set that version in your CDK app.
6. AWS CDK: run `pnpm add @ctxpipe/aws-cdk@^4.0.0`. Change the props above. Run `cdk deploy`. If CloudFormation rolls the deploy back, a snapshot of the new ClickHouse data volume stays. Delete it, or keep it for the next try.
7. Docker Compose: check out the tag `@ctxpipe/aws-cdk@4.0.0`. Copy the Postgres data to `postgres_data`. Build and start the `deploy` profile.
8. After the upgrade, create the Workspaces, because the upgrade makes none. Link the repositories to them. Wait for the first projection of each Workspace. Update your MCP clients.

On AWS CDK size `small` in us-east-1, the sandbox host costs about $28 a month and the ClickHouse host about $55. The larger backend and worker tasks cost about $8 a month more on `small` and $10 on `medium`. The deploy deletes the Neptune cluster, so its cost stops.
