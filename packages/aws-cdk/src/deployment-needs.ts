import { DEFAULT_SIZE, emailFromAddress, SIZE_PROFILES } from "./ctxpipe"
import { AURORA_POSTGRES_ENGINE_VERSION } from "./internal/data-plane-construct"
import { bedrockPlaneEmbeddingModel } from "./internal/knowledge-plane-settings"
import { resolveDecisionModel, resolveModelProvider } from "./model-provider"
import type {
  CtxPipeDecisionModelProps,
  CtxPipeProps,
  CtxPipeSize,
} from "./types"

/** The facts of the target that the props do not hold. */
export interface CtxPipeDeploymentTarget {
  /** The AWS Region of the stack, for example `us-east-1`. */
  readonly region: string
  /**
   * The name of the public hosted zone of `customDomain.hostedZoneId`, for
   * example `example.com`. The stack sends its mail from this domain.
   */
  readonly hostedZoneName: string
}

/** One Service Quota that the stack uses, and the amount it needs. */
export interface CtxPipeQuotaNeed {
  /** The Service Quotas service code, for example `fargate`. */
  readonly serviceCode: string
  /** The quota code, for example `L-3032A538`. */
  readonly quotaCode: string
  /** The name of the quota in Service Quotas. */
  readonly name: string
  /**
   * The amount that the stack uses at its peak: vCPUs, or a count of
   * resources. Compare it with the quota value minus the current use.
   */
  readonly need: number
}

/** The facts of one release of the construct for one set of props. */
export interface CtxPipeDeploymentNeeds {
  readonly size: CtxPipeSize
  /** The models of the install. */
  readonly models: {
    readonly provider: "bedrock" | "openai-like"
    /** The Region of the Bedrock calls (Bedrock only). */
    readonly region?: string
    readonly fast: string
    readonly medium: string
    readonly high: string
    /** The embedding model of the model proxy (`MODEL_EMBEDDING_NAME`). */
    readonly embedding?: string
    /**
     * The image model of the knowledge plane (`MODEL_VISION_NAME`). Unset
     * on an `openai-like` provider with no `models.vision`: the backend
     * then uses the default of the provider.
     */
    readonly vision?: string
    /** The embedding model of the knowledge plane (Bedrock only). */
    readonly knowledgeEmbedding?: string
    /**
     * Each Bedrock model id that the stack calls, once. Empty for an
     * `openai-like` provider.
     */
    readonly bedrockModelIds: readonly string[]
  }
  /** The decision model, when the props set one (without the key). */
  readonly decisionModel?: {
    readonly provider: CtxPipeDecisionModelProps["provider"]
    readonly model?: string
    readonly baseUrl?: string
  }
  /** The Aurora PostgreSQL engine version of a new cluster, for example `16.13`. */
  readonly auroraPostgresVersion: string
  /**
   * The lowest CDK bootstrap stack version that the stack needs (the SSM
   * parameter `/cdk-bootstrap/hnb659fds/version`).
   */
  readonly cdkBootstrapVersion: number
  /** The Service Quotas that the stack uses. */
  readonly quotas: readonly CtxPipeQuotaNeed[]
  /** The SES sender of the stack. The stack verifies the domain with DKIM. */
  readonly ses: {
    readonly senderDomain: string
    readonly senderAddress: string
  }
  /**
   * The monthly cost of the size in US dollars, for an idle stack in
   * us-east-1 at on-demand prices, with the default sandbox host of the
   * size. Model calls, data transfer and the storage that grows with use
   * are not in it.
   */
  readonly monthlyCostUsd: {
    readonly total: number
    readonly fargate: number
    readonly aurora: number
    readonly knowledgeStore: number
    readonly sandboxHost: number
    /** The NAT gateway, the load balancer and the public IPv4 addresses. */
    readonly network: number
    /** Secrets Manager, EFS and CloudWatch. */
    readonly other: number
  }
}

const HOURS_A_MONTH = 730

/** us-east-1 on-demand prices in US dollars an hour. */
const HOURLY_PRICES: Readonly<Record<string, number>> = {
  "t4g.medium": 0.0336,
  "t4g.large": 0.0672,
  "t4g.xlarge": 0.1344,
  "r7g.large": 0.1071,
  "r7g.xlarge": 0.2142,
  "db.t4g.medium": 0.073,
  "db.t4g.large": 0.146,
  "db.r6g.xlarge": 0.519,
}

/** The vCPUs of the EC2 instance types that the sizes use. */
const INSTANCE_VCPUS: Readonly<Record<string, number>> = {
  "t4g.medium": 2,
  "t4g.large": 2,
  "t4g.xlarge": 4,
  "r7g.large": 2,
  "r7g.xlarge": 4,
}

function hourlyPrice(instanceType: string): number {
  const price = HOURLY_PRICES[instanceType]
  if (price === undefined) throw new Error(`No price for ${instanceType}`)
  return price
}

/**
 * The vCPUs of `instanceType`. A type that is not in the table gets a count
 * from its size name (`large` 2, `xlarge` 4, `Nxlarge` 4N; else 2).
 */
function instanceVcpus(instanceType: string): number {
  const known = INSTANCE_VCPUS[instanceType]
  if (known !== undefined) return known
  const size = instanceType.split(".")[1] ?? ""
  const multiple = /^(\d+)xlarge$/.exec(size)
  if (multiple) return 4 * Number(multiple[1])
  return size === "xlarge" ? 4 : 2
}

