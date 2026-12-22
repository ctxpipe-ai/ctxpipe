import { BlockList, isIP } from "node:net"

import * as cdk from "aws-cdk-lib"
import * as acm from "aws-cdk-lib/aws-certificatemanager"
import type * as cloudwatch from "aws-cdk-lib/aws-cloudwatch"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import type * as ecs from "aws-cdk-lib/aws-ecs"
import type * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2"
import * as iam from "aws-cdk-lib/aws-iam"
import type * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import { Construct } from "constructs"

import { grantAgentBroker } from "./internal/agent-broker-rights"
import {
  addAgentBrokerSettings,
  AgentTasksConstruct,
} from "./internal/agent-sandbox-construct"
import { AgentSandboxNetworkConstruct } from "./internal/agent-sandbox-network"
import { AgentVaultConstruct } from "./internal/agent-vault-construct"
import { CodesearchOldDataConstruct } from "./internal/codesearch-old-data-construct"
import type {
  CtxPipeResolvedDefaults,
  CtxPipeSizeProfile,
  ResolvedCtxPipeCustomDomainProps,
  ResolvedCtxPipeEmail,
} from "./internal/contracts"
import { DataPlaneConstruct } from "./internal/data-plane-construct"
import { IngressConstruct } from "./internal/ingress-construct"
import { KnowledgeStoreConstruct } from "./internal/knowledge-store-construct"
import { MigrateOnDeployConstruct } from "./internal/migrate-on-deploy-construct"
import { NetworkingConstruct } from "./internal/networking-construct"
import { OutputsConstruct } from "./internal/outputs-construct"
import { SecretsConstruct } from "./internal/secrets-construct"
import { ServicesConstruct } from "./internal/services-construct"
import { TaskDefinitionsConstruct } from "./internal/task-definitions-construct"
import {
  resolveDecisionModel,
  resolveModelProvider,
  validateModelProvider,
} from "./model-provider"
import { PINNED_SERVICE_IMAGE_TAG } from "./pinned-service-image-tag"
import type { CtxPipeProps, CtxPipeSize } from "./types"

const DEFAULT_BACKUP_RETENTION_DAYS = 7
export const DEFAULT_SIZE: CtxPipeSize = "small"

