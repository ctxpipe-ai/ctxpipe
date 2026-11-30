import type * as cdk from "aws-cdk-lib"
import type * as ec2 from "aws-cdk-lib/aws-ec2"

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
   * (`MODEL_VISION_NAME`). Default: Amazon Nova 2 Lite through the inference
   * profile of the geography in a US or EU Region
   * (`us.amazon.nova-2-lite-v1:0`), else GPT-6.1 Terra through the
   * geographic inference profile of the Region. A stack with no concrete
   * Region sets no value, and the backend picks the model at start.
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
 * Set it to use another decision provider. Bedrock has no decision model,
 * so a `bedrock` install must set it.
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
   * Authoritative public hosted zone ID used for:
   * - ACM DNS validation records.
   * - ALB alias A/AAAA records.
   * - SES domain identity + DKIM records.
   *
   * This construct resolves hosted-zone details internally.
   */
  readonly hostedZoneId: string
}

export interface CtxPipeConnectorSecretsProps {
  readonly githubAppId?: cdk.SecretValue
  readonly githubPrivateKey?: cdk.SecretValue
  readonly githubWebhookSecret?: cdk.SecretValue
  readonly githubClientId?: cdk.SecretValue
  readonly githubClientSecret?: cdk.SecretValue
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
  /** The decision model of the knowledge plane (`DECISION_MODEL_*`). */
  readonly decisionModel?: CtxPipeDecisionModelProps
  readonly customDomain: CtxPipeCustomDomainProps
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
