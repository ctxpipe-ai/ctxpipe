// `ctxpipe.aws.json`: the one settings file of the CDK app that
// `ctxpipe aws init` writes (ADR-076 decision 2.1). The other `aws` commands,
// the release test and the eval read it. It holds no secret.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const appConfigFile = "ctxpipe.aws.json"

export const sizes = ["small", "medium", "large"] as const

/** An AWS profile name. Fix commands put it in a shell command, so it holds no shell character. */
export const profileName = /^[A-Za-z0-9_.+@-]+$/
export type AppSize = (typeof sizes)[number]

export interface AwsAppConfig {
  stackName: string
  region: string
  /** The AWS profile; absent for the default credentials. */
  profile?: string
  domain: string
  adminEmail: string
  size: AppSize
  hostedZoneId: string
  hostedZoneName: string
}

/**
 * The props of `CtxPipe` that `bin/app.ts` gives for a config, without the
 * secret values. `deploymentNeeds(props, …)` takes them. Keep it the same as
 * the `CtxPipe` props in the template of `bin/app.ts`.
 */
interface AppProps {
  size: AppSize
  customDomain: { domainName: string; hostedZoneId: string }
  modelProvider: { kind: "bedrock" }
  decisionModel: { provider: "openrouter" }
}

export function propsOf(config: AwsAppConfig): AppProps {
  return {
    size: config.size,
    customDomain: {
      domainName: config.domain,
      hostedZoneId: config.hostedZoneId,
    },
    modelProvider: { kind: "bedrock" },
    decisionModel: { provider: "openrouter" },
  }
}

/** The Secrets Manager secret that holds the decision-model (OpenRouter) key. */
export function decisionKeySecretName(stackName: string): string {
  return `ctxpipe/${stackName}/decision-model-api-key`
}

/** Reads `ctxpipe.aws.json` of an app folder. Gives undefined when the file is not there; throws for a file that is not valid. */
export function readAppConfig(dir: string): AwsAppConfig | undefined {
  const path = join(dir, appConfigFile)
  if (!existsSync(path)) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${(err as Error).message}`)
  }
  return parseAppConfig(raw, path)
}

function parseAppConfig(raw: unknown, source: string): AwsAppConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${source} must hold a JSON object`)
  }
  const value = raw as Record<string, unknown>
  const text = (key: keyof AwsAppConfig): string => {
    const field = value[key]
    if (typeof field !== "string" || field.trim() === "") {
      throw new Error(`${source}: "${key}" must be a non-empty string`)
    }
    return field
  }
  const size = text("size")
  if (!(sizes as readonly string[]).includes(size)) {
    throw new Error(`${source}: "size" must be one of ${sizes.join(", ")}`)
  }
  const profile = value.profile
  if (
    profile !== undefined &&
    (typeof profile !== "string" || !profileName.test(profile))
  ) {
    throw new Error(
      `${source}: "profile" must be an AWS profile name: letters, digits and _ . + @ -`,
    )
  }
  return {
    stackName: text("stackName"),
    region: text("region"),
    ...(profile ? { profile } : {}),
    domain: text("domain"),
    adminEmail: text("adminEmail"),
    size: size as AppSize,
    hostedZoneId: text("hostedZoneId"),
    hostedZoneName: text("hostedZoneName"),
  }
}