export const SIZE_PROFILES: Record<CtxPipeSize, CtxPipeSizeProfile> = {
  small: {
    size: "small",
    network: {
      maxAzs: 2,
      natGateways: 1,
    },
    database: {
      auroraInstanceClass: ec2.InstanceClass.T4G,
      auroraInstanceSize: ec2.InstanceSize.MEDIUM,
    },
    // Backend and worker memory: measured on hosted with the knowledge plane
    // (CTX-1739). The backend reached about 1.2 GiB in a peak of chat model
    // calls, and the worker about 1.8 GiB with two workflows.
    tasks: {
      backend: { cpu: 256, memoryLimitMiB: 2048 },
      worker: { cpu: 512, memoryLimitMiB: 2048 },
      ui: { cpu: 256, memoryLimitMiB: 512 },
      codesearch: { cpu: 512, memoryLimitMiB: 4096 },
      migrate: { cpu: 256, memoryLimitMiB: 512 },
    },
    services: {
      backendDesiredCount: 1,
      workerDesiredCount: 1,
      uiDesiredCount: 1,
      codesearchDesiredCount: 1,
    },
    concurrency: {
      openWorkflowConcurrency: 6,
      codesearchIndexerConcurrency: 1,
      codesearchIndexPipelineConcurrency: 1,
    },
    backupRetentionDays: DEFAULT_BACKUP_RETENTION_DAYS,
    knowledgeStore: {
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T4G,
        ec2.InstanceSize.LARGE,
      ),
      dataVolumeSizeGiB: 50,
    },
  },
  medium: {
    size: "medium",
    network: {
      maxAzs: 2,
      natGateways: 1,
    },
    database: {
      auroraInstanceClass: ec2.InstanceClass.T4G,
      auroraInstanceSize: ec2.InstanceSize.LARGE,
    },
    tasks: {
      backend: { cpu: 512, memoryLimitMiB: 2048 },
      worker: { cpu: 1024, memoryLimitMiB: 4096 },
      ui: { cpu: 256, memoryLimitMiB: 512 },
      codesearch: { cpu: 1024, memoryLimitMiB: 8192 },
      migrate: { cpu: 512, memoryLimitMiB: 1024 },
    },
    services: {
      backendDesiredCount: 1,
      workerDesiredCount: 1,
      uiDesiredCount: 1,
      codesearchDesiredCount: 1,
    },
    concurrency: {
      openWorkflowConcurrency: 10,
      codesearchIndexerConcurrency: 2,
      codesearchIndexPipelineConcurrency: 2,
    },
    backupRetentionDays: DEFAULT_BACKUP_RETENTION_DAYS,
    knowledgeStore: {
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.R7G,
        ec2.InstanceSize.LARGE,
      ),
      dataVolumeSizeGiB: 100,
    },
  },
  large: {
    size: "large",
    network: {
      maxAzs: 2,
      natGateways: 1,
    },
    database: {
      auroraInstanceClass: ec2.InstanceClass.R6G,
      auroraInstanceSize: ec2.InstanceSize.XLARGE,
    },
    tasks: {
      backend: { cpu: 1024, memoryLimitMiB: 2048 },
      worker: { cpu: 2048, memoryLimitMiB: 4096 },
      ui: { cpu: 512, memoryLimitMiB: 1024 },
      codesearch: { cpu: 2048, memoryLimitMiB: 12288 },
      migrate: { cpu: 1024, memoryLimitMiB: 2048 },
    },
    services: {
      backendDesiredCount: 2,
      workerDesiredCount: 2,
      uiDesiredCount: 1,
      codesearchDesiredCount: 1,
    },
    concurrency: {
      openWorkflowConcurrency: 8,
      codesearchIndexerConcurrency: 2,
      codesearchIndexPipelineConcurrency: 2,
    },
    backupRetentionDays: 14,
    knowledgeStore: {
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.R7G,
        ec2.InstanceSize.XLARGE,
      ),
      dataVolumeSizeGiB: 200,
    },
  },
}

export class CtxPipe extends Construct {
  public readonly appUrl: string
  /** The VPC of the stack: `network.vpc`, else the new VPC. */
  public readonly vpc: ec2.IVpc
  /**
   * The public load balancer. Add a WAF web ACL, alarms or listener rules
   * to it.
   */
  public readonly loadBalancer: elbv2.ApplicationLoadBalancer
  /** The ECS cluster of the services. */
  public readonly cluster: ecs.ICluster
  public readonly databaseUrlSecret: secretsmanager.ISecret
  public readonly modelProviderSecret?: secretsmanager.ISecret
  public readonly connectorSecret?: secretsmanager.ISecret
  /**
   * The alarms of the ClickHouse knowledge store: its host failed the EC2
   * status checks, and a mutation has been pending for an hour or more. They
   * have no actions; add your own with `addAlarmAction`.
   */
  public readonly knowledgeStoreAlarms: readonly cloudwatch.IAlarm[]

