import type * as cdk from "aws-cdk-lib"
import type * as autoscaling from "aws-cdk-lib/aws-autoscaling"
import type * as acm from "aws-cdk-lib/aws-certificatemanager"
import type * as cloudwatch from "aws-cdk-lib/aws-cloudwatch"
import type * as ec2 from "aws-cdk-lib/aws-ec2"
import type * as ecs from "aws-cdk-lib/aws-ecs"
import type * as efs from "aws-cdk-lib/aws-efs"
import type * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2"
import type * as iam from "aws-cdk-lib/aws-iam"
import type * as rds from "aws-cdk-lib/aws-rds"
import type * as route53 from "aws-cdk-lib/aws-route53"
import type * as s3 from "aws-cdk-lib/aws-s3"
import type * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import type { IDependable } from "constructs"

import type {
  ResolvedDecisionModelConfig,
  ResolvedModelProviderConfig,
} from "../model-provider"
import type {
  CtxPipeConnectorSecretsProps,
  CtxPipeDecisionModelProps,
  CtxPipeLoadBalancerProps,
  CtxPipeNetworkProps,
  CtxPipeOtelProps,
} from "../types"
import type { CtxPipeSize } from "../types"

export interface ResolvedCtxPipeCustomDomainProps {
  readonly domainName: string
  /** Absent when the DNS of the domain is not in Route 53 (external DNS). */
  readonly hostedZone?: route53.IHostedZone
  readonly certificate: acm.ICertificate
}

/** The SES sender of the stack. */
export interface ResolvedCtxPipeEmail {
  /** The SES domain identity. */
  readonly domain: string
  readonly fromAddress: string
  /** The hosted zone that holds `domain`; absent: `DnsRecords` gives the DKIM records. */
  readonly hostedZone?: route53.IHostedZone
}

/** A DNS record that a DNS admin writes (the output `DnsRecords`). */
interface CtxPipeDnsRecord {
  readonly name: string
  readonly type: "CNAME"
  readonly value: string
}

export interface CtxPipeResolvedDefaults {
  readonly databaseName: string
  readonly backupRetentionDays: number
  readonly defaultImageTag: string
}

interface CtxPipeTaskSize {
  readonly cpu: number
  readonly memoryLimitMiB: number
}

interface CtxPipeServiceScaleProfile {
  readonly backendDesiredCount: number
  readonly workerDesiredCount: number
  readonly uiDesiredCount: number
  readonly codesearchDesiredCount: number
}

export interface CtxPipeSizeProfile {
  readonly size: CtxPipeSize
  readonly network: {
    readonly maxAzs: number
    readonly natGateways: number
  }
  readonly database: {
    readonly auroraInstanceClass: ec2.InstanceClass
    readonly auroraInstanceSize: ec2.InstanceSize
  }
  readonly tasks: {
    readonly backend: CtxPipeTaskSize
    readonly worker: CtxPipeTaskSize
    readonly ui: CtxPipeTaskSize
    readonly codesearch: CtxPipeTaskSize
    readonly migrate: CtxPipeTaskSize
  }
  readonly services: CtxPipeServiceScaleProfile
  readonly concurrency: {
    readonly openWorkflowConcurrency: number
    readonly codesearchIndexerConcurrency: number
    readonly codesearchIndexPipelineConcurrency: number
  }
  readonly backupRetentionDays: number
  readonly sandboxHost: CtxPipeSandboxHostProfile
  readonly knowledgeStore: CtxPipeKnowledgeStoreProfile
}

interface CtxPipeKnowledgeStoreProfile {
  /** A Graviton (arm64) type. */
  readonly instanceType: ec2.InstanceType
  /** The EBS volume of the hot parts and the cache of the cold parts. */
  readonly dataVolumeSizeGiB: number
}

interface CtxPipeSandboxHostProfile {
  readonly instanceType: ec2.InstanceType
  readonly dockerVolumeSizeGiB: number
  /** Checked entries that Agent Vault may dial, after the backend subnets. */
  readonly agentVaultNetworkAllowlist?: readonly string[]
}

