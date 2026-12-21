// `ctxpipe.aws.json`: the one settings file of the CDK app that
// `ctxpipe aws init` writes (ADR-076 decision 2.1). The other `aws` commands,
// the release test and the eval read it. It holds no secret.

import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { isIPv4 } from "node:net"
import { join } from "node:path"

export const appConfigFile = "ctxpipe.aws.json"

export const sizes = ["small", "medium", "large"] as const
export type AppSize = (typeof sizes)[number]

/** The decision model providers of `@ctxpipe/aws-cdk` (`decisionModel.provider`). */
export const decisionProviders = ["openai", "gemini", "openrouter"] as const
export type DecisionProvider = (typeof decisionProviders)[number]

/**
 * The decision model of the knowledge plane, as the user chose it at init.
 * Bedrock has no decision model, so each app sets one. No provider is the
 * default (CTX-2079). The key is a secret, never in this file.
 */
export interface AppDecisionModel {
  provider: DecisionProvider
  /** The model ID; absent for the default model of the provider. */
  model?: string
  /** The base URL, for example of an OpenAI-compatible server. */
  baseUrl?: string
  /**
   * The key source: the name or ARN of the Secrets Manager secret that holds
   * the key. Init writes `--decision-key-secret`, else
   * `decisionKeySecretName` of the provider and the endpoint.
   */
  apiKeySecret: string
  /**
   * The endpoint that the user chose `apiKeySecret` for
   * (`decisionEndpoint`). Doctor and `bin/app.ts` refuse a config whose
   * provider or base URL changed after init, so that the key of one
   * endpoint never goes to another.
   */
  apiKeyEndpoint: string
}

/** The endpoint of a decision model, as `apiKeyEndpoint` holds it. Keep it the same as in `bin/app.ts`. */
export function decisionEndpoint(
  model: Pick<AppDecisionModel, "provider" | "baseUrl">,
): string {
  return `${model.provider} ${model.baseUrl ?? "default"}`
}

/** The environment variable that `ctxpipe aws deploy` copies into the secret of the decision-model key. */
export const decisionKeyEnv = "DECISION_MODEL_API_KEY"

/** An AWS profile name. Fix commands put it in a shell command, so it holds no shell character. */
export const profileName = /^[A-Za-z0-9_.+@-]+$/

export interface AwsAppConfig {
  stackName: string
  region: string
  /** The AWS profile; absent for the default credentials. */
  profile?: string
  domain: string
  adminEmail: string
  size: AppSize
  /**
   * The public Route 53 hosted zone that holds the domain. Both are absent
   * for external DNS: no zone of the account holds the domain (ADR-076
   * decision 7.2).
   */
  hostedZoneId?: string
  hostedZoneName?: string
  /** The ACM certificate of the domain. The stack makes one when it is absent, which needs a hosted zone. */
  certificateArn?: string
  /** The VPC that the user has (`--vpc-id`); absent for a new VPC. */
  network?: AppNetwork
  /** The IPv4 CIDRs that the load balancer admits; absent for all addresses. */
  allowedCidrs?: string[]
  decisionModel: AppDecisionModel
}

/** A subnet of the VPC, with what `cdk synth` needs to import it without a lookup. */
export interface AppSubnet {
  id: string
  availabilityZone: string
  routeTableId: string
  /** The IPv4 CIDR. The sandbox host needs it for each private subnet. */
  cidr: string
}

/** The VPC of `--vpc-id`, as `init` read it. */
export interface AppNetwork {
  vpcId: string
  vpcCidr: string
  /** The subnets with a route to an internet gateway: the load balancer. */
  publicSubnets: AppSubnet[]
  /**
   * The subnets of the tasks, the hosts and the database, which the user
   * selects (`--private-subnet-ids`). Each has another egress route (a NAT
   * gateway, for example). Agent Vault on the sandbox host may connect to
   * each address in them, so only ctxpipe uses them.
   */
  privateSubnets: AppSubnet[]
}

/**
 * The default Secrets Manager secret of the decision-model key. Its name
 * holds the provider and a hash of the base URL, so that a change of either
 * needs a new key: the key of one endpoint never goes to another.
 */