  public constructor(scope: Construct, id: string, props: CtxPipeProps) {
    super(scope, id)

    validateModelProvider(props.modelProvider)
    const resolvedModel = resolveModelProvider(props.modelProvider, this)
    const resolvedDecisionModel =
      props.decisionModel && resolveDecisionModel(props.decisionModel)
    const sizeProfile = this.resolveSizeProfile(props)
    const agentSandboxes = resolveAgentSandboxes(props)
    const resolvedCustomDomain = this.resolveCustomDomain(props)
    const email = resolveEmail(props)

    const defaults = this.resolveDefaults(sizeProfile)

    const networking = new NetworkingConstruct(this, "Networking", {
      network: props.network,
      loadBalancer: props.loadBalancer,
      maxAzs: sizeProfile.network.maxAzs,
      natGateways: sizeProfile.network.natGateways,
    })

    const dataPlane = new DataPlaneConstruct(this, "DataPlane", {
      networking: networking.resources,
      defaults,
      sizeProfile,
    })

    const knowledgeStore = new KnowledgeStoreConstruct(this, "KnowledgeStore", {
      networking: networking.resources,
      ...sizeProfile.knowledgeStore,
    })

    const secrets = new SecretsConstruct(this, "Secrets", {
      dataPlane: dataPlane.resources,
      databaseName: defaults.databaseName,
      modelProviderApiKey: resolvedModel.consumerApiKey,
      decisionModel: props.decisionModel,
      email,
      connectorSecrets: props.connectorSecrets,
      knowledgeStore: knowledgeStore.resources,
    })

    const taskDefinitions = new TaskDefinitionsConstruct(
      this,
      "TaskDefinitions",
      {
        networking: networking.resources,
        dataPlane: dataPlane.resources,
        secrets: secrets.resources,
        customDomain: resolvedCustomDomain,
        email,
        resolvedModel,
        resolvedDecisionModel,
        defaultImageTag: defaults.defaultImageTag,
        sizeProfile,
        otel: props.otel,
        githubAppSlug: props.connectorSecrets?.githubAppSlug,
        knowledgeStore: knowledgeStore.resources,
      },
    )

    // The agent sandboxes (ADR-082). The backend and the worker are the
    // brokers: they start and stop the agent tasks.
    const brokers = [
      taskDefinitions.resources.backendTask,
      taskDefinitions.resources.workerTask,
    ]
    const sandboxNetwork = new AgentSandboxNetworkConstruct(
      this,
      "AgentSandboxNetwork",
      {
        networking: networking.resources,
        brokerRoles: brokers.map((task) => task.taskRole),
        taskSubnetCidr: agentSandboxes.taskSubnetCidr,
        vaultSubnetCidr: agentSandboxes.vaultSubnetCidr,
      },
    )
    const agentVault = new AgentVaultConstruct(this, "AgentVault", {
      networking: networking.resources,
      sandboxNetwork: sandboxNetwork.resources,
      networkAllowlist: agentSandboxes.networkAllowlist,
    })
    const agentTasks = new AgentTasksConstruct(this, "AgentTasks", {
      networking: networking.resources,
      sandboxNetwork: sandboxNetwork.resources,
      defaultImageTag: defaults.defaultImageTag,
    })
    for (const task of brokers) {
      grantAgentBroker(task.taskRole, {
        tasks: agentTasks.resources,
        network: sandboxNetwork.resources,
      })
      addAgentBrokerSettings(task, {
        tasks: agentTasks.resources,
        network: sandboxNetwork.resources,
        vault: agentVault.resources,
        poolSize: agentSandboxes.poolSize,
      })
    }

    new MigrateOnDeployConstruct(this, "MigrateOnDeploy", {
      networking: networking.resources,
      dataPlane: dataPlane.resources,
      tasks: taskDefinitions.resources,
      secrets: secrets.resources,
      knowledgeStore: knowledgeStore.resources,
    })

    const services = new ServicesConstruct(this, "Services", {
      networking: networking.resources,
      tasks: taskDefinitions.resources,
      sizeProfile,
      migrateDependency: secrets.resources.runtimeDatabaseUrlWriter,
      codesearchEfsMountDependency:
        dataPlane.resources.codesearchFileSystem.mountTargetsAvailable,
      agentVault: agentVault.resources,
      agentTasks: agentTasks.resources,
      knowledgeStore: knowledgeStore.resources,
    })

    const codesearchOldData = new CodesearchOldDataConstruct(
      this,
      "CodesearchOldData",
      {
        networking: networking.resources,
        fileSystem: dataPlane.resources.codesearchFileSystem,
        image: `ghcr.io/ctxpipe-ai/codesearch:${defaults.defaultImageTag}`,
      },
    )
    // Only the codesearch task of this release and the removal of the old
    // root can mount the file system (CTX-1898).
    dataPlane.resources.codesearchFileSystem.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite",
          "elasticfilesystem:ClientRootAccess",
        ],
        conditions: {
          ArnNotEquals: {
            "aws:PrincipalArn": [
              taskDefinitions.resources.codesearchTask.taskRole.roleArn,
              codesearchOldData.taskRole.roleArn,
            ],
          },
        },
      }),
    )
    // No principal can mount the root of the file system: each mount goes
    // through an access point. The codesearch role may use only its own
    // access point (its allow in the task definitions).
    dataPlane.resources.codesearchFileSystem.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite",
          "elasticfilesystem:ClientRootAccess",
        ],
        conditions: {
          Null: { "elasticfilesystem:AccessPointArn": "true" },
        },
      }),
    )

    const ingress = new IngressConstruct(this, "Ingress", {
      networking: networking.resources,
      backendService: services.resources.backendService,
      customDomain: resolvedCustomDomain,
    })

    this.databaseUrlSecret = secrets.resources.databaseUrlSecret
    this.modelProviderSecret = secrets.resources.modelProviderSecret
    this.vpc = networking.resources.vpc
    this.loadBalancer = networking.resources.alb
    this.cluster = networking.resources.cluster
    this.connectorSecret = secrets.resources.connectorSecret
    this.appUrl = ingress.resources.appUrl
    this.knowledgeStoreAlarms = knowledgeStore.resources.alarms

    new OutputsConstruct(this, "Outputs", {
      appUrl: this.appUrl,
      albDnsName: networking.resources.alb.loadBalancerDnsName,
      databaseUrlSecretArn: this.databaseUrlSecret.secretArn,
      modelProviderSecretArn: this.modelProviderSecret?.secretArn,
      connectorSecretArn: this.connectorSecret?.secretArn,
      dnsRecords: [
        // External DNS: the domain points at the load balancer.
        ...(resolvedCustomDomain.hostedZone
          ? []
          : [
              {
                name: resolvedCustomDomain.domainName,
                type: "CNAME" as const,
                value: networking.resources.alb.loadBalancerDnsName,
              },
            ]),
        ...secrets.resources.externalDkimRecords,
      ],
      knowledgeStoreAutoScalingGroupName:
        knowledgeStore.resources.autoScalingGroup.autoScalingGroupName,
    })

    // The removal of the old codesearch data comes last: no resource of the
    // stack that can fail comes after it, so no rollback brings back a task
    // that mounts the old root while the removal runs. The dependencies are
    // added at synthesis, so they also hold the resources that the stack gets
    // after this construct.
    const stack = cdk.Stack.of(this)
    const dependOnAllBut = (scope: Construct): void => {
      for (const child of scope.node.children)
        if (child === codesearchOldData) continue
        else if (codesearchOldData.node.scopes.includes(child))
          dependOnAllBut(child)
        else codesearchOldData.run.node.addDependency(child)
    }
    cdk.Aspects.of(stack).add({
      visit: (node) => {
        if (node === stack) dependOnAllBut(stack)
      },
    })
  }

  private resolveDefaults(
    sizeProfile: CtxPipeSizeProfile,
  ): CtxPipeResolvedDefaults {
    return {
      databaseName: "ctxpipe",
      backupRetentionDays: sizeProfile.backupRetentionDays,
      defaultImageTag: PINNED_SERVICE_IMAGE_TAG,
    }
  }

  private resolveSizeProfile(props: CtxPipeProps): CtxPipeSizeProfile {
    const size = props.size ?? DEFAULT_SIZE
    return SIZE_PROFILES[size]
  }

  private resolveCustomDomain(
    props: CtxPipeProps,
  ): ResolvedCtxPipeCustomDomainProps {
    const { domainName, hostedZone, certificate } = props.customDomain
    if (certificate) return { domainName, hostedZone, certificate }
    if (!hostedZone)
      throw new Error(
        `customDomain: set certificate (an issued ACM certificate that covers ${domainName}) or hostedZone. Without a Route 53 zone, the stack cannot validate a new certificate.`,
      )
    return {
      domainName,
      hostedZone,
      certificate: new acm.Certificate(this, "CustomDomainCertificate", {
        domainName,
        validation: acm.CertificateValidation.fromDns(hostedZone),
      }),
    }
  }
}

