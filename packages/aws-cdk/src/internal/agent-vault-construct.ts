import * as cdk from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import { Construct } from "constructs"

import { AGENT_VAULT_RATE_LIMIT_ENV } from "./agent-vault-limits"
import type { AgentVaultConstructProps, AgentVaultResources } from "./contracts"

/** Agent Vault's API, for the backend and the worker only. */
const AGENT_VAULT_API_PORT = 14321
/** Its proxy, for the agent tasks only. */
export const AGENT_VAULT_PROXY_PORT = 14322
/** The port of the command channel of the agent tasks (ADR-082 decision 3). */
const CHANNEL_PORT = 14330
/**
 * The ports that a sandbox calls back through the proxy: the model proxy on
 * the backend's port, the command channel, and the tool bridge of a turn, which
 * listens on a port that Linux picks (`ip_local_port_range`).
 */
const CALLBACK_PORTS = [
  ec2.Port.tcp(3000),
  ec2.Port.tcp(CHANNEL_PORT),
  ec2.Port.tcpRange(32768, 60999),
]

/**
 * The Agent Vault image: the pin of Compose and `scripts/ci/service-pins.json`
 * (a root test keeps them equal).
 */
export const AGENT_VAULT_IMAGE =
  "infisical/agent-vault:0.40.2@sha256:d09894c86c9b8df64ea37442ace9907dcdf82dabd2730b78b9e0c4c5e070e79a"

/**
 * Agent Vault, the only way out of the agent sandboxes (ADR-049, ADR-082
 * decision 4): one Fargate task that adds the credentials of a run in flight.
 *
 * It keeps no data: each vault lives as long as its run, and the backend
 * registers the owner again on an empty instance. So the task makes a random
 * master password at each start. The runs that are open when ECS replaces the
 * task fail.
 */
export class AgentVaultConstruct extends Construct {
  public readonly resources: AgentVaultResources

  public constructor(
    scope: Construct,
    id: string,
    props: AgentVaultConstructProps & {
      /** Checked entries that the proxy may dial, after the private subnets. */
      readonly networkAllowlist?: readonly string[]
    },
  ) {
    super(scope, id)
    const { vpc, cluster, privateSubnets } = props.networking
    const { taskSecurityGroup } = props.sandboxNetwork
    const networkAllowlist = props.networkAllowlist ?? []

    // The private subnets also hold the database, ClickHouse, EFS and the other
    // services, and the network allowlist below admits these subnets. So the
    // egress rules of this group keep the proxy away from them. The group must
    // never be in the app security group or in an ingress rule of these stores.
    const securityGroup = new ec2.SecurityGroup(this, "SecurityGroup", {
      vpc,
      description: "ctxpipe Agent Vault",
      allowAllOutbound: false,
    })
    // Egress comes from the app security group that the services also carry.
    const clientSecurityGroup = new ec2.SecurityGroup(
      this,
      "ClientSecurityGroup",
      {
        vpc,
        description:
          "ctxpipe backend and worker: Agent Vault API and sandbox callbacks",
        allowAllOutbound: false,
      },
    )
    securityGroup.addIngressRule(
      clientSecurityGroup,
      ec2.Port.tcp(AGENT_VAULT_API_PORT),
      "Agent Vault API from backend and worker",
    )
    securityGroup.addIngressRule(
      taskSecurityGroup,
      ec2.Port.tcp(AGENT_VAULT_PROXY_PORT),
      "Agent Vault proxy from the agent tasks",
    )
    taskSecurityGroup.addEgressRule(
      securityGroup,
      ec2.Port.tcp(AGENT_VAULT_PROXY_PORT),
      "Agent Vault proxy",
    )
    for (const port of [80, 443])
      securityGroup.addEgressRule(
        ec2.Peer.anyIpv4(),
        ec2.Port.tcp(port),
        "Git hosts and the other hosts that a sandbox may reach",
      )
    // A private git server of the operator can listen on another port.
    for (const entry of networkAllowlist)
      securityGroup.addEgressRule(
        allowlistPeer(entry),
        ec2.Port.allTcp(),
        "agentVaultNetworkAllowlist",
      )
    for (const port of CALLBACK_PORTS) {
      securityGroup.addEgressRule(
        clientSecurityGroup,
        port,
        "Sandbox callbacks to backend and worker",
      )
      clientSecurityGroup.addIngressRule(
        securityGroup,
        port,
        "Sandbox callbacks from Agent Vault",
      )
    }
    clientSecurityGroup.addIngressRule(
      clientSecurityGroup,
      ec2.Port.tcp(CHANNEL_PORT),
      "A command to the task that holds the channel of its session",
    )

    // Backend and worker log in with it: the first login registers the owner.
    const ownerSecret = new secretsmanager.Secret(this, "OwnerSecret", {
      description: "ctxpipe Agent Vault: owner password for backend and worker",
      generateSecretString: { excludePunctuation: true, passwordLength: 40 },
    })

    // The memory holds the open vaults and the request bodies of all sessions.
    const task = new ecs.FargateTaskDefinition(this, "Task", {
      cpu: 256,
      memoryLimitMiB: 2048,
    })
    task.addContainer("agent-vault", {
      image: ecs.ContainerImage.fromRegistry(AGENT_VAULT_IMAGE),
      entryPoint: ["sh", "-ec"],
      command: [
        [
          'AGENT_VAULT_MASTER_PASSWORD="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d " \\n")"',
          "export AGENT_VAULT_MASTER_PASSWORD",
          `exec agent-vault server --host 0.0.0.0 --port ${AGENT_VAULT_API_PORT}`,
        ].join("\n"),
      ],
      environment: {
        AGENT_VAULT_TELEMETRY: "false",
        // Not debug, which writes a line for each proxied request.
        AGENT_VAULT_LOG_LEVEL: "info",
        ...AGENT_VAULT_RATE_LIMIT_ENV,
        // Agent Vault holds a request body without a length in memory. With
        // 256 requests at once, one vault holds at most 1.5 GiB of the task.
        // The largest bodies of a run are its model calls and the batches of
        // the command channel (below 4 MiB).
        AGENT_VAULT_MAX_REQUEST_BYTES: "6291456",
        // The only private addresses that the proxy may dial: for the
        // callbacks to the backend and the worker, and those of the operator.
        AGENT_VAULT_NETWORK_ALLOWLIST: [
          ...vpc.selectSubnets(privateSubnets).subnets.map(subnetCidr),
          ...networkAllowlist,
        ].join(","),
      },
      portMappings: [
        { containerPort: AGENT_VAULT_API_PORT },
        { containerPort: AGENT_VAULT_PROXY_PORT },
      ],
      healthCheck: {
        command: [
          "CMD-SHELL",
          `wget -qO /dev/null http://127.0.0.1:${AGENT_VAULT_API_PORT}/health || exit 1`,
        ],
        interval: cdk.Duration.seconds(10),
        startPeriod: cdk.Duration.seconds(30),
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "ctxpipe-agent-vault" }),
    })

