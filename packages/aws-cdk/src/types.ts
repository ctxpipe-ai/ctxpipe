import type * as cdk from "aws-cdk-lib"
import type * as acm from "aws-cdk-lib/aws-certificatemanager"
import type * as ec2 from "aws-cdk-lib/aws-ec2"
import type * as route53 from "aws-cdk-lib/aws-route53"

export type CtxPipeSize = "small" | "medium" | "large"

/**
 * Per-tier model IDs. Omitted medium/high cascade: medium → fast, high → medium.
 */
export interface CtxPipeModelTiers {
  readonly fast: string
  readonly medium?: string
  readonly high?: string
  readonly embedding?: string
  /**
   * The model that reads the images of the knowledge plane
   * (`MODEL_VISION_NAME`). Omit it for GPT-6.1 Terra of the model provider.
   * On Bedrock, see `CtxPipeBedrockModelTiers.vision`.
   */
  readonly vision?: string
}

/**
 * Per-tier Bedrock model IDs. Each one is optional. The defaults are models
 * that a new AWS account can call. A blank value is the default.
 */
export interface CtxPipeBedrockModelTiers {
  /** Default: `openai.gpt-oss-120b-1:0`. */
  readonly fast?: string
  /** Default: `fast`. */
  readonly medium?: string
  /** Default: `medium`. */
  readonly high?: string
  /**
   * The embedding model of the model proxy (`MODEL_EMBEDDING_NAME`); Cohere
   * models only. Default: Cohere Embed v4 through the inference profile of
   * the geography in a US or EU Region (`us.cohere.embed-v4:0`,
   * `eu.cohere.embed-v4:0`), else `cohere.embed-v4:0`.
   */
  readonly embedding?: string
  /**
   * The model that reads the images of the knowledge plane
   * (`MODEL_VISION_NAME`). Omit it for the default of the backend: Amazon
   * Nova 2 Lite through the inference profile of the geography in a US or EU
   * Region (`us.amazon.nova-2-lite-v1:0`), else GPT-6.1 Terra through the
   * geographic inference profile of the Region.
   */
  readonly vision?: string
}

/**
 * OpenAI-compatible HTTP model provider (default when `kind` is omitted).
 */
export interface CtxPipeOpenAiLikeModelProviderProps {
  readonly kind?: "openai-like"
  /**
   * OpenAI-compatible API base URL.
   */
  readonly baseUrl: string
  /**
   * API key or bearer token for the model provider.
   */
  readonly apiKey: cdk.SecretValue
  /**
   * Tier model IDs (`fast` required; medium/high/embedding optional).
   */
  readonly models: CtxPipeModelTiers
  /**
   * The OpenRouter providers that each model call may go to
   * (`MODEL_PROVIDER_ALLOWLIST`): provider slugs of the OpenRouter provider
   * list, for example `["azure", "amazon-bedrock", "google-vertex",
   * "typesafe"]`. Only with a `baseUrl` on `openrouter.ai`. With the default
   * decision model (Jev), the list must hold `typesafe`, the provider of Jev.
   * Default: each provider.
   */
  readonly providerAllowlist?: readonly string[]
}

/**
 * Amazon Bedrock via native Runtime SDK (IAM task role).
 */
export interface CtxPipeBedrockModelProviderProps {
  readonly kind: "bedrock"
  /**
   * AWS region for Bedrock (defaults to stack region when omitted).
   */
  readonly region?: string
  /**
   * Tier model IDs. Omit them to use the defaults of
   * `CtxPipeBedrockModelTiers`.
   */
  readonly models?: CtxPipeBedrockModelTiers
}

/**
 * The decision model of the knowledge plane: the model that answers its
 * yes/no questions with a probability. Omit it to use Jev on OpenRouter
 * through an `openai-like` `modelProvider` with the OpenRouter base URL.
 * Set it to use another decision provider. Bedrock and another base URL
 * have no decision model, so such an install must set it: else synth fails.
 */
export interface CtxPipeDecisionModelProps {
  /** `openrouter` (Jev), `openai` (or a compatible server) or `gemini`. */
  readonly provider: "openrouter" | "openai" | "gemini"
  /** The API key of the decision provider. */
  readonly apiKey: cdk.SecretValue
  /** The decision model ID. Default: the default model of the provider. */
  readonly model?: string
  /** The base URL, for example of an OpenAI-compatible server. */
  readonly baseUrl?: string
}

export type CtxPipeModelProviderProps =
  | CtxPipeOpenAiLikeModelProviderProps
  | CtxPipeBedrockModelProviderProps