/**
 * The agent settings of `props`. It throws for settings that the construct
 * refuses. The construct and `deploymentNeeds` both use it.
 */
export function resolveAgentSandboxes(props: CtxPipeProps): {
  taskSubnetCidr: string
  vaultSubnetCidr: string
  poolSize: number
  networkAllowlist: readonly string[]
} {
  // Agent Vault may connect to each address of the private subnets. In a VPC
  // of the customer, the customer selects them on purpose.
  if (props.network && !props.network.privateSubnets)
    throw new Error(
      "network.privateSubnets: select the subnets of the stack. Agent Vault may connect to each address in them, so give subnets that only ctxpipe uses.",
    )
  if (props.network && !props.network.agentSubnetCidr)
    throw new Error(
      "network.agentSubnetCidr: give a free IPv4 CIDR of the VPC, for example 10.0.80.0/23. The stack makes the subnets of the agent sandboxes and of Agent Vault there.",
    )
  const poolSize = props.agentPoolSize ?? 1
  // The backend runs at most 10 agent tasks (AGENT_TASK_LIMIT).
  if (!Number.isInteger(poolSize) || poolSize < 0 || poolSize > 10)
    throw new Error("agentPoolSize must be a whole number from 0 to 10")
  // A new VPC is 10.0.0.0/16, and its other subnets start at 10.0.0.0.
  const [taskSubnetCidr, vaultSubnetCidr] = halves(
    props.network?.agentSubnetCidr ?? "10.0.80.0/23",
  )
  const networkAllowlist = props.agentVaultNetworkAllowlist ?? []
  for (const entry of networkAllowlist)
    if (!agentVaultAllowlistEntryOk(entry))
      throw new Error(
        `agentVaultNetworkAllowlist must hold IPv4 or IPv6 addresses or CIDRs with no cloud metadata, link-local, loopback, or unspecified address; got ${JSON.stringify(entry)}`,
      )
  // Agent Vault must not dial its own address: a sandbox would reach its
  // management API through the proxy.
  const ownSubnet = networkAllowlist.find((entry) =>
    cidrsOverlap(entry, vaultSubnetCidr),
  )
  if (ownSubnet !== undefined)
    throw new Error(
      `agentVaultNetworkAllowlist: ${ownSubnet} holds addresses of the subnet of Agent Vault (${vaultSubnetCidr}); give smaller ranges`,
    )
  return {
    taskSubnetCidr,
    vaultSubnetCidr,
    poolSize,
    networkAllowlist,
  }
}