export function decisionKeySecretName(
  stackName: string,
  model: Pick<AppDecisionModel, "provider" | "baseUrl">,
): string {
  const endpoint = model.baseUrl
    ? `-${createHash("sha256").update(model.baseUrl).digest("hex").slice(0, 8)}`
    : ""
  return `ctxpipe/${stackName}/decision-model-api-key/${model.provider}${endpoint}`
}

/** The secret of the decision-model key in a text for a person, before init names it. */
export const decisionKeySecretPlaceholder =
  "that decisionModel.apiKeySecret of ctxpipe.aws.json names"

/** The name or the ARN of a Secrets Manager secret. */
export const secretIdPattern =
  /^(?:arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+|[A-Za-z0-9/_+=.@-]{1,512})$/

/**
 * What the user does to give the decision-model key. The user enters the
 * key in a terminal of their own or in the AWS console, never in a command
 * that the agent runs. The `decisionKey` question of questions.json is the
 * same text.
 */
export function decisionKeyAdvice(secretName: string): string {
  return `Make an API key at the provider of the decision model that you chose (--decision-provider of init). Put it in AWS Secrets Manager in the secret ${secretName} (in the AWS console), or export ${decisionKeyEnv} in a terminal of your own before you start me. Do not paste the key into this chat, and do not type it in a command that I run.`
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

/** Writes `ctxpipe.aws.json` of an app folder. */
export function writeAppConfig(dir: string, config: AwsAppConfig): void {
  writeFileSync(
    join(dir, appConfigFile),
    `${JSON.stringify(config, null, 2)}\n`,
  )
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
  const optional = (key: keyof AwsAppConfig): string | undefined =>
    value[key] === undefined ? undefined : text(key)
  const hostedZoneId = optional("hostedZoneId")
  const hostedZoneName = optional("hostedZoneName")
  if (!hostedZoneId !== !hostedZoneName)
    throw new Error(
      `${source}: give both "hostedZoneId" and "hostedZoneName", or neither for external DNS`,
    )
  const certificateArn = optional("certificateArn")
  if (
    certificateArn !== undefined &&
    !certificateArnPattern.test(certificateArn)
  )
    throw new Error(
      `${source}: "certificateArn" must be the ARN of an ACM certificate`,
    )
  const allowedCidrs = value.allowedCidrs
  if (
    allowedCidrs !== undefined &&
    (!Array.isArray(allowedCidrs) ||
      allowedCidrs.length === 0 ||
      !allowedCidrs.every(
        (cidr) => typeof cidr === "string" && isIpv4Cidr(cidr),
      ))
  )
    throw new Error(
      `${source}: "allowedCidrs" must be a non-empty list of IPv4 CIDRs, for example 203.0.113.0/24`,
    )
  const network =
    value.network === undefined
      ? undefined
      : parseNetwork(value.network, source)
  const decisionModel = parseDecisionModel(value.decisionModel, source)
  return {
    stackName: text("stackName"),
    region: text("region"),
    ...(profile ? { profile } : {}),
    domain: text("domain"),
    adminEmail: text("adminEmail"),
    size: size as AppSize,
    ...(hostedZoneId && hostedZoneName ? { hostedZoneId, hostedZoneName } : {}),
    ...(certificateArn ? { certificateArn } : {}),
    ...(network ? { network } : {}),
    ...(allowedCidrs ? { allowedCidrs: allowedCidrs as string[] } : {}),
    decisionModel,
  }
}

function parseDecisionModel(raw: unknown, source: string): AppDecisionModel {
  const value = (
    typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {}
  ) as Record<string, unknown>
  const provider = value.provider
  if (
    typeof provider !== "string" ||
    !(decisionProviders as readonly string[]).includes(provider)
  )
    throw new Error(
      `${source}: "decisionModel.provider" must be one of ${decisionProviders.join(", ")}. Give it with --decision-provider of ctxpipe aws init.`,
    )
  const optional = (key: "model" | "baseUrl"): string | undefined => {
    const field = value[key]
    if (field === undefined) return undefined
    if (typeof field !== "string" || field.trim() === "")
      throw new Error(
        `${source}: "decisionModel.${key}" must be a non-empty string`,
      )
    return field
  }
  const model = optional("model")
  const baseUrl = optional("baseUrl")
  if (baseUrl !== undefined && !isPlainHttpsUrl(baseUrl))
    throw new Error(
      `${source}: "decisionModel.baseUrl" must be an HTTPS URL with no user, password or query`,
    )
  const apiKeySecret = value.apiKeySecret
  if (typeof apiKeySecret !== "string" || !secretIdPattern.test(apiKeySecret))
    throw new Error(
      `${source}: "decisionModel.apiKeySecret" must be the name or ARN of a Secrets Manager secret. Run ctxpipe aws init again to write it.`,
    )
  const apiKeyEndpoint = value.apiKeyEndpoint
  if (typeof apiKeyEndpoint !== "string" || !apiKeyEndpoint.trim())
    throw new Error(
      `${source}: "decisionModel.apiKeyEndpoint" must name the endpoint of the key. Run ctxpipe aws init again to write it.`,
    )
  return {
    provider: provider as DecisionProvider,
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    apiKeySecret,
    apiKeyEndpoint,
  }
}

/**
 * True for an HTTPS URL with no user, no password and no query: a key
 * goes to Secrets Manager, never into ctxpipe.aws.json or the task env.
 */
export function isPlainHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.protocol === "https:" && !url.username && !url.password && !url.search
    )
  } catch {
    return false
  }
}