/** True for an EC2 family of the "Standard (A, C, D, H, I, M, R, T, Z)" quota. */
function standardFamily(instanceType: string): boolean {
  return /^[acdhimrtz]/.test(instanceType)
}

/**
 * The facts of this release of `@ctxpipe/aws-cdk` for `props`: the models
 * that the stack calls, the Aurora version, the CDK bootstrap version, the
 * quotas of the size, the SES sender and the monthly cost of the size. It
 * makes no AWS call. `ctxpipe aws doctor` loads it from the construct of
 * the app (ADR-076).
 */
export function deploymentNeeds(
  props: CtxPipeProps,
  target: CtxPipeDeploymentTarget,
): CtxPipeDeploymentNeeds {
  const size = props.size ?? DEFAULT_SIZE
  const profile = SIZE_PROFILES[size]
  const resolved = resolveModelProvider(props.modelProvider, target.region)
  const bedrock = resolved.kind === "bedrock"
  const knowledgeEmbedding =
    bedrock && resolved.region
      ? bedrockPlaneEmbeddingModel(resolved.region)
      : undefined
  const models = {
    provider: resolved.kind,
    region: resolved.region,
    fast: resolved.fastModel,
    medium: resolved.mediumModel,
    high: resolved.highModel,
    embedding: resolved.embeddingModel,
    vision: resolved.visionModel,
    knowledgeEmbedding,
  }
  const bedrockModelIds = bedrock
    ? [
        ...new Set(
          [
            models.fast,
            models.medium,
            models.high,
            models.embedding,
            models.vision,
            knowledgeEmbedding,
          ].filter((id): id is string => !!id),
        ),
      ]
    : []

  const sandboxHostEnabled = props.sandboxHost?.enabled !== false
  const sandboxHostType = (
    props.sandboxHost?.instanceType ?? profile.sandboxHost.instanceType
  ).toString()
  const ec2Types = [
    profile.knowledgeStore.instanceType.toString(),
    ...(sandboxHostEnabled ? [sandboxHostType] : []),
  ]

  const { tasks, services } = profile
  const running = [
    [tasks.backend, services.backendDesiredCount],
    [tasks.worker, services.workerDesiredCount],
    [tasks.ui, services.uiDesiredCount],
    [tasks.codesearch, services.codesearchDesiredCount],
  ] as const
  const runningVcpus = running.reduce(
    (sum, [task, count]) => sum + (task.cpu / 1024) * count,
    0,
  )
  const runningGiB = running.reduce(
    (sum, [task, count]) => sum + (task.memoryLimitMiB / 1024) * count,
    0,
  )

  const month = (hourly: number) => hourly * HOURS_A_MONTH
  // gp3 is $0.08 a GiB-month; each host also has a 16 GiB root volume.
  const host = (instanceType: string, volumeGiB: number) =>
    month(hourlyPrice(instanceType)) + (volumeGiB + 16) * 0.08
  const cost = {
    // Linux x86 Fargate: $0.04048 a vCPU-hour, $0.004445 a GiB-hour.
    fargate: month(runningVcpus * 0.04048 + runningGiB * 0.004445),
    // The writer, and about $5 of storage, I/O and backups.
    aurora:
      month(
        hourlyPrice(
          `db.${profile.database.auroraInstanceClass}.${profile.database.auroraInstanceSize}`,
        ),
      ) + 5,
    knowledgeStore: host(
      profile.knowledgeStore.instanceType.toString(),
      profile.knowledgeStore.dataVolumeSizeGiB,
    ),
    sandboxHost: host(
      profile.sandboxHost.instanceType.toString(),
      profile.sandboxHost.dockerVolumeSizeGiB,
    ),
    // One NAT gateway ($0.045), the load balancer ($0.0225 and about one
    // LCU at $0.008), and three public IPv4 addresses ($0.005 each).
    network: month(0.045 + 0.0225 + 0.008 + 3 * 0.005),
    other: 15,
  }
  const rounded = Object.fromEntries(
    Object.entries(cost).map(([key, usd]) => [key, Math.round(usd)]),
  ) as Record<keyof typeof cost, number>

  return {
    size,
    models: { ...models, bedrockModelIds },
    decisionModel:
      props.decisionModel && resolveDecisionModel(props.decisionModel),
    auroraPostgresVersion:
      AURORA_POSTGRES_ENGINE_VERSION.auroraPostgresFullVersion,
    cdkBootstrapVersion: 6,
    quotas: [
      {
        serviceCode: "fargate",
        quotaCode: "L-3032A538",
        name: "Fargate On-Demand vCPU resource count",
        // A rolling deploy runs each service at up to 200 %, and the
        // migrate task runs too.
        need: 2 * runningVcpus + tasks.migrate.cpu / 1024,
      },
      {
        serviceCode: "ec2",
        quotaCode: "L-1216C47A",
        name: "Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances",
        need: ec2Types
          .filter(standardFamily)
          .reduce((sum, type) => sum + instanceVcpus(type), 0),
      },
      {
        serviceCode: "vpc",
        quotaCode: "L-F678F1CE",
        name: "VPCs per Region",
        need: 1,
      },
      {
        serviceCode: "ec2",
        quotaCode: "L-0263D0A3",
        name: "EC2-VPC Elastic IPs",
        need: profile.network.natGateways,
      },
    ],
    ses: {
      senderDomain: target.hostedZoneName.replace(/\.$/, ""),
      senderAddress: emailFromAddress(target.hostedZoneName),
    },
    monthlyCostUsd: {
      total: Object.values(rounded).reduce((sum, usd) => sum + usd, 0),
      ...rounded,
    },
  }
}