/** True when the two addresses or CIDRs have an address in common. */
function cidrsOverlap(a: string, b: string): boolean {
  const holds = (outer: string, inner: string) => {
    const [network = "", length] = outer.split("/")
    const [address = ""] = inner.split("/")
    const family = isIP(network)
    if (family !== isIP(address)) return false
    const type = family === 4 ? "ipv4" : "ipv6"
    const range = new BlockList()
    range.addSubnet(network, Number(length ?? (family === 4 ? 32 : 128)), type)
    return range.check(address, type)
  }
  return holds(a, b) || holds(b, a)
}

/** The two halves of an IPv4 CIDR: two subnets of /28 (the AWS limit) or larger. */
function halves(cidr: string): [string, string] {
  const [address = "", length = ""] = cidr.split("/")
  const prefix = Number(length)
  const start = address
    .split(".")
    .reduce((sum, octet) => sum * 256 + Number(octet), 0)
  if (
    isIP(address) !== 4 ||
    !/^\d+$/.test(length) ||
    prefix < 16 ||
    prefix > 27 ||
    start % 2 ** (32 - prefix) !== 0 ||
    // Agent Vault refuses only private addresses by itself. In another range,
    // it would dial its own address.
    !["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"].some(
      (range) => cidrsOverlap(range, cidr),
    )
  )
    throw new Error(
      `network.agentSubnetCidr must be a private IPv4 CIDR from /16 to /27, such as 10.0.80.0/23; got ${JSON.stringify(cidr)}`,
    )
  const half = (from: number) =>
    `${[24, 16, 8, 0].map((bits) => Math.floor(from / 2 ** bits) % 256).join(".")}/${prefix + 1}`
  return [half(start), half(start + 2 ** (31 - prefix))]
}

