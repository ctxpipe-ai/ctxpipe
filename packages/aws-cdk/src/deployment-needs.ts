import { DEFAULT_SIZE, emailFromAddress, SIZE_PROFILES } from "./ctxpipe"
import { AURORA_POSTGRES_ENGINE_VERSION } from "./internal/data-plane-construct"
import {
  bedrockPlaneEmbeddingModel,
  bedrockVisionModel,
} from "./internal/knowledge-plane-settings"
import { resolveModelProvider } from "./model-provider"
import type { CtxPipeProps, CtxPipeSize } from "./types"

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
     * The image model of the knowledge plane: `models.vision`, else the
     * default of the backend on Bedrock. Unset on an `openai-like` provider
     * with no `models.vision`: the backend then uses the default of the
     * provider.
     */
    readonly vision?: string
    /** The embedding model of the knowledge plane (Bedrock only). */
    readonly knowledgeEmbedding?: string
    /**
     * Each Bedrock model id that the stack calls, once, without the options
     * of a model setting (`?reasoning.effort=…`). The models of the knowledge
     * plane are in it only when the props set `decisionModel`: with no
     * decision model, the plane of a Bedrock install does not run. Empty for
     * an `openai-like` provider.
     */
    readonly bedrockModelIds: readonly string[]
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
   * The monthly cost in US dollars, for an idle stack in us-east-1 at
   * on-demand prices, with the instance types of the size. Model calls, data
   * transfer and the storage that grows with use are not in it.
   */
  readonly monthlyCostUsd: {
    readonly total: number
    readonly fargate: number
    readonly aurora: number
    readonly knowledgeStore: number
    /** 0 when `sandboxHost.enabled` is `false`. */
    readonly sandboxHost: number
    /** The NAT gateway, the load balancer and the public IPv4 addresses. */
    readonly network: number
    /** Secrets Manager, EFS and CloudWatch. */
    readonly other: number
  }
}

/** The us-east-1 on-demand price of `instanceType` in US dollars a month. */
function monthlyPrice(instanceType: string): number {
  const hourly = {
    "t4g.medium": 0.0336,
    "t4g.large": 0.0672,
    "t4g.xlarge": 0.1344,
    "t4g.2xlarge": 0.2688,
    "m7g.large": 0.0816,
    "m7g.xlarge": 0.1632,
    "m7g.2xlarge": 0.3264,
    "c7g.xlarge": 0.145,
    "c7g.2xlarge": 0.29,
    "r7g.large": 0.1071,
    "r7g.xlarge": 0.2142,
    "r7g.2xlarge": 0.4284,
    "db.t4g.medium": 0.073,
    "db.t4g.large": 0.146,
    "db.r6g.xlarge": 0.519,
  }[instanceType]
  if (hourly === undefined)
    throw new Error(
      `deploymentNeeds has no price for ${instanceType}; use a priced type such as t4g.xlarge, m7g.xlarge or r7g.xlarge`,
    )
  return hourly * 730
}

/**
 * The vCPUs of `instanceType`, from its size: 2 up to `large` (a `medium`
 * of a family other than `t` has 1, so this is the most it uses), 4 for
 * `xlarge`, 4N for `Nxlarge` and `metal-Nxl`. A `metal` type with no size
 * throws: its count differs by family.
 */
function instanceVcpus(instanceType: string): number {
  const size = instanceType.split(".")[1] ?? ""
  if (/^(nano|micro|small|medium|large)$/.test(size)) return 2
  if (size === "xlarge") return 4
  const multiple = /^(?:metal-)?(\d+)xl(?:arge)?$/.exec(size)
  if (multiple) return 4 * Number(multiple[1])
  throw new Error(
    `deploymentNeeds does not know the vCPUs of ${instanceType}; use a type with a size, such as m7g.16xlarge`,
  )
}

/**
 * The facts of this release of `@ctxpipe/aws-cdk` for `props`: the models
 * that the stack calls, the Aurora version, the CDK bootstrap version, the
 * quotas of the size, the SES sender and the monthly cost. It makes no AWS
 * call.
 */
