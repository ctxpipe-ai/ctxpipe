# @ctxpipe/aws-cdk

TypeScript AWS CDK library for deploying ctxpipe self-host infrastructure with one high-level construct: `CtxPipe`.

## Quickstart

```ts
import * as cdk from "aws-cdk-lib";
import * as route53 from "aws-cdk-lib/aws-route53";
import { CtxPipe } from "@ctxpipe/aws-cdk";

const app = new cdk.App();
const stack = new cdk.Stack(app, "CtxPipeStack");
const hostedZone = route53.HostedZone.fromHostedZoneAttributes(stack, "Zone", {
  hostedZoneId: "Z0123456789ABCDEF",
  zoneName: "example.com",
});

new CtxPipe(stack, "CtxPipe", {
  size: "medium",
  customDomain: { domainName: "app.example.com", hostedZone },
  // The default Bedrock models are models that a new AWS account can call.
  modelProvider: { kind: "bedrock" },
  // The decision model of the knowledge plane. Bedrock has none, so synth
  // fails without it.
  decisionModel: {
    provider: "openai",
    apiKey: cdk.SecretValue.secretsManager("ctxpipe/decision-model-api-key"),
  },
});
```

Deploy with your CDK app as usual (`cdk synth`, then `cdk deploy`).

### An existing setup (VPC, certificate, external DNS)

The construct can use an AWS setup that you have. Each of these props takes a resource that you have, and the stack makes the resource only when you omit it:

```ts
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as ec2 from "aws-cdk-lib/aws-ec2";

new CtxPipe(stack, "CtxPipe", {
  customDomain: {
    domainName: "ctxpipe.example.com",
    // No hostedZone: the DNS of the domain is not in Route 53 of the account.
    certificate: acm.Certificate.fromCertificateArn(stack, "Cert", certificateArn),
  },
  network: {
    vpc: ec2.Vpc.fromLookup(stack, "Vpc", { vpcId: "vpc-0123456789abcdef0" }),
    // Subnets that only ctxpipe uses. publicSubnets defaults to the public subnets.
    privateSubnets: { subnetGroupName: "ctxpipe" },
    // A free range of the VPC, from /16 to /26. The stack makes two subnets in it.
    agentSubnetCidr: "10.20.80.0/23",
  },
  loadBalancer: { allowedCidrs: ["203.0.113.0/24"] },
  modelProvider: { kind: "bedrock" },
  decisionModel: {
    provider: "openai",
    apiKey: cdk.SecretValue.secretsManager("ctxpipe/decision-model-api-key"),
  },
});
```

- `network`: the VPC and its subnets. The load balancer goes in `publicSubnets` (default: the public subnets). The services, the database, EFS, the knowledge store and the instances of the agent sandboxes go in `privateSubnets`. These subnets need a route to the internet (for example a NAT gateway). The stack needs the IPv4 CIDR of the VPC, and the IPv4 CIDR and route table ID of each private subnet. `Vpc.fromLookup` gives them. With `Vpc.fromVpcAttributes`, give `vpcCidrBlock`, `privateSubnetIpv4CidrBlocks` and `privateSubnetRouteTableIds`. Agent Vault may connect to the addresses of `privateSubnets`, and only security groups limit it. Thus, give subnets that only ctxpipe uses. `privateSubnets` and `agentSubnetCidr` are required with `network`. `agentSubnetCidr` is a free private IPv4 range of the VPC, from /16 to /26. The stack splits it into two subnets that it makes: one for the agent sandboxes, with no route to the internet, and one for Agent Vault, with the route table of the first private subnet. One ctxpipe stack fits in a VPC, because the stack makes the Cloud Map namespace `ctxpipe.local`. Default: a new VPC with a NAT gateway.
- `customDomain.hostedZone`: a public Route 53 zone that holds the domain, imported with `HostedZone.fromHostedZoneAttributes` or `HostedZone.fromLookup`. With a zone, the stack writes the certificate validation record, the alias records and the DKIM records in it.
- `customDomain.certificate`: an issued ACM certificate in the stack Region that covers the domain. Without it, the stack makes a certificate and validates it in the zone. Synth fails when you set neither `hostedZone` nor `certificate`.
- `email`: `domain` is the SES domain identity (default: the zone name, else the app domain), and `fromAddress` is the sender (default `ctxpipe-noreply@<domain>`).
- `loadBalancer`: `allowedCidrs` admits only these IPv4 CIDRs on ports 80 and 443 (default: all addresses). The load balancer has IPv4 addresses only, so synth refuses an IPv6 CIDR. With `securityGroup`, the load balancer uses your group, and you own its ingress rules. Give a group that only this load balancer uses: each member of the group can connect to the task ports of the services. Ingestion calls the app domain from the NAT gateways of the private subnets. With `allowedCidrs` and a new VPC, the stack admits them. Else, admit the public address of each NAT gateway, also in a proxy in front of the stack.

Without a zone, the stack output `DnsRecords` is a JSON list of the records that your DNS admin writes: the domain as a CNAME to the load balancer, and the three DKIM CNAMEs of the SES identity (`[{ "name", "type": "CNAME", "value" }]`). The stack also gives the DKIM records there when the email domain is not in the zone.

The construct has the public read-only properties `vpc`, `loadBalancer` and `cluster`, so that you can add a WAF web ACL, alarms or rules.

### Upgrading from 3.x

The package needs `aws-cdk-lib` 2.278.0 or later. Update it together with the package.