/**
 * The SES sender of `props`. It throws for a sender address outside the
 * domain. The construct and `deploymentNeeds` both use it.
 */
export function resolveEmail(
  props: Pick<CtxPipeProps, "customDomain" | "email">,
): ResolvedCtxPipeEmail {
  const zone = props.customDomain.hostedZone
  const zoneName = zone?.zoneName.replace(/\.$/, "")
  const domain = (
    props.email?.domain ??
    zoneName ??
    props.customDomain.domainName
  ).replace(/\.$/, "")
  const fromAddress = props.email?.fromAddress ?? `ctxpipe-noreply@${domain}`
  if (
    !cdk.Token.isUnresolved(domain) &&
    !cdk.Token.isUnresolved(fromAddress) &&
    !fromAddress.endsWith(`@${domain}`) &&
    !(fromAddress.includes("@") && fromAddress.endsWith(`.${domain}`))
  )
    throw new Error(
      `email.fromAddress ${JSON.stringify(fromAddress)} is not in the SES domain ${domain}: set email.domain to its domain`,
    )
  const inZone =
    zoneName !== undefined &&
    (domain === zoneName || domain.endsWith(`.${zoneName}`))
  return { domain, fromAddress, hostedZone: inZone ? zone : undefined }
}

/**
 * True when `entry` is an IPv4 or IPv6 address or CIDR that holds no cloud
 * metadata, link-local, loopback, or unspecified address.
 */
function agentVaultAllowlistEntryOk(entry: string): boolean {
  const [address = "", prefix, ...rest] = entry.split("/")
  const family = isIP(address)
  if (!family || rest.length) return false
  const type = family === 4 ? "ipv4" : "ipv6"
  const bits = prefix === undefined ? (family === 4 ? 32 : 128) : Number(prefix)
  if (
    (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) ||
    bits > (family === 4 ? 32 : 128)
  )
    return false
  const range = new BlockList()
  range.addSubnet(address, bits, type)
  const denied = new BlockList()
  const deniedSubnets = [
    ["169.254.0.0", 16, "ipv4"],
    ["fe80::", 10, "ipv6"],
    ["127.0.0.0", 8, "ipv4"],
    ["::1", 128, "ipv6"],
    ["0.0.0.0", 32, "ipv4"],
    ["::", 128, "ipv6"],
    ["169.254.169.254", 32, "ipv4"],
    ["169.254.170.2", 32, "ipv4"],
    ["fd00:ec2::254", 128, "ipv6"],
  ] as const
  for (const [network, length, networkType] of deniedSubnets)
    denied.addSubnet(network, length, networkType)
  // Reject an entry that is inside a denied range or that covers one.
  return (
    !denied.check(address, type) &&
    !deniedSubnets.some(([network, , networkType]) =>
      range.check(network, networkType),
    )
  )
}