export function deploymentNeeds(
  props: CtxPipeProps,
  target: CtxPipeDeploymentTarget,
): CtxPipeDeploymentNeeds {
  const size = props.size ?? DEFAULT_SIZE
  const profile = SIZE_PROFILES[size]
  const resolved = resolveModelProvider(props.modelProvider, target.region)
  const bedrockRegion =
    resolved.kind === "bedrock" ? resolved.region : undefined
  const models = {
    provider: resolved.kind,
    region: bedrockRegion,
    fast: resolved.fastModel,
    medium: resolved.mediumModel,
    high: resolved.highModel,
    embedding: resolved.embeddingModel,
    vision:
      resolved.visionModel ??
      (bedrockRegion ? bedrockVisionModel(bedrockRegion) : undefined),
    knowledgeEmbedding: bedrockRegion
      ? bedrockPlaneEmbeddingModel(bedrockRegion)
      : undefined,
  }
  const called = [models.fast, models.medium, models.high, models.embedding]
  if (props.decisionModel) called.push(models.vision, models.knowledgeEmbedding)
  const bedrockModelIds = bedrockRegion
    ? [
        ...new Set(
          called.flatMap((spec) =>
            spec ? [spec.replace(/\?.*$/s, "").trim()] : [],
          ),
        ),
      ]
    : []

  // The same values that the stack resolves for the sandbox host.
  const sandboxHost =
    props.sandboxHost?.enabled === false
      ? undefined
      : {
          instanceType: (
            props.sandboxHost?.instanceType ?? profile.sandboxHost.instanceType
          ).toString(),
          dockerVolumeSizeGiB:
            props.sandboxHost?.dockerVolumeSizeGiB ??
            profile.sandboxHost.dockerVolumeSizeGiB,
        }
  const ec2Types = [
    profile.knowledgeStore.instanceType.toString(),
    ...(sandboxHost ? [sandboxHost.instanceType] : []),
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

  // gp3 is $0.08 a GiB-month; each host also has a 16 GiB root volume.
  const hostMonthlyUsd = (instanceType: string, volumeGiB: number) =>
    monthlyPrice(instanceType) + (volumeGiB + 16) * 0.08
  const cost = {
    // Linux x86 Fargate: $0.04048 a vCPU-hour, $0.004445 a GiB-hour.
    fargate: (runningVcpus * 0.04048 + runningGiB * 0.004445) * 730,
    // The writer, and about $5 of storage, I/O and backups.
    aurora:
      monthlyPrice(
        `db.${profile.database.auroraInstanceClass}.${profile.database.auroraInstanceSize}`,
      ) + 5,
    knowledgeStore: hostMonthlyUsd(
      profile.knowledgeStore.instanceType.toString(),
      profile.knowledgeStore.dataVolumeSizeGiB,
    ),
    sandboxHost: sandboxHost
      ? hostMonthlyUsd(
          sandboxHost.instanceType,
          sandboxHost.dockerVolumeSizeGiB,
        )
      : 0,
    // One NAT gateway ($0.045), the load balancer ($0.0225 and about one
    // LCU at $0.008), and three public IPv4 addresses ($0.005 each).
    network: (0.045 + 0.0225 + 0.008 + 3 * 0.005) * 730,
    other: 15,
  }
  const rounded = Object.fromEntries(
    Object.entries(cost).map(([key, usd]) => [key, Math.round(usd)]),
  ) as Record<keyof typeof cost, number>
  const senderDomain = target.hostedZoneName.replace(/\.$/, "")

  return {
    size,
    models: { ...models, bedrockModelIds },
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
        // Only the families of this quota count.
        need: ec2Types
          .filter((type) => /^[acdhimrtz]/.test(type))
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
    ses: { senderDomain, senderAddress: emailFromAddress(senderDomain) },
    monthlyCostUsd: {
      total: Object.values(rounded).reduce((sum, usd) => sum + usd, 0),
      ...rounded,
    },
  }
}