    const service = new ecs.FargateService(this, "Service", {
      cluster,
      taskDefinition: task,
      desiredCount: 1,
      // Never two tasks at once: each one knows only its own vaults.
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      // ECS refuses AZ rebalancing when maxHealthyPercent is 100 or less.
      availabilityZoneRebalancing: ecs.AvailabilityZoneRebalancing.DISABLED,
      circuitBreaker: { rollback: true },
      assignPublicIp: false,
      securityGroups: [securityGroup],
      vpcSubnets: privateSubnets,
      // The name stays when ECS replaces the task. The agent tasks look it up
      // with the resolver of the VPC.
      cloudMapOptions: {
        name: "agent-vault",
        dnsTtl: cdk.Duration.seconds(10),
      },
    })

    const namespace = cluster.defaultCloudMapNamespace
    if (!namespace) throw new Error("The cluster has no Cloud Map namespace")
    const host = `agent-vault.${namespace.namespaceName}`
    this.resources = {
      service,
      apiUrl: `http://${host}:${AGENT_VAULT_API_PORT}`,
      proxyHost: host,
      clientSecurityGroup,
      ownerSecret,
    }
  }
}

/** An IPv4 or IPv6 address or CIDR as the peer of a rule. */
function allowlistPeer(entry: string): ec2.IPeer {
  const v6 = entry.includes(":")
  const cidr = entry.includes("/") ? entry : `${entry}/${v6 ? 128 : 32}`
  return v6 ? ec2.Peer.ipv6(cidr) : ec2.Peer.ipv4(cidr)
}

function subnetCidr(subnet: ec2.ISubnet): string {
  // An imported subnet throws when it has no CIDR.
  try {
    return subnet.ipv4CidrBlock
  } catch {
    throw new Error(
      `network.privateSubnets: subnet ${subnet.subnetId} has no IPv4 CIDR, which Agent Vault needs. Import the VPC with Vpc.fromLookup, or give the CIDRs (privateSubnetIpv4CidrBlocks, or ipv4CidrBlock of Subnet.fromSubnetAttributes).`,
    )
  }
}
