import {
  DEFAULT_SIZE,
  resolveEmail,
  resolveSandboxHost,
  SIZE_PROFILES,
} from "./ctxpipe"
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
  /** The network of the stack. */
  readonly network: {
    /**
     * True when the stack makes its own VPC (no `network`): it then needs
     * the VPC and Elastic IP quotas, and it pays for a NAT gateway.
     */
    readonly createsVpc: boolean
  }
  /** The DNS of the domain. */
  readonly dns: {
    /**
     * True when the props give a Route 53 hosted zone. Else the DNS is
     * external, and the stack output `DnsRecords` gives the records.
     */
    readonly hostedZone: boolean
    /**
     * True when the stack makes the certificate (no `customDomain.certificate`),
     * validated in the hosted zone.
     */
    readonly createsCertificate: boolean
  }
  /**
   * The SES sender of the stack (`email`, else the hosted zone, else the
   * domain). The stack verifies the domain with DKIM.
   */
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
    /**
     * The load balancer, its public IPv4 addresses, and the NAT gateway of a
     * new VPC.
     */
    readonly network: number
    /** Secrets Manager, EFS and CloudWatch. */
    readonly other: number
  }
}

/**
 * The us-east-1 on-demand price (US dollars an hour) and the vCPUs of each
 * instance type that deploymentNeeds knows. Each EC2 type here is in the
 * standard-instance quota (families A, C, D, H, I, M, R, T, Z).
 */
const INSTANCE_TYPES: Record<string, { hourly: number; vcpus: number }> = {
  "t4g.medium": { hourly: 0.0336, vcpus: 2 },
  "t4g.large": { hourly: 0.0672, vcpus: 2 },
  "t4g.xlarge": { hourly: 0.1344, vcpus: 4 },
  "t4g.2xlarge": { hourly: 0.2688, vcpus: 8 },
  "m7g.medium": { hourly: 0.0408, vcpus: 1 },
  "m7g.large": { hourly: 0.0816, vcpus: 2 },
  "m7g.xlarge": { hourly: 0.1632, vcpus: 4 },
  "m7g.2xlarge": { hourly: 0.3264, vcpus: 8 },
  "c7g.xlarge": { hourly: 0.145, vcpus: 4 },
  "c7g.2xlarge": { hourly: 0.29, vcpus: 8 },
  "r7g.large": { hourly: 0.1071, vcpus: 2 },
  "r7g.xlarge": { hourly: 0.2142, vcpus: 4 },
  "r7g.2xlarge": { hourly: 0.4284, vcpus: 8 },
  "db.t4g.medium": { hourly: 0.073, vcpus: 2 },
  "db.t4g.large": { hourly: 0.146, vcpus: 2 },
  "db.r6g.xlarge": { hourly: 0.519, vcpus: 4 },
}

function instanceType(name: string): { monthlyUsd: number; vcpus: number } {
  const known = INSTANCE_TYPES[name]
  if (!known)
    throw new Error(
      `deploymentNeeds has no price for ${name}; use a priced type such as t4g.xlarge, m7g.xlarge or r7g.xlarge`,
    )
  return { monthlyUsd: known.hourly * 730, vcpus: known.vcpus }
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
  const createsVpc = !props.network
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

  const resolvedHost = resolveSandboxHost(props, profile)
  const sandboxHost = resolvedHost && {
    instanceType: resolvedHost.instanceType.toString(),
    dockerVolumeSizeGiB: resolvedHost.dockerVolumeSizeGiB,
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
  const hostMonthlyUsd = (type: string, volumeGiB: number) =>
    instanceType(type).monthlyUsd + (volumeGiB + 16) * 0.08
  const cost = {
    // Linux x86 Fargate: $0.04048 a vCPU-hour, $0.004445 a GiB-hour.
    fargate: (runningVcpus * 0.04048 + runningGiB * 0.004445) * 730,
    // The writer, and about $5 of storage, I/O and backups.
    aurora:
      instanceType(
        `db.${profile.database.auroraInstanceClass}.${profile.database.auroraInstanceSize}`,
      ).monthlyUsd + 5,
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
    // The load balancer ($0.0225 and about one LCU at $0.008) and its two
    // public IPv4 addresses ($0.005 each). A new VPC adds one NAT gateway
    // ($0.045) and its address.
    network:
      (0.0225 + 0.008 + 2 * 0.005 + (createsVpc ? 0.045 + 0.005 : 0)) * 730,
    other: 15,
  }
  const rounded = Object.fromEntries(
    Object.entries(cost).map(([key, usd]) => [key, Math.round(usd)]),
  ) as Record<keyof typeof cost, number>
  const email = resolveEmail(props)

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
        need: ec2Types.reduce((sum, type) => sum + instanceType(type).vcpus, 0),
      },
      ...(createsVpc
        ? [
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
          ]
        : []),
    ],
    network: { createsVpc },
    dns: {
      hostedZone: Boolean(props.customDomain.hostedZone),
      createsCertificate: !props.customDomain.certificate,
    },
    ses: { senderDomain: email.domain, senderAddress: email.fromAddress },
    monthlyCostUsd: {
      total: Object.values(rounded).reduce((sum, usd) => sum + usd, 0),
      ...rounded,
    },
  }
}