To upgrade from 3.2.0, follow each step of [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).

`customDomain.hostedZoneId` is gone. Change one line of your app:

```ts
// 3.x
customDomain: { domainName: "app.example.com", hostedZoneId: "Z0123456789ABCDEF" },
// 4.0.0
customDomain: {
  domainName: "app.example.com",
  hostedZone: route53.HostedZone.fromHostedZoneAttributes(stack, "Zone", {
    hostedZoneId: "Z0123456789ABCDEF",
    zoneName: "example.com",
  }),
},
```

A `bedrock` `modelProvider`, or an `openai-like` one with a `baseUrl` that is not on `openrouter.ai`, now also needs a `decisionModel` (see [Decision model](#decision-model-knowledge-plane)). Without it, `cdk synth` fails, because the knowledge plane cannot run.

The upgrade keeps the certificate, the alias records, the SES identity and its DKIM records. It deletes the hosted zone lookup and its Lambda, the SES SMTP IAM user and its access key, and the secret `SmtpSecret`: the backend now sends mail through the SES API with its task role. The property `smtpSecret` and the output `SmtpSecretArn` are gone.

### Bedrock (task-role IAM, native SDK)

When `modelProvider.kind` is `"bedrock"`, the construct wires `MODEL_PROVIDER=bedrock`, `MODEL_BEDROCK_AWS_REGION`, tier model IDs, and IAM on the backend/worker task roles (`bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`). No `MODEL_PROVIDER_API_KEY` secret is created — the backend calls Bedrock Runtime directly with SigV4 credentials from the ECS task role.

```ts
new CtxPipe(stack, "CtxPipe", {
  customDomain: { domainName: "app.example.com", hostedZone },
  modelProvider: {
    kind: "bedrock",
    region: "us-east-1", // optional; defaults to stack region
    // optional; omit `models` to use the defaults below
    models: {
      fast: "openai.gpt-oss-120b-1:0?reasoning.effort=low",
      medium: "openai.gpt-oss-120b-1:0?reasoning.effort=medium",
      high: "openai.gpt-oss-120b-1:0?reasoning.effort=high",
    },
  },
  // Required with Bedrock: see "Decision model" below.
  decisionModel: {
    provider: "openai",
    apiKey: cdk.SecretValue.secretsManager("ctxpipe/decision-model-api-key"),
  },
});
```

Each Bedrock model is optional. The defaults are models that a new AWS account can call: the chat tiers `openai.gpt-oss-120b-1:0`, the embedding model `us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0` (the inference profile of the geography; `cohere.embed-v4:0` in another region), and the image model `us.amazon.nova-2-lite-v1:0` or `eu.amazon.nova-2-lite-v1:0` (GPT-6.1 Terra through the geographic inference profile in another region).

Before deploy, enable each model ID in the [Amazon Bedrock console](https://console.aws.amazon.com/bedrock/) for the target region (model access / one-time enablement). Use model IDs your account can invoke; mismatches fail at runtime, not at `cdk deploy`.

**Workspace chat on Bedrock:** see [Workspace chat on Bedrock](https://docs.ctxpipe.ai/docs/self-hosting/models) for the models that each tier can use.

**Embeddings on Bedrock (model proxy):** `models.embedding` sets the embedding model of the model proxy (`/v1/embeddings`). The knowledge store uses Cohere Embed v4 on Bedrock in a US or EU stack region, through the inference profile of the geography (`us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0`). In another region, it uses Titan Text Embeddings V2 in the region, so the text stays in the region. The model proxy only supports **Cohere** embed models on Bedrock (Cohere request/response format). Default when `models.embedding` is omitted: Cohere Embed v4 through the inference profile of the geography in a US or EU region, else `cohere.embed-v4:0`. The CDK construct validates this at synth/deploy time and rejects non-Cohere `models.embedding` values (for example chat model IDs or Titan IDs).

### Decision model (knowledge plane)

The knowledge plane needs a decision model: a model that answers yes/no questions with a probability. Each install sets `decisionModel`, except an `openai-like` `modelProvider` with a `baseUrl` on `openrouter.ai`: when that install omits it, the decision model is Jev with the same key. Bedrock and another base URL have no decision model. `cdk synth` checks that the model settings can serve the knowledge plane, and fails with the props to change when they cannot. Its embeddings (Cohere Embed v4 with up to 96 texts in each call in a US or EU region, else Titan Text Embeddings V2) and its image reading stay on Bedrock: enable both models in the Amazon Bedrock console for the stack region. The default image model is Amazon Nova 2 Lite through the inference profile of the geography in a US or EU region (`us.amazon.nova-2-lite-v1:0`), and GPT-6.1 Terra through the geographic inference profile in another region. A geographic profile can process an image in another region of the same geography. Set `modelProvider.models.vision` (`MODEL_VISION_NAME`) to choose another model.

```ts
new CtxPipe(stack, "CtxPipe", {
  customDomain: { domainName: "app.example.com", hostedZone },
  modelProvider: { kind: "bedrock" },
  decisionModel: {
    provider: "openai", // "openai" | "gemini" | "openrouter"
    apiKey: cdk.SecretValue.secretsManager("ctxpipe/decision-model-api-key"),
    // model: optional; the default model of the provider
    // baseUrl: optional, for example of an OpenAI-compatible server
  },
});
```

The construct keeps the key in its own Secrets Manager secret (`DecisionModelSecret`). It gives the backend and the worker `DECISION_MODEL_PROVIDER`, `DECISION_MODEL_NAME`, `DECISION_MODEL_URL` and `DECISION_MODEL_API_KEY`.

## Deployment needs

`deploymentNeeds(props, { region })` gives the facts of this release for your props. It makes no AWS call. It gives the models that the stack calls, the Aurora PostgreSQL version, the CDK bootstrap version, the Service Quotas that the size needs, the SES sender, and the monthly cost of the size.

```ts
import { deploymentNeeds } from "@ctxpipe/aws-cdk";

const needs = deploymentNeeds(props, { region: "us-east-1" });
needs.models.bedrockModelIds; // ["openai.gpt-oss-120b-1:0", "us.cohere.embed-v4:0", "us.amazon.nova-2-lite-v1:0"]
needs.monthlyCostUsd.total; // 359 for `small`
```

`bedrockModelIds` holds the model ids of the knowledge plane too: its embedding model and its image model.

The cost is for an idle stack in us-east-1 at on-demand prices. It does not include model calls, data transfer, or storage that grows with use.

## Model provider

`modelProvider` is a discriminated union:


| `kind`                                      | Auth at runtime                                | Required fields                    |
| ------------------------------------------- | ---------------------------------------------- | ---------------------------------- |
| `openai-like` (default when `kind` omitted) | `MODEL_PROVIDER_API_KEY` in Secrets Manager    | `baseUrl`, `apiKey`, `models.fast` |
| `bedrock`                                   | ECS task role → native Bedrock Runtime (SigV4) | none                               |

### OpenRouter provider allowlist

On an `openai-like` `modelProvider` with a `baseUrl` on `openrouter.ai`, `providerAllowlist` limits each model call to these OpenRouter providers (`MODEL_PROVIDER_ALLOWLIST`). Each entry is a provider slug of the OpenRouter provider list. When the decision model is Jev, the list must hold `typesafe`, the provider of Jev. Default: each provider.

```ts
modelProvider: {
  baseUrl: "https://openrouter.ai/api/v1",
  apiKey: cdk.SecretValue.secretsManager("ctxpipe/model-api-key"),
  models: { fast: "openai/gpt-6-luna" },
  providerAllowlist: ["azure", "amazon-bedrock", "google-vertex", "typesafe"],
},
```

`cdk synth` fails for an empty list, an entry that is not a provider slug, a `baseUrl` that is not on `openrouter.ai`, and a list without `typesafe` while Jev decides.




### Tier model IDs

Configure all tiers under `models` (same shape for openai-like and bedrock). Omitted tiers cascade: **medium** falls back to **fast**, **high** falls back to **medium**.


| CDK field          | Injected env var       | Role                                              |
| ------------------ | ---------------------- | ------------------------------------------------- |
| `models.fast`      | `MODEL_FAST_NAME`      | Fast tier (required for openai-like; bedrock default: `openai.gpt-oss-120b-1:0`) |
| `models.medium`    | `MODEL_MEDIUM_NAME`    | Medium tier                                       |
| `models.high`      | `MODEL_HIGH_NAME`      | High tier                                         |
| `models.embedding` | `MODEL_EMBEDDING_NAME` | Embeddings (bedrock default: `us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0`, else `cohere.embed-v4:0`; Cohere models only) |
| `models.vision`    | `MODEL_VISION_NAME`    | Image model of the knowledge plane (bedrock default: `us.amazon.nova-2-lite-v1:0` or `eu.amazon.nova-2-lite-v1:0`) |

### Migrating from older `@ctxpipe/aws-cdk` versions

Breaking changes of 4.0.0:

| Removed | Replacement |
| ------- | ----------- |
| `customDomain.hostedZoneId` | `customDomain.hostedZone` (see [Upgrading from 3.x](#upgrading-from-3x)) |
| `smtpSecret`, output `SmtpSecretArn` | None: the backend sends mail through the SES API with its task role |
| The Neptune cluster | None: ClickHouse holds all knowledge content |
| `orgSlug` (deprecated, no effect) | None: remove it |
| An optional `decisionModel` with a `bedrock` `modelProvider`, or with an `openai-like` one whose `baseUrl` is not on `openrouter.ai` | A required `decisionModel`: else `cdk synth` fails (see [Decision model](#decision-model-knowledge-plane)) |

To upgrade from 3.2.0, follow each step of [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).

An earlier major release removed `modelProvider.defaultModel`:

| Removed | Replacement |
| ------- | ----------- |
| `modelProvider.defaultModel` | `modelProvider.models.fast` (required) |

Example:

```ts
// Before
modelProvider: {
  baseUrl: "https://api.openai.com/v1",
  apiKey: secret,
  defaultModel: "gpt-4.1-mini",
  embedding: { baseUrl: "https://...", apiKey: embedSecret },
}

// After
modelProvider: {
  baseUrl: "https://api.openai.com/v1",
  apiKey: secret,
  models: {
    fast: "gpt-4.1-mini",
    embedding: "text-embedding-3-large",
  },
},
// From 4.0.0, required with a baseUrl that is not on openrouter.ai
decisionModel: { provider: "openai", apiKey: decisionSecret },
```

### Bedrock console checklist

1. Deploy the stack in an AWS region where Bedrock and your chosen models are available.
2. In **Amazon Bedrock → Model access** (or **Foundation models**), enable each model ID you pass in `models.*` for that region (chat tiers and embeddings).
3. Confirm the stack region matches `modelProvider.region` when set (otherwise the construct uses the stack region).
4. No `modelProvider` Secrets Manager secret is provisioned for bedrock; `modelProviderSecret` / `modelProviderSecretArn` outputs are omitted.
5. **Organizations SCPs:** CDK grants `bedrock:InvokeModel` / `bedrock:InvokeModelWithResponseStream` on the ECS task roles, but an AWS Organizations **service control policy (SCP)** can still deny those calls. Task-role Allow is not enough when an SCP has an **explicit deny**. Failures look like `AccessDeniedException` … `explicit deny in a service control policy`. Ask your org admin to allow the foundation-model ARNs you use (for example `arn:aws:bedrock:*::foundation-model/cohere.embed-v4:0` and your chat model IDs). Inference-profile IDs such as `global.cohere.embed-v4:0` are often authorized as the underlying foundation-model ARN in deny messages—allow both forms if your SCP is resource-scoped.
6. **Chat stream stalls are separate from SCP denies.** Errors like `Bedrock Converse stream timed out … without receiving a chunk` mean the Converse stream opened but no chunk arrived in time. Correlate CloudTrail `ConverseStream` `requestID` with completion events; do not treat this as a missing IAM Allow on the task role.

## Required props

- `modelProvider`: model endpoint configuration — OpenAI-compatible HTTP (`openai-like`, default) or Amazon Bedrock via native SDK (`kind: "bedrock"`). See [Model provider](#model-provider) above.
- `decisionModel`: the decision model of the knowledge plane. Required with a `bedrock` `modelProvider` or a `baseUrl` that is not on `openrouter.ai`. See [Decision model](#decision-model-knowledge-plane) above.
- `customDomain`: `domainName` sets the public URL to `https://<domainName>`, with an HTTPS listener on the ALB and an HTTP -> HTTPS redirect. Give `hostedZone`, `certificate`, or both:
  - with `hostedZone`: Route53 ALB alias records, and the SES DKIM records when the email domain is in the zone;
  - without `certificate`: an ACM certificate for the domain, DNS validated in `hostedZone`;
  - without `hostedZone`: the output `DnsRecords` (see [An existing setup](#an-existing-setup-vpc-certificate-external-dns)).



## Optional props

- `connectorSecrets`: deployment-wide connector settings for GitHub, Atlassian, Slack, Linear, Notion, and PagerDuty. Omit for first boot if connectors are not configured yet. With your own GitHub App, set `githubAppSlug` (the last part of `https://github.com/apps/<slug>`, a plain string): else the install links open the app of hosted ctxpipe. Linear uses `linearClientId`, `linearClientSecret`, optional `linearRedirectUri`, and `linearWebhookSecret`; Notion uses `notionClientId`, `notionClientSecret`, and `notionWebhookSecret`; Slack uses `slackClientId`, `slackClientSecret`, and `slackSigningSecret`; PagerDuty uses `pagerdutyClientId`, `pagerdutyClientSecret`, and optional `pagerdutyRedirectUri` (no shared webhook secret).
- `network`, `email`, `loadBalancer`: see [An existing setup](#an-existing-setup-vpc-certificate-external-dns).
- `size`: deployment capacity profile (`small`, `medium`, `large`). Defaults to `small` when omitted.
- `otel`: optional OTLP export to your collector. Omit it and the tasks get no `OTEL_*` environment. The construct does not deploy a collector or ClickStack.
- `agentPoolSize`: the number of started agent tasks that wait for a session, from 0 to 10 (default 1). See [Agent sandboxes](#agent-sandboxes).
- `agentVaultNetworkAllowlist`: the private addresses that Agent Vault may connect to, for a private git server. See [Private git servers](#private-git-servers).

## Agent sandboxes

Each Workspace chat conversation and each ingestion shard runs its agent in an ECS task of its own. The task is a [Nitro isolated sandbox](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws-operations#agent-sandboxes) on ECS Managed Instances: it has its own kernel, and it shares memory with no other task.

| | Each `size` |
| --- | --- |
| Instance | `m8g.large` (2 vCPU, 8 GiB), which holds 2 agent tasks |
| Agent task | 1 vCPU, 2 GiB |
| At rest | One instance, because one started task waits for the next session (`agentPoolSize`) |
| At the peak | 10 agent tasks on 5 instances; ingestion uses at most 8 of the tasks |
| ~Cost/month at rest (us-east-1) | ~$80 for the instance with its 80 GiB volume, and ~$14 for Agent Vault |

An added instance costs about $0.10 an hour. ECS starts it when more sessions run, and stops it when no session uses it. The peak needs 10 vCPUs of the EC2 quota "Running On-Demand Standard instances", in addition to the ClickHouse host.

`agentPoolSize` sets the number of started tasks that wait for a session (default 1). With `agentPoolSize: 0`, no instance runs at rest, and each session first waits for an instance and a task (about 46 s, an estimate). A larger pool keeps more instances on: each one holds 2 tasks.

ctxpipe tested the sandboxes in `us-east-1` and `us-west-2`. AWS decides which other Regions have Nitro isolated sandboxes. The Availability Zone of the first private subnet must offer `m8g.large` (for example, `us-east-1e` does not).

What the construct sets up:

- An ECS cluster and a Managed Instances capacity provider for the agent tasks only. ECS starts, patches and replaces the instances. You cannot open a shell on them.
- An agent task with no task role, no secret, no volume and no log group. Thus nothing in a session has AWS rights. ECS pulls the image `ghcr.io/ctxpipe-ai/chat-sandbox-nitro` at the release tag of the service images.
- A pool of started tasks (`agentPoolSize`). A new session claims one, so most sessions do not wait for a start. No task serves a second session.
- A subnet for the agent tasks with no route to the internet. A sandbox reaches two things: the Agent Vault proxy (port 14322), and the config bucket through an S3 endpoint. It accepts no connection. With your VPC, set its range with `network.agentSubnetCidr`. A new VPC uses `10.0.80.0/23` for this subnet and the subnet of Agent Vault.
- A private S3 bucket that holds the config of each task for a short time. Only the presigned URLs of the backend and the worker open it.
- Agent Vault: one Fargate task (0.25 vCPU, 2 GiB) in a private subnet of its own, at `agent-vault.ctxpipe.local`, at a fixed version and digest (`infisical/agent-vault`). It adds the GitHub token and the backend credentials to the requests of each sandbox, so a sandbox holds none of them. Only the backend and the worker reach its API (port 14321). It keeps no data, and its owner password is a generated secret in Secrets Manager.
- Settings for the backend and the worker: `SANDBOX_PROVIDER=nitro`, `CTXPIPE_SELF_HOST=true`, the `AGENT_SANDBOX_*` names, `AGENT_VAULT_ADDR`, `AGENT_VAULT_SANDBOX_PROXY_HOST`, `SANDBOX_CALLBACK_DNS_SUFFIX`, and the `AGENT_VAULT_OWNER_PASSWORD` secret.

An agent reaches only the hosts that ctxpipe allows: GitHub (with a connection), the model proxy and its tools. It cannot install packages or call other sites. On Docker Compose, a chat agent can. Chat has two more limits for a Workspace with no GitHub connection: see [What an agent can reach](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws-operations#what-an-agent-can-reach). A session stops after 5 minutes without use, and the next message starts a new one from the git branch of the conversation. A session runs for at most 8 hours.

When ECS replaces the Agent Vault task, each chat turn and ingestion step that runs at that moment fails; run it again.

### Private git servers

Ingestion can read a plain git repository on a git server inside your network. The sandbox fetches it through Agent Vault, which connects only to the private addresses in its allowlist. By default, that list holds only the private subnets of the stack. Add the single host address of your git server. Never add a whole subnet:

```ts
new CtxPipe(stack, "CtxPipe", {
  // ...customDomain, modelProvider
  agentVaultNetworkAllowlist: ["10.20.0.15/32"],
});
```

Each entry must be an IPv4 address or CIDR. Synth rejects an entry with a cloud metadata or link-local address, and an entry that overlaps the Agent Vault subnet. The first private subnet must have a route to that address (for example VPC peering or a transit gateway). The git server must accept connections from the Agent Vault subnet, which is the second half of `network.agentSubnetCidr`. Agent Vault connects to each TCP port of an entry, and to public git servers only on ports 80 and 443. A change to the list replaces the Agent Vault task.

## Knowledge store

`CtxPipe` always deploys ClickHouse 26.10 for the knowledge store (ADR-066). ClickHouse holds all knowledge content. From 4.0.0 there is no Neptune and no other knowledge store. After a deploy, the worker indexes each Workspace in ClickHouse. Until the index of a Workspace is complete, its knowledge tools give `workspace_not_ready`. The knowledge store needs model settings that can serve it: a `decisionModel`, or an `openai-like` `modelProvider` on OpenRouter. With other settings, `cdk synth` fails and names the props to change.

- One Graviton EC2 host in an Auto Scaling group of one, in the first private subnet. ClickHouse runs in Docker on the host network, from the same pinned image as Docker Compose.
- An encrypted gp3 EBS volume for the new parts and the cache of the old parts. The host attaches it when it boots, so a replacement host keeps the data. A stack delete keeps a snapshot.
- The volume `cold` is an S3 bucket of the stack (private, encrypted, retained) behind a cache disk on the volume, with `boundary_alignment` 131072. The instance role reaches only the bucket prefix `clickhouse/`.
- The memory limits of the hosted node: the server may use at most 70% of the host's memory, and the caches are smaller than the ClickHouse defaults, so that ClickHouse refuses a query before the kernel stops the server.
- A new, empty data volume makes migrate run again. This happens, for example, when a change of the private subnets moves the first one to another Availability Zone. Migrate then makes the tables and the users on the new volume.
- Only the backend, the worker, and the migrate task reach port 8123, at `clickhouse.ctxpipe.local` (Cloud Map, registered by the host). No public listener, no SSH key.
- Three generated passwords in Secrets Manager. Migrate gets the admin `CLICKHOUSE_URL`, `CLICKHOUSE_READER_PASSWORD`, and `CLICKHOUSE_WRITER_PASSWORD`, and makes the users. The backend gets the `ctxpipe_reader` URL, and the worker the `ctxpipe_writer` URL.
- Logs go to CloudWatch Logs (14 days). The stack output `KnowledgeStoreAutoScalingGroupName` names the group for a Session Manager shell.
- The VPC has an S3 gateway endpoint, so the cold parts do not go through the NAT gateway.
- Two CloudWatch alarms. They have no actions; subscribe them with `ctxPipe.knowledgeStoreAlarms`.
  - The host failed its EC2 status checks. The host has detailed monitoring, so that EC2 publishes the status checks by Auto Scaling group.
  - A ClickHouse mutation is pending for an hour or more (ADR-066). Each minute, the host publishes the age of the oldest pending mutation as `ctxpipe/KnowledgeStore` `MutationsPendingOldestSeconds`, by `VolumeId`. The alarm description gives the steps.

| `size` | Instance | Data volume (gp3) | Cold cache |
| --- | --- | --- | --- |
| `small` (default) | `t4g.large` | 50 GiB | 10 GiB |
| `medium` | `r7g.large` | 100 GiB | 20 GiB |
| `large` | `r7g.xlarge` | 200 GiB | 40 GiB |

A move to a larger `size` replaces the host and makes the volume larger. EBS cannot make a volume smaller, so a move to a smaller `size` fails. See the [AWS deployment docs](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws-operations#knowledge-store) for cost and recovery.

## Observability

`otel.endpoint` is one OTLP/HTTP base URL. The construct trims it once and sets the per-signal variables the apps read: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is `${endpoint}/v1/traces`, and logs and metrics follow the same pattern. Migrate does not receive them. Export stays off when `otel` is omitted. A blank `endpoint` throws. `OTEL_SERVICE_NAME` is `backend`, `openworkflow`, `ui`, or `codesearch` on that task.

| Prop | Container env |
| --- | --- |
| `endpoint` | `OTEL_EXPORTER_OTLP_{TRACES,LOGS,METRICS}_ENDPOINT` (`/v1/traces`, `/v1/logs`, `/v1/metrics`) |
| `headers` | `OTEL_EXPORTER_OTLP_HEADERS` (Secrets Manager, only when export is on) |
| `resourceAttributes` | `OTEL_RESOURCE_ATTRIBUTES` |

```ts
new CtxPipe(stack, "CtxPipe", {
  // ...customDomain, modelProvider
  otel: {
    endpoint: "https://otel.example.com",
    headers: cdk.SecretValue.unsafePlainText("Authorization=Bearer replace-me"),
    resourceAttributes: "deployment.environment=production",
  },
});
```

`endpoint` is one base URL for every signal. Browser telemetry and the env vars the apps read: [Configuration](https://docs.ctxpipe.ai/docs/self-hosting/configuration).



## Sizing profiles

`CtxPipe` is single-tenant by design and ships with three capacity presets:


| Size              | ECS task sizes (cpu/memory MiB)                                                                     | ECS desired count                               | Aurora writer   | Backup retention |
| ----------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------- | ---------------- |
| `small` (default) | backend `256/2048`, worker `512/2048`, ui `256/512`, codesearch `512/4096`, migrate `256/512`       | backend `1`, worker `1`, ui `1`, codesearch `1` | `db.t4g.medium` | 7 days           |
| `medium`          | backend `512/2048`, worker `1024/4096`, ui `256/512`, codesearch `1024/8192`, migrate `512/1024`    | backend `1`, worker `1`, ui `1`, codesearch `1` | `db.t4g.large`  | 7 days           |
| `large`           | backend `1024/2048`, worker `2048/4096`, ui `512/1024`, codesearch `2048/12288`, migrate `1024/2048` | backend `2`, worker `2`, ui `1`, codesearch `1` | `db.r6g.xlarge` | 14 days          |


Sizing guidance:

- Use `small` for pilots and cost-sensitive setups with moderate ingestion churn. Aurora uses burstable `db.t4g.medium`, the smallest AWS-supported class for Aurora PostgreSQL 16.x in most regions.
- Use `medium` when ingestion/reindex bursts are frequent and you want more headroom. Aurora moves to `db.t4g.large`.
- Use `large` for high-ingestion repositories with stricter latency requirements. Aurora uses memory-optimized `db.r6g.xlarge`.
- Keep codesearch at **one replica** on every size. Zoekt shards, git clone cache, and SCIP artifacts live on one process and one EFS volume; a second replica splits that state.
- Extra worker replicas on `large` help extract and connector jobs only. They do **not** raise ingest throughput unless codesearch memory (and the injected `OPENWORKFLOW_CONCURRENCY` / indexer caps) also grow. Each size injects per-worker concurrency so the cluster cannot stampede the single codesearch task (`small` 6, `medium` 10, `large` 8×2 workers with index pipelines capped at 2).
- Backend and worker memory come from the hosted service with the knowledge plane: the backend reached about 1.2 GiB in a peak of Workspace chat model calls, and a worker task with two workflows about 1.8 GiB.
- Codesearch memory is sized for **ingest peaks** (Zoekt/SCIP), not idle RSS. Fargate cannot grow a running task; `small` is 4 GiB, `medium` 8 GiB, `large` 12 GiB.

Networking note:

- All size presets keep private ECS services with NAT egress. Outbound integrations (model providers, GitHub, Atlassian) require internet access from private subnets.



## What `CtxPipe` provisions

- VPC with public + private subnets, NAT egress, and an S3 gateway endpoint (only without `network`).
- ECS cluster and Fargate services for backend, worker, ui, and codesearch.
  - Service deployments use ECS deployment circuit breaker with automatic rollback.
- Deploy-time database migration as a one-off ECS Fargate task triggered by a CloudFormation custom resource before service deployment.
- Aurora PostgreSQL (private), EFS (codesearch `/data`).
- Secrets Manager secrets for database URL, model provider API key (openai-like only), and optional connectors.
- SES domain identity and DKIM records. The backend sends mail through the SES API with its task role (no IAM user).
- Public ALB routing to backend only (UI/codesearch remain internal-only).
- ECS Managed Instances for the agent sandboxes, with a subnet and an S3 bucket of their own, and one Agent Vault task (see [Agent sandboxes](#agent-sandboxes)).
- One EC2 ClickHouse host for the knowledge store, with an EBS volume and an S3 bucket (see [Knowledge store](#knowledge-store)).
- Outputs for app URL, key secret ARNs, and the knowledge store host group.
- No OpenTelemetry collector or ClickStack. Telemetry export is the optional `otel` prop.
- Backup defaults enabled for Aurora and EFS.

Runtime defaults injected by the construct include:

- `UI_PROXY_URL=http://ui.ctxpipe.local:3002`
- `CODESEARCH_URL=http://codesearch.ctxpipe.local:3001`
- `AUTH_SECRET` generated in Secrets Manager and injected into backend/worker/codesearch/migrate tasks
- An Ed25519 key pair for the codesearch tokens, generated once in Secrets Manager: `CODESEARCH_TOKEN_PRIVATE_KEY` for backend/worker, and only `CODESEARCH_TOKEN_PUBLIC_KEYS` for codesearch. The codesearch service updates before the backend and the worker.
- `DATABASE_URL` secret injected into backend/worker/codesearch tasks (rewritten to the `ctxpipe_app` role during migrate; you do not add a second connection string or `CtxPipe` prop)
- `CLICKHOUSE_URL` for backend (`ctxpipe_reader`), worker (`ctxpipe_writer`), and migrate (admin), each from its own Secrets Manager secret
- `EMAIL_TRANSPORT=ses` and `EMAIL_FROM_ADDRESS` for the backend
  - `EMAIL_FROM_ADDRESS` is `email.fromAddress`, else `ctxpipe-noreply@<email domain>`



## Deploy-time migrations

`CtxPipe` runs Postgres and ClickHouse migrations automatically during `cdk deploy` by executing an internal one-off ECS task before the long-running ECS services are deployed or updated.

- This migration step is part of the construct internals; consumers do not need to run `ecs run-task` manually.
- A failed migration fails the CloudFormation deployment, preventing partially-updated services.
- The migration custom-resource flow is bounded by Lambda/CloudFormation timing limits (up to 15 minutes per deployment operation). If your migrations can exceed that window, run heavy schema/data backfills outside this deploy-time hook (for example with a separate migration workflow).



## Image-tag coupling note

`@ctxpipe/aws-cdk` always uses one internal default GHCR tag for backend/worker/ui/codesearch/migrate task definitions. That tag is release-managed and stamped during CI to the same commit SHA used to publish `ghcr.io/ctxpipe-ai/*:<sha>` images on `main`.

This keeps the package and service images aligned by default with no extra config in `CtxPipeProps`.

## Upgrading an existing stack

Bump the construct, then redeploy. Do not retag ECS services to `:latest` by hand — the package pin is what keeps images, Fargate sizes, and migrations on the same release. For a new major version, see the [AWS CDK flow](https://docs.ctxpipe.ai/docs/self-hosting/upgrades#aws-cdk-flow). From 3.2.0, follow [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).

```bash
pnpm update @ctxpipe/aws-cdk
cdk synth
cdk deploy
```

That deploy:

- updates codesearch (and other) task CPU/memory from this package version’s size profiles
- rolls backend, worker, UI, codesearch, and migrate to the SHA stamped into this package
- runs Postgres migrations (including new enum values) before ECS services update
- creates the `ctxpipe_app` LOGIN role (no `BYPASSRLS`) during the migrate task if it is missing, then rewrites the runtime `DATABASE_URL` secret to that role. Do not run `psql`, add `CtxPipe` props, or put a second connection string in your CDK app. Image-tag-only rolls without a construct bump do not create the role.
- creates the `ctxpipe_console` LOGIN role (no password, `rds_iam`) for an operator console, its schemas `console` and `console_read`, and the row-level security on `openworkflow.workflow_runs` that limits it to `admin.*` jobs. With no console, the role is not used.
- adds the agent sandboxes and Agent Vault on the first upgrade that includes them (new resources only; nothing that holds data is replaced).
- adds the ClickHouse knowledge store on the first upgrade that includes it (new resources only). The deploy waits until ClickHouse answers; then migrate makes its tables and the two users, before the services roll.
- runs codesearch as root on the first upgrade with the code indexer sandbox. CloudFormation replaces the codesearch EFS access point (it has no fixed POSIX user now); the file system and its data stay. From this version, each deploy stops the old codesearch task before it starts the new one, so code search and indexing are down for a short time at each deploy.
- moves the codesearch data to the new, empty EFS root `/codesearch-v3` on the first upgrade with scope folders that a job cannot derive. CloudFormation replaces the codesearch access point. Codesearch then clones and indexes each repository again; until then, the code search of a repository is empty. The codesearch container keeps only the capabilities SETUID, SETGID, CHOWN, FOWNER, KILL and SETPCAP. After the codesearch service is stable, a task empties the old folder `/codesearch` on the same file system. The task starts after each other resource of the stack, so no rollback follows it, and a rollback that deletes it stops the task. The deploy waits up to 45 minutes for it; the task then goes on after the deploy. The codesearch task gets a new IAM role, and only that role and the removal task can mount the file system. See [Upgrades](https://docs.ctxpipe.ai/docs/self-hosting/upgrades#new-codesearch-data-location).

### Bedrock model defaults in 4.0.0

In 4.0.0, the Bedrock defaults change to models that a new AWS account can call. A stack that sets a model keeps it. A US or EU stack that does not set `models.embedding` or `models.vision` gets these changes:

- The embedding model of the model proxy (`/v1/embeddings`) moves from `cohere.embed-v4:0` to the profile of the geography (`us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0`). The profile can process the text in another region of the same geography. To keep the text in the region, set `models.embedding: "cohere.embed-v4:0"`. If an SCP allows only some model ARNs, allow the profile too.
- The image model of the knowledge plane moves from GPT-6.1 Terra to Nova 2 Lite (`us.amazon.nova-2-lite-v1:0` or `eu.amazon.nova-2-lite-v1:0`). The image model is part of the projection version, so the deploy rebuilds each Workspace once and reads each image again. To keep GPT-6.1 Terra, set `models.vision: "us.openai.gpt-6.1-terra"` (or `eu.`).

Enable the new models in the Amazon Bedrock console before you deploy.

### Aurora PostgreSQL minor version

The construct pins Aurora PostgreSQL 16.13. This is the version for new clusters. It is also the target when CloudFormation upgrades an existing cluster in place. It does not replace the cluster. The pin does not stop automatic minor version upgrades. Those stay on, so AWS can move a cluster to a newer 16.x minor.

CloudFormation cannot move a cluster to a lower minor version. If your cluster is on 16.14 or later, the deploy fails with `Cannot upgrade aurora-postgresql from 16.x to 16.13` and rolls back. Nothing changes. This can happen after an automatic minor upgrade. You do not need to change anything by hand.

Before your first deploy of this version, read the cluster version:

```bash
aws rds describe-db-clusters \
  --query "DBClusters[?Engine=='aurora-postgresql'].[DBClusterIdentifier,EngineVersion]" \
  --output table
```

If the version is 16.13 or lower, deploy as usual. If it is higher, set that version on the cluster in your CDK app, then deploy:

```ts
import * as rds from "aws-cdk-lib/aws-rds";

const ctxpipe = new CtxPipe(stack, "CtxPipe", { /* ... */ });
const cluster = ctxpipe.node.findChild("DataPlane").node.findChild("Database")
  .node.defaultChild as rds.CfnDBCluster;
cluster.engineVersion = "16.15"; // the EngineVersion that `aws rds describe-db-clusters` shows
```


## Environment checklist



### Customer-supplied (required)

- `AUTH_BASE_URL` (derived from `customDomain.domainName`; the UI task instead calls the backend on `http://backend.ctxpipe.local:3000` and gets the app URL in `AUTH_ALLOWED_ORIGINS`)
- Model provider settings from `modelProvider`:
  - **openai-like**: `MODEL_PROVIDER_URL`, `MODEL_PROVIDER_API_KEY`, tier names (`MODEL_FAST_NAME`, etc.), and `MODEL_PROVIDER_ALLOWLIST` from `providerAllowlist`
  - **bedrock**: `MODEL_PROVIDER=bedrock`, tier names, and `MODEL_BEDROCK_AWS_REGION` — no `MODEL_PROVIDER_URL` or `MODEL_PROVIDER_API_KEY`



### CDK-generated defaults

- `AUTH_SECRET` (Secrets Manager generated value)
- `DATABASE_URL` (Secrets Manager + Aurora endpoint; runtime value is `ctxpipe_app`, migrate keeps the Aurora master)
- `UI_PROXY_URL` and `CODESEARCH_URL` (internal service DNS)
- `EMAIL_TRANSPORT=ses` and `EMAIL_FROM_ADDRESS` (the SES API with the task role of the backend)
- `CLICKHOUSE_URL` for the backend (`ctxpipe_reader`), the worker (`ctxpipe_writer`), and migrate (admin), and `CLICKHOUSE_READER_PASSWORD` and `CLICKHOUSE_WRITER_PASSWORD` for migrate
- `SANDBOX_PROVIDER`, `CTXPIPE_SELF_HOST`, and `AGENT_SANDBOX_*` (agent sandboxes)
- `AGENT_VAULT_ADDR`, `AGENT_VAULT_OWNER_PASSWORD`, `AGENT_VAULT_SANDBOX_PROXY_HOST`, and `SANDBOX_CALLBACK_DNS_SUFFIX` (Agent Vault)
- `OPENWORKFLOW_CONCURRENCY`, `CODESEARCH_INDEXER_CONCURRENCY`, and `CODESEARCH_INDEX_PIPELINE_CONCURRENCY` (from `size`)
- `DECISION_MODEL_PROVIDER`, `DECISION_MODEL_NAME`, `DECISION_MODEL_URL`, and `DECISION_MODEL_API_KEY` (from `decisionModel`)

### Optional second deploy (connector onboarding)

- `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
- `ATLASSIAN_CLIENT_ID`, `ATLASSIAN_CLIENT_SECRET`
- `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`
- `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`
- `LINEAR_REDIRECT_URI` (optional; defaults to the public app callback)
- `LINEAR_WEBHOOK_SECRET`
- `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_WEBHOOK_SECRET`
- `PAGERDUTY_CLIENT_ID`, `PAGERDUTY_CLIENT_SECRET`
- `PAGERDUTY_REDIRECT_URI` (optional; defaults to the public app callback)