/** The id of a VPC, for example vpc-0abc123. */
export const vpcIdPattern = /^vpc-[0-9a-f]+$/

/** The ARN of an ACM certificate. */
export const certificateArnPattern =
  /^arn:aws[a-z-]*:acm:[a-z0-9-]+:\d{12}:certificate\/[0-9a-f-]+$/

/**
 * An IPv4 CIDR, for example 203.0.113.0/24. The load balancer of the stack
 * has IPv4 addresses only, so the construct refuses an IPv6 CIDR.
 */
export function isIpv4Cidr(value: string): boolean {
  const [address = "", prefix, ...rest] = value.split("/")
  if (rest.length > 0 || prefix === undefined || !/^\d{1,2}$/.test(prefix))
    return false
  return isIPv4(address) && Number(prefix) <= 32
}

function parseNetwork(raw: unknown, source: string): AppNetwork {
  const bad = (detail: string) => new Error(`${source}: "network" ${detail}`)
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw bad("must be an object")
  const value = raw as Record<string, unknown>
  const id = (field: unknown, prefix: string, name: string): string => {
    if (
      typeof field !== "string" ||
      !new RegExp(`^${prefix}-[0-9a-f]+$`).test(field)
    )
      throw bad(`needs ${name} as an id that starts with ${prefix}-`)
    return field
  }
  const subnets = (key: "publicSubnets" | "privateSubnets"): AppSubnet[] => {
    const list = value[key]
    if (!Array.isArray(list) || list.length === 0)
      throw bad(`needs "${key}", a non-empty list`)
    return list.map((entry: unknown) => {
      const subnet = (entry ?? {}) as Record<string, unknown>
      if (
        typeof subnet.availabilityZone !== "string" ||
        !subnet.availabilityZone
      )
        throw bad(`needs the "availabilityZone" of each subnet of "${key}"`)
      if (typeof subnet.cidr !== "string" || !isIpv4Cidr(subnet.cidr))
        throw bad(`needs the IPv4 "cidr" of each subnet of "${key}"`)
      return {
        id: id(subnet.id, "subnet", `the "id" of each subnet of "${key}"`),
        availabilityZone: subnet.availabilityZone,
        routeTableId: id(
          subnet.routeTableId,
          "rtb",
          `the "routeTableId" of each subnet of "${key}"`,
        ),
        cidr: subnet.cidr,
      }
    })
  }
  if (typeof value.vpcCidr !== "string" || !isIpv4Cidr(value.vpcCidr))
    throw bad('needs "vpcCidr", the CIDR of the VPC')
  return {
    vpcId: id(value.vpcId, "vpc", '"vpcId"'),
    vpcCidr: value.vpcCidr,
    publicSubnets: subnets("publicSubnets"),
    privateSubnets: subnets("privateSubnets"),
  }
}