export interface NetworkingResources {
  readonly vpc: ec2.IVpc
  /** The subnets of everything but the load balancer. */
  readonly privateSubnets: ec2.SubnetSelection
  readonly appSecurityGroup: ec2.SecurityGroup
  readonly dbSecurityGroup: ec2.SecurityGroup
  readonly efsSecurityGroup: ec2.SecurityGroup
  readonly cluster: ecs.Cluster
  readonly alb: elbv2.ApplicationLoadBalancer
  readonly httpListener: elbv2.ApplicationListener
  /** True when the listeners admit all addresses (no `loadBalancer` limit). */
  readonly listenersOpen: boolean
}

export interface DataPlaneResources {
  readonly dbCluster: rds.DatabaseCluster
  readonly dbCredentialsSecret: secretsmanager.Secret
  readonly codesearchFileSystem: efs.FileSystem
  readonly codesearchAccessPoint: efs.IAccessPoint
}

export interface SecretsResources {
  readonly authSecret: secretsmanager.Secret
  /** The backend and the worker sign the codesearch tokens with it. */
  readonly codesearchTokenPrivateKeySecret: secretsmanager.Secret
  /** codesearch verifies its tokens with them. */
  readonly codesearchTokenPublicKeysSecret: secretsmanager.Secret
  /** Writes the key pair once; must run before the services start. */
  readonly codesearchTokenKeysWriter: cdk.CustomResource
  /**
   * Owner `DATABASE_URL` for the migrate task (Aurora master `ctxpipe`). Task
   * definitions from before the app role read it too, so it never holds the
   * app URL: a rollback to them must see every row.
   */
  readonly databaseUrlSecret: secretsmanager.Secret
  /** Runtime `DATABASE_URL` for backend/worker/codesearch (`ctxpipe_app`). */
  readonly runtimeDatabaseUrlSecret: secretsmanager.Secret
  /** Login password for `ctxpipe_app`; generated once, never rotated by deploy. */
  readonly appDatabaseCredentialsSecret: secretsmanager.Secret
  /** Writes the owner URL before migrate. */
  readonly databaseUrlWriter: cdk.CustomResource
  /** Writes the runtime `ctxpipe_app` URL; must run after migrate. */
  readonly runtimeDatabaseUrlWriter: cdk.CustomResource
  readonly modelProviderSecret?: secretsmanager.Secret
  readonly decisionModelSecret?: secretsmanager.Secret
  /** The DKIM records that are not in a hosted zone of the stack. */
  readonly externalDkimRecords: CtxPipeDnsRecord[]
  readonly connectorSecret?: secretsmanager.Secret
  readonly connectorEnv: Record<string, ecs.Secret>
  /** `CLICKHOUSE_URL` of each ClickHouse user, written at deploy. */
  readonly clickhouseAdminUrlSecret: secretsmanager.Secret
  readonly clickhouseReaderUrlSecret: secretsmanager.Secret
  readonly clickhouseWriterUrlSecret: secretsmanager.Secret
  /** Write the three ClickHouse URLs; must run before migrate. */
  readonly clickhouseUrlWriters: cdk.CustomResource[]
}

export interface TaskDefinitionsResources {
  readonly backendTask: ecs.FargateTaskDefinition
  readonly workerTask: ecs.FargateTaskDefinition
  readonly uiTask: ecs.FargateTaskDefinition
  readonly codesearchTask: ecs.FargateTaskDefinition
  readonly migrateTask: ecs.FargateTaskDefinition
}

export interface ServiceResources {
  readonly backendService: ecs.FargateService
  readonly workerService: ecs.FargateService
  readonly uiService: ecs.FargateService
  readonly codesearchService: ecs.FargateService
}

export interface SandboxHostResources {
  readonly autoScalingGroup: autoscaling.AutoScalingGroup
  /** Docker API client; the only group sandboxes may call back. */
  readonly backendSecurityGroup: ec2.SecurityGroup
  /** Docker API client only. */
  readonly workerSecurityGroup: ec2.SecurityGroup
  readonly clientTlsSecret: secretsmanager.Secret
  /** `DOCKER_HOST` for the clients. */
  readonly dockerHost: string
  /** Agent Vault on the host: the API for backend and worker. */
  readonly agentVaultAddress: string
  /** The generated owner password that backend and worker log in with. */
  readonly agentVaultOwnerSecret: secretsmanager.Secret
  readonly alarms: cloudwatch.Alarm[]
}

