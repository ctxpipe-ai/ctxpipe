import { createPrivateKey } from "node:crypto"

import { z } from "zod"

import {
  decisionModelShape,
  modelNameShape,
} from "../retrieval/services/modelTierSpecs.js"
import { allowlistSettingsProblem } from "../retrieval/services/openRouterProvider.js"

function isEd25519PrivateKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === "ed25519"
  } catch {
    return false
  }
}

/**
 * `AGENT_VAULT_SANDBOX_PROXY_HOST`: the host that sandboxes connect to for
 * Agent Vault's proxy, when it is not the host of `AGENT_VAULT_ADDR`. A DNS
 * host name or an IPv4 address: no scheme, no port, no path. A blank value
 * is unset. Hosted ctxpipe sets it to the name of the Agent Vault endpoint in
 * the subnet of the agent tasks, and the AWS CDK package sets it to the Cloud
 * Map name of Agent Vault. Docker self-host leaves it unset.
 */
export const sandboxProxyHostSchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z
    .string()
    .trim()
    .regex(
      /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i,
      "AGENT_VAULT_SANDBOX_PROXY_HOST must be a host name, with no scheme, port, or path",
    )
    .optional(),
)

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "production", "test"])
      .default("development"),
    PORT: z.coerce.number().default(3000),
    /**
     * The address that the server listens on. The OrgBench stack sets
     * 127.0.0.1 (evals/bench/stack.sh); the default is each interface.
     */
    LISTEN_HOST: z.string().min(1).default("0.0.0.0"),
    DATABASE_URL: z.string().url(),
    CODESEARCH_URL: z.string().url().optional(),
    UI_PROXY_URL: z.string().url().default("http://localhost:3002"),
    AUTH_SECRET: z
      .string()
      .min(32, "AUTH_SECRET must be at least 32 characters"),
    AUTH_BASE_URL: z.string().url().default("https://localhost:3000"),
    AUTH_ISSUER: z.string().min(1).optional(),
    OPENAI_APPS_CHALLENGE: z.string().optional(),
    AUTH_ALLOWED_ORIGINS: z.string().optional(),
    /** Better Auth dashboard (`dash()`). Unset: the plugin is off and nothing is sent to dash.better-auth.com. */
    BETTER_AUTH_API_KEY: z.string().min(1).optional(),
    AUTH_TOKEN_AUDIENCE_CODESEARCH: z.string().min(1).optional(),
    /**
     * The Ed25519 private key (PKCS8 PEM) that signs the codesearch tokens.
     * codesearch holds only its public key. Without it, the backend signs
     * HS256 with AUTH_SECRET (release 1 of the move to public keys).
     */
    CODESEARCH_TOKEN_PRIVATE_KEY: z
      .string()
      .transform((value) => value.replaceAll("\\n", "\n"))
      .refine(isEd25519PrivateKey, {
        message:
          "CODESEARCH_TOKEN_PRIVATE_KEY must be an Ed25519 private key (PKCS8 PEM)",
      })
      .optional(),
    /** Optional 32-byte AES key as 64 hex chars. When unset, derived from AUTH_SECRET. */
    CONNECTION_SECRETS_ENCRYPTION_KEY: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z
        .string()
        .regex(/^[0-9a-fA-F]{64}$/)
        .optional(),
    ),
    GITHUB_CLIENT_ID: z.string().min(1).optional(),
    GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
    /**
     * When a forwarder serves the GitHub pages of the deployment's App and
     * its OAuth callback (both or neither): the base URL in place of
     * `https://github.com` for the authorize page and the App's install page,
     * and the redirect URI. Unset: `https://github.com` and
     * `${AUTH_BASE_URL}/.auth/api/v1/auth/callback/github`.
     */
    GITHUB_WEB_URL: z.string().url().optional(),
    GITHUB_REDIRECT_URI: z.string().url().optional(),
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
    MICROSOFT_CLIENT_ID: z.string().min(1).optional(),
    MICROSOFT_CLIENT_SECRET: z.string().min(1).optional(),
    ATLASSIAN_CLIENT_ID: z.string().min(1).optional(),
    ATLASSIAN_CLIENT_SECRET: z.string().min(1).optional(),
    LINEAR_CLIENT_ID: z.string().min(1).optional(),
    LINEAR_CLIENT_SECRET: z.string().min(1).optional(),
    LINEAR_REDIRECT_URI: z.string().url().optional(),
    LINEAR_WEBHOOK_SECRET: z.string().min(1).optional(),
    NOTION_CLIENT_ID: z.string().min(1).optional(),
    NOTION_CLIENT_SECRET: z.string().min(1).optional(),
    NOTION_REDIRECT_URI: z.string().url().optional(),
    PAGERDUTY_CLIENT_ID: z.string().min(1).optional(),
    PAGERDUTY_CLIENT_SECRET: z.string().min(1).optional(),
    PAGERDUTY_REDIRECT_URI: z.string().url().optional(),
    /**
     * The Google app of the Google Drive connector (ADR-086). It is not the
     * app of the Google sign-in. All three must be set.
     */
    GOOGLE_DRIVE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_DRIVE_CLIENT_SECRET: z.string().min(1).optional(),
    GOOGLE_DRIVE_PICKER_API_KEY: z.string().min(1).optional(),
    /**
     * The Microsoft Entra app of the connectors that read Microsoft products
     * (ADR-089). The tenant id is optional: with it, only accounts of that
     * tenant can connect. Without it, accounts of each tenant can.
     */
    MICROSOFT_ENTRA_CLIENT_ID: z.string().min(1).optional(),
    MICROSOFT_ENTRA_CLIENT_SECRET: z.string().min(1).optional(),
    MICROSOFT_ENTRA_TENANT_ID: z.guid().toLowerCase().optional(),
    /**
     * The tenant that has the Azure Bot of the Microsoft Teams connector
     * (ADR-091). The bot uses the Entra app above. Without this id, Teams is
     * not configured.
     */
    MICROSOFT_TEAMS_BOT_TENANT_ID: z.guid().toLowerCase().optional(),
    /** HMAC signing secret for the deployment's single Notion webhook subscription (Notion "verification token"). Set from the Notion developer UI after the first delivery. */
    NOTION_WEBHOOK_SECRET: z.string().min(1).optional(),
    /** Optional fallback when a forge `connections.config` row has no `confluenceForgeInstallUrl` (capabilities / Install step). */
    CONFLUENCE_FORGE_INSTALL_URL: z.string().url().optional(),

    /** Slack app OAuth (deployment-owned; multi-workspace installs). */
    SLACK_CLIENT_ID: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().min(1).optional(),
    ),
    SLACK_CLIENT_SECRET: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().min(1).optional(),
    ),
    /** Signing secret for Events API request verification. */
    SLACK_SIGNING_SECRET: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().min(1).optional(),
    ),
    /** Optional override; defaults to `{AUTH_BASE_URL}/api/v1/connectors/slack/oauth/callback`. */
    SLACK_REDIRECT_URI: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().url().optional(),
    ),

    // Email: SMTP (the default), or the SES v2 API with the AWS credentials
    // of the process (for example an ECS task role) and its AWS_REGION.
    EMAIL_TRANSPORT: z.enum(["smtp", "ses"]).default("smtp"),
    SMTP_CONNECTION_URL: z.string().url().optional(),
    EMAIL_FROM_ADDRESS: z.string().email().optional(),

    /**
     * The CRM intake of the ctxpipe team (CTX-1630,
     * `src/domain/crm-intake.ts`). Only hosted production sets these: with
     * `CRM_INTAKE_URL`, the backend records each sign-up in an outbox; with
     * the Cloudflare Access service token too, the worker sends the outbox.
     * A deployment other than `production` ignores them.
     */
    CRM_INTAKE_URL: z.string().url().startsWith("https://").optional(),
    CRM_INTAKE_ACCESS_CLIENT_ID: z.string().min(1).optional(),
    CRM_INTAKE_ACCESS_CLIENT_SECRET: z.string().min(1).optional(),
    /**
     * The early-access gate (CTX-1989, `src/auth/early-access.ts`): the
     * Ed25519 public keys that sign the CRM's invite links, each one base64
     * SPKI DER, separated by commas. When it is set, a new account needs a
     * valid invite or a pending organization invitation, and each user can
     * create one organization. Only hosted production sets it.
     */
    EARLY_ACCESS_INVITE_PUBLIC_KEYS: z.string().min(1).optional(),

    /**
     * The ClickHouse server of the knowledge content (ADR-066), as
     * `http[s]://user:password@host:8123/database`. URL-encode special
     * characters in the password. Required for self-host. Optional here until
     * the hosted node exists: `KnowledgeStore` and the ClickHouse migrations
     * need it.
     */
    CLICKHOUSE_URL: z.string().url().optional(),

    /** Reachable local-interface hostname/IP used for sandbox callbacks. */
    SANDBOX_CALLBACK_HOST: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().min(1).optional(),
    ),

    /** See {@link sandboxProxyHostSchema}. */
    AGENT_VAULT_SANDBOX_PROXY_HOST: sandboxProxyHostSchema,

    /** Prebuilt image in the selected Docker daemon; resolved to an immutable ID. */
    SANDBOX_CHAT_IMAGE: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().min(1).optional(),
    ),

    // LLM and embeddings (OpenRouter, OpenAI, Vertex, Bedrock, Ollama, etc.)
    MODEL_PROVIDER: z
      .enum(["openai-like", "openrouter", "azure", "bedrock"])
      .optional(),
    MODEL_PROVIDER_API_KEY: z.string().min(1).optional(),
    MODEL_PROVIDER_URL: z.string().url().optional(),
    MODEL_FAST_NAME: z.string().optional(),
    MODEL_MEDIUM_NAME: z.string().optional(),
    MODEL_HIGH_NAME: z.string().optional(),
    MODEL_EMBEDDING_NAME: z.string().optional(),
    // Validated here, so that a value of only spaces stops the backend at
    // start. The default comes from the model provider (`imageTextModel`).
    MODEL_VISION_NAME: modelNameShape.MODEL_VISION_NAME,
    // The OpenRouter providers that a model call can go to (ADR-070). The
    // check below stops the backend at start on a bad value.
    MODEL_PROVIDER_ALLOWLIST: z.string().optional(),
    /** When unset, Bedrock IAM SigV4 resolves region from MODEL_PROVIDER_URL, AWS_REGION, or AWS_DEFAULT_REGION */
    MODEL_BEDROCK_AWS_REGION: z.string().optional(),
    // The decision model of the knowledge plane. A value of the wrong form
    // stops the backend at start. A missing key shows at the first decision
    // call, as a `config` JevError.
    ...decisionModelShape,

    // OpenTelemetry (traces, logs, metrics)
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().url().optional(),
    OTEL_EXPORTER_OTLP_HEADERS: z.string().min(1).optional(),
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: z.string().url().optional(),
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: z.string().url().optional(),
    OTEL_SERVICE_NAME: z.string().min(1).optional(),
    // ctxpipe github app
    GITHUB_APP_ID: z.string().min(1).optional(),
    /** Full PEM content (multiline). Prefer over GITHUB_PRIVATE_KEY_PATH for Railway etc. */
    GITHUB_PRIVATE_KEY: z.string().min(1).optional(),
    GITHUB_WEBHOOK_SECRET: z.string().min(1).optional(),
    /** Public GitHub App slug for install links (e.g. `ctxpipe-agent`). When unset but app id/key are set, defaults to `ctxpipe-agent` in bootstrap URLs only. */
    GITHUB_APP_SLUG: z.string().min(1).optional(),
  })
  .refine(
    (env) =>
      (env.GITHUB_WEB_URL === undefined) ===
      (env.GITHUB_REDIRECT_URI === undefined),
    {
      message: "Set both GITHUB_WEB_URL and GITHUB_REDIRECT_URI, or neither",
      path: ["GITHUB_REDIRECT_URI"],
    },
  )
  .superRefine((env, ctx) => {
    const problem = allowlistSettingsProblem(env)
    if (problem)
      ctx.addIssue({
        code: "custom",
        message: problem,
        path: ["MODEL_PROVIDER_ALLOWLIST"],
      })
  })

export type Env = z.infer<typeof envSchema>

/**
 * Parse and validate environment variables. Use in the Bun/Node entrypoint.
 * Railway variable "clear" sends empty string — treat as unset for optional keys.
 */
export function parseEnv(env: Record<string, string | undefined>): Env {
  const cleaned: Record<string, string | undefined> = { ...env }
  for (const key of Object.keys(cleaned)) {
    if (cleaned[key] === "") delete cleaned[key]
  }
  return envSchema.parse(cleaned)
}