export interface CtxPipeCustomDomainProps {
  /**
   * Public DNS name served by the ALB over HTTPS.
   */
  readonly domainName: string
  /**
   * A public hosted zone that holds `domainName`. Import it with
   * `HostedZone.fromHostedZoneAttributes` or `HostedZone.fromLookup`: the
   * construct reads its `zoneName`. With a zone, the stack writes these
   * records in it:
   * - the ACM DNS validation record, when you set no `certificate`;
   * - the ALB alias A and AAAA records;
   * - the SES DKIM records, when the email domain is in the zone.
   *
   * Omit it when the DNS of the domain is not in Route 53 of the account.
   * Then set `certificate`. The stack output `DnsRecords` gives the records
   * for your DNS admin.
   */
  readonly hostedZone?: route53.IHostedZone
  /**
   * An issued ACM certificate in the Region of the stack that covers
   * `domainName`. Default: a new certificate, validated in `hostedZone`.
   * Required when you set no `hostedZone`.
   */
  readonly certificate?: acm.ICertificate
}

/** The network of the stack, when you have a VPC. Omit it for a new VPC. */
export interface CtxPipeNetworkProps {
  /**
   * The VPC of the stack. One ctxpipe stack fits in a VPC: the stack makes
   * the Cloud Map namespace `ctxpipe.local`, and a VPC can have only one
   * namespace of that name.
   */
  readonly vpc: ec2.IVpc
  /**
   * The subnets of the load balancer. Default: the public subnets of `vpc`.
   */
  readonly publicSubnets?: ec2.SubnetSelection
  /**
   * The subnets of the services, the database, EFS, the knowledge store and
   * the sandbox host. They need a route to the internet (for example a NAT
   * gateway): the services pull images and call the model provider. Agent
   * Vault on the sandbox host may connect to each address in them, so give
   * subnets that only ctxpipe uses. Each subnet needs its IPv4 CIDR
   * (`Vpc.fromLookup` gives it). Required while the sandbox host is on; with
   * `sandboxHost.enabled: false`, the default is the private subnets with
   * egress of `vpc`.
   */
  readonly privateSubnets?: ec2.SubnetSelection
}

/** The SES sender of the stack. */
export interface CtxPipeEmailProps {
  /**
   * The SES domain identity. Default: the name of `customDomain.hostedZone`,
   * else `customDomain.domainName`. The stack writes its DKIM records in the
   * hosted zone when the domain is in it, else it gives them in the output
   * `DnsRecords`.
   */
  readonly domain?: string
  /**
   * The sender address. It must be in `domain` or in a subdomain of it.
   * Default: `ctxpipe-noreply@<domain>`.
   */
  readonly fromAddress?: string
}

/** Who can reach the public load balancer. */
export interface CtxPipeLoadBalancerProps {
  /**
   * The IPv4 CIDRs that may connect on ports 80 and 443, for example the
   * ranges of a proxy in front of the stack. The load balancer has IPv4
   * addresses only. Default: all (`0.0.0.0/0`).
   */
  readonly allowedCidrs?: readonly string[]
  /**
   * The security group of the load balancer. You own its ingress rules: the
   * stack adds none. Give a group that only this load balancer uses: each
   * member of the group can connect to the task ports of the services. Do
   * not set it together with `allowedCidrs`.
   */
  readonly securityGroup?: ec2.ISecurityGroup
}

export interface CtxPipeConnectorSecretsProps {
  readonly githubAppId?: cdk.SecretValue
  readonly githubPrivateKey?: cdk.SecretValue
  readonly githubWebhookSecret?: cdk.SecretValue
  readonly githubClientId?: cdk.SecretValue
  readonly githubClientSecret?: cdk.SecretValue
  /**
   * The slug of your GitHub App (`GITHUB_APP_SLUG`): the last part of its
   * public page, `https://github.com/apps/<slug>`. The install links of
   * ctxpipe open this app. Not a secret: the backend gets it as a plain
   * variable. Default: `ctxpipe-agent`, the app of hosted ctxpipe, so set it
   * when you give your own app in `githubAppId`.
   */
  readonly githubAppSlug?: string
  readonly atlassianClientId?: cdk.SecretValue
  readonly atlassianClientSecret?: cdk.SecretValue
  readonly slackClientId?: cdk.SecretValue
  readonly slackClientSecret?: cdk.SecretValue
  readonly slackSigningSecret?: cdk.SecretValue
  readonly linearClientId?: cdk.SecretValue
  readonly linearClientSecret?: cdk.SecretValue
  readonly linearRedirectUri?: cdk.SecretValue
  readonly linearWebhookSecret?: cdk.SecretValue
  readonly notionClientId?: cdk.SecretValue
  readonly notionClientSecret?: cdk.SecretValue
  readonly notionWebhookSecret?: cdk.SecretValue
  readonly pagerdutyClientId?: cdk.SecretValue
  readonly pagerdutyClientSecret?: cdk.SecretValue
  readonly pagerdutyRedirectUri?: cdk.SecretValue
}