/**
 * The agent sandboxes (ADR-082): each chat or ingest session in an ECS task
 * of its own, in a Nitro sandbox. The brokers are the backend and the worker.
 * `CtxPipe` makes the parts in this order: the task definitions of the
 * services (their roles are the broker roles), the network, Agent Vault, the
 * agent tasks. Then it gives the two brokers their rights and settings.
 */
export interface AgentSandboxNetworkConstructProps {
  readonly networking: NetworkingResources
  /** The task roles of the backend and the worker: only their presigned URLs pass the S3 endpoint. */
  readonly brokerRoles: readonly iam.IRole[]
  /** The IPv4 CIDR of the agent task subnet: a free range of the VPC. */
  readonly taskSubnetCidr: string
}

export interface AgentSandboxNetworkResources {
  /**
   * The agent task subnet: no default route. In the zone of `instanceSubnet`.
   * Its network ACL drops each private range, except the proxy port of Agent
   * Vault (14322) in the private subnets of the stack.
   */
  readonly taskSubnetId: string
  /**
   * The first private subnet of the stack, for the Managed Instances. ECS
   * gives a task its interface in the zone of its instance.
   */
  readonly instanceSubnet: ec2.ISubnet
  /**
   * The group of the agent tasks: nothing in; out only 443 to S3. The Agent
   * Vault construct adds the one rule to its proxy port.
   */
  readonly taskSecurityGroup: ec2.SecurityGroup
  /** The config objects and the start markers of the agent tasks. */
  readonly configBucket: s3.Bucket
  /** The S3 gateway endpoint of the agent task subnet. */
  readonly s3EndpointId: string
}

export interface AgentVaultConstructProps {
  readonly networking: NetworkingResources
  readonly sandboxNetwork: AgentSandboxNetworkResources
}

export interface AgentVaultResources {
  readonly service: ecs.FargateService
  /** `AGENT_VAULT_ADDR`: the API, for the backend and the worker. */
  readonly apiUrl: string
  /** `AGENT_VAULT_SANDBOX_PROXY_HOST`: the Cloud Map name of the service. */
  readonly proxyHost: string
  /**
   * The backend and the worker join it: the clients of the API, and the only
   * targets of the callbacks of the sandboxes (3000, 14330 and the ephemeral
   * ports). Its members also reach each other on 14330 (the channel hop).
   */
  readonly clientSecurityGroup: ec2.SecurityGroup
  /** `AGENT_VAULT_OWNER_PASSWORD`: the whole secret string. */
  readonly ownerSecret: secretsmanager.Secret
}

export interface AgentTasksConstructProps {
  readonly networking: NetworkingResources
  readonly sandboxNetwork: AgentSandboxNetworkResources
  readonly defaultImageTag: string
}

export interface AgentTasksResources {
  /** The cluster of the agent tasks only. */
  readonly cluster: ecs.Cluster
  readonly capacityProviderName: string
  /** The family: the rights of the brokers name each revision of it. */
  readonly taskFamily: string
  /** The revision of this deploy: `arn:…:task-definition/<family>:<n>`. */
  readonly taskDefinitionArn: string
  /** It only pulls the image: it has no right of its own. */
  readonly executionRole: iam.IRole
  /**
   * At a delete of the stack, it stops the agent tasks after the brokers are
   * gone: the services of the brokers depend on it.
   */
  readonly cleanup: IDependable
}

/** What `grantAgentBroker(role, target)` needs (`agent-broker-rights.ts`). */
export interface AgentBrokerTarget {
  readonly tasks: AgentTasksResources
  readonly network: AgentSandboxNetworkResources
}

export interface KnowledgeStoreResources {
  readonly autoScalingGroup: autoscaling.AutoScalingGroup
  /** The volume of the ClickHouse data. A new, empty volume needs migrate again. */
  readonly dataVolumeId: string
  /**
   * EC2 status checks of the host, by group, and a mutation that is pending
   * for an hour or more; no actions.
   */
  readonly alarms: cloudwatch.Alarm[]
  /** The backend, the worker and the migrate task join it to reach ClickHouse. */
  readonly clientSecurityGroup: ec2.SecurityGroup
  /** The host name of ClickHouse in the cluster's private DNS namespace. */
  readonly host: string
  readonly port: number
  readonly database: string
  /** Migrate only: it makes the two other users. */
  readonly admin: ClickHouseUser
  /** The backend (ADR-066 decision 9). */
  readonly reader: ClickHouseUser
  /** The worker. */
  readonly writer: ClickHouseUser
}

