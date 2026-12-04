import { createPublicKey } from "node:crypto"

import { z } from "zod"

/**
 * The PEM blocks of `CODESEARCH_TOKEN_PUBLIC_KEYS`. A one-line value (a
 * Compose `.env` file) can write each line break as `\n`.
 */
export function publicKeyPems(value: string): string[] {
  return (
    value
      .replaceAll("\\n", "\n")
      .match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g) ??
    []
  )
}

function areEd25519PublicKeys(value: string): boolean {
  const pems = publicKeyPems(value)
  try {
    return (
      pems.length > 0 &&
      pems.every((pem) => createPublicKey(pem).asymmetricKeyType === "ed25519")
    )
  } catch {
    return false
  }
}

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string().url().optional(),
  /**
   * The HS256 key of the old backend tokens. Release 1 of the move to
   * public keys still accepts them; release 2 removes this variable.
   */
  AUTH_SECRET: z
    .string()
    .min(32, "AUTH_SECRET must be at least 32 characters")
    .optional(),
  /**
   * The Ed25519 public keys (SPKI PEM, one or more) that verify the backend
   * tokens. The `kid` of a token is the RFC 7638 thumbprint of its key, so a
   * new key needs no code change.
   */
  CODESEARCH_TOKEN_PUBLIC_KEYS: z
    .string()
    .refine(areEd25519PublicKeys, {
      message:
        "CODESEARCH_TOKEN_PUBLIC_KEYS must hold one or more Ed25519 public keys (SPKI PEM)",
    })
    .optional(),
  AUTH_ISSUER: z.string().min(1).optional(),
  AUTH_TOKEN_AUDIENCE_CODESEARCH: z.string().min(1).optional(),

  // Logs URL is the one parseEnv reads. Traces, metrics, and headers stay on
  // process.env for the OpenTelemetry SDK and evlog's OTLP drain.
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: z.string().url().optional(),
})

const envWithKeysSchema = envSchema.refine(
  (env) => env.CODESEARCH_TOKEN_PUBLIC_KEYS || env.AUTH_SECRET,
  {
    message: "Set CODESEARCH_TOKEN_PUBLIC_KEYS to verify the backend tokens",
    path: ["CODESEARCH_TOKEN_PUBLIC_KEYS"],
  },
)

export type Env = z.infer<typeof envSchema>

/**
 * Parse and validate environment variables.
 * Railway variable "clear" sends empty string — treat as unset for optional keys.
 */
export function parseEnv(env: Record<string, string | undefined>): Env {
  const cleaned: Record<string, string | undefined> = { ...env }
  for (const key of Object.keys(cleaned)) {
    if (cleaned[key] === "") delete cleaned[key]
  }
  return envWithKeysSchema.parse(cleaned)
}