/**
 * Optional OTLP export. Omit to leave telemetry off.
 * The construct does not deploy a collector or ClickStack.
 *
 * One base URL covers traces, logs, and metrics. A different URL per signal
 * is not supported; point `endpoint` at a collector that fans out.
 */
export interface CtxPipeOtelProps {
  /**
   * OTLP/HTTP base URL, without a signal path and without a trailing slash.
   * The construct sets `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to
   * `${endpoint}/v1/traces`, and the same for logs and metrics.
   * A blank value throws. Omit `otel` to leave export off.
   */
  readonly endpoint: string
  /**
   * `OTEL_EXPORTER_OTLP_HEADERS`, for example `Authorization=Bearer xxx`.
   * Stored in Secrets Manager and injected into the app tasks when export is on.
   */
  readonly headers?: cdk.SecretValue
  /**
   * `OTEL_RESOURCE_ATTRIBUTES`, for example `deployment.environment=production`.
   * Set on the app tasks when export is on.
   */
  readonly resourceAttributes?: string
}

/**
 * Overrides for the EC2 Docker host that runs Workspace chat sandboxes.
 * The host is on by default. Set `enabled: false` to create no host. Chat
 * then stays off: it answers "sandbox unavailable" (503).
 */
export interface CtxPipeSandboxHostProps {
  /**
   * Create the host. Defaults to `true`. When `false`, the stack has no EC2
   * host and the services get no sandbox host settings, so Workspace chat
   * does not work. The other overrides are ignored.
   */
  readonly enabled?: boolean
  /**
   * Defaults by `size`: `t4g.medium` (small), `t4g.large` (medium),
   * `t4g.xlarge` (large). Memory is the limit (~0.3–0.5 GiB per active
   * sandbox). Must be a Graviton (arm64) type.
   */
  readonly instanceType?: ec2.InstanceType
  /**
   * gp3 volume for `/var/lib/docker`, in GiB. Holds images, running and
   * stopped sandboxes (kept up to 30 days). Defaults by `size`: 30, 50, 100.
   */
  readonly dockerVolumeSizeGiB?: number
  /**
   * More private addresses or CIDRs that Agent Vault on the host may dial,
   * added after the private subnets of the backend. Add the address of a
   * private git server here, so that ingestion can fetch a plain git source
   * from it. The host must also have a route to that network (for example
   * VPC peering or a transit gateway). Defaults to none. An IPv4 or IPv6
   * address or CIDR only. A cloud metadata or link-local address is refused.
   */
  readonly agentVaultNetworkAllowlist?: readonly string[]
}

export interface CtxPipeProps {
  /**
   * @deprecated Ignored since 4.0.0: only Neptune used it, and the stack has
   * no Neptune now. It stays optional, so that an app of 3.x compiles with
   * no edit. Remove it from your props when you like.
   */
  readonly orgSlug?: string
  readonly modelProvider: CtxPipeModelProviderProps
  /**
   * The decision model of the knowledge plane (`DECISION_MODEL_*`). Required
   * unless `modelProvider` is `openai-like` on OpenRouter.
   */
  readonly decisionModel?: CtxPipeDecisionModelProps
  readonly customDomain: CtxPipeCustomDomainProps
  /** A VPC that you have. Default: a new VPC. */
  readonly network?: CtxPipeNetworkProps
  /** The SES sender. */
  readonly email?: CtxPipeEmailProps
  /** Who can reach the load balancer. Default: all addresses. */
  readonly loadBalancer?: CtxPipeLoadBalancerProps
  readonly connectorSecrets?: CtxPipeConnectorSecretsProps
  /**
   * Optional OpenTelemetry export to the operator's OTLP endpoint.
   * Omit to export nothing.
   */
  readonly otel?: CtxPipeOtelProps
  /**
   * Capacity profile for single-tenant self-hosting.
   * Defaults to "small" when omitted.
   */
  readonly size?: CtxPipeSize
  /** The chat sandbox host: on by default; overrides and an off switch. */
  readonly sandboxHost?: CtxPipeSandboxHostProps
}