export interface ClickHouseUser {
  readonly username: string
  /** Generated `{ username, password }`. */
  readonly credentialsSecret: secretsmanager.Secret
}

export interface IngressResources {
  readonly appUrl: string
}

export interface MigrateOnDeployResources {
  readonly migrateResource: cdk.CustomResource
}

export interface NetworkingConstructProps {
  /** The VPC of the stack; absent for a new VPC. */
  readonly network?: CtxPipeNetworkProps
  readonly loadBalancer?: CtxPipeLoadBalancerProps
  /** The size of a new VPC. */
  readonly maxAzs: number
  readonly natGateways: number
}

export interface DataPlaneConstructProps {
  readonly networking: NetworkingResources
  readonly defaults: CtxPipeResolvedDefaults
  readonly sizeProfile: CtxPipeSizeProfile
}

export interface SecretsConstructProps {
  readonly dataPlane: DataPlaneResources
  readonly databaseName: string
  /** OpenAI-like model provider only; Bedrock uses IAM on the task role. */
  readonly modelProviderApiKey?: cdk.SecretValue
  /** The decision model, when `decisionModel` is set: its key and where the key goes. */
  readonly decisionModel?: CtxPipeDecisionModelProps
  readonly email: ResolvedCtxPipeEmail
  readonly connectorSecrets?: CtxPipeConnectorSecretsProps
  readonly knowledgeStore: KnowledgeStoreResources
}

export interface KnowledgeStoreConstructProps extends CtxPipeKnowledgeStoreProfile {
  readonly networking: NetworkingResources
}

export interface SandboxHostConstructProps extends CtxPipeSandboxHostProfile {
  readonly networking: NetworkingResources
}

export interface TaskDefinitionsConstructProps {
  readonly networking: NetworkingResources
  readonly dataPlane: DataPlaneResources
  readonly secrets: SecretsResources
  readonly customDomain: ResolvedCtxPipeCustomDomainProps
  readonly email: ResolvedCtxPipeEmail
  readonly resolvedModel: ResolvedModelProviderConfig
  readonly resolvedDecisionModel?: ResolvedDecisionModelConfig
  readonly defaultImageTag: string
  readonly sizeProfile: CtxPipeSizeProfile
  readonly otel?: CtxPipeOtelProps
  /** `GITHUB_APP_SLUG` of the backend: the operator's GitHub App. */
  readonly githubAppSlug?: string
  /** Absent when the host is turned off. */
  readonly sandboxHost?: SandboxHostResources
  readonly knowledgeStore: KnowledgeStoreResources
}

export interface ServicesConstructProps {
  readonly networking: NetworkingResources
  readonly tasks: TaskDefinitionsResources
  readonly sizeProfile: CtxPipeSizeProfile
  readonly migrateDependency?: IDependable
  readonly codesearchEfsMountDependency?: IDependable
  /** Absent when the host is turned off. */
  readonly sandboxHost?: SandboxHostResources
  readonly knowledgeStore: KnowledgeStoreResources
}

export interface IngressConstructProps {
  readonly networking: NetworkingResources
  readonly backendService: ecs.FargateService
  readonly customDomain: ResolvedCtxPipeCustomDomainProps
}

export interface MigrateOnDeployConstructProps {
  readonly networking: NetworkingResources
  readonly dataPlane: DataPlaneResources
  readonly tasks: TaskDefinitionsResources
  readonly secrets: SecretsResources
  readonly knowledgeStore: KnowledgeStoreResources
}

export interface OutputsConstructProps {
  readonly appUrl: string
  readonly albDnsName: string
  readonly databaseUrlSecretArn: string
  readonly modelProviderSecretArn?: string
  readonly connectorSecretArn?: string
  /** The records for the DNS admin; the output is absent when it is empty. */
  readonly dnsRecords: CtxPipeDnsRecord[]
  readonly sandboxHostAutoScalingGroupName?: string
  readonly knowledgeStoreAutoScalingGroupName: string
}
