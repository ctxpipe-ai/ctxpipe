import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import {
  AGENT_VAULT_IMAGE,
  AgentVaultConstruct,
} from "./internal/agent-vault-construct"
import {
  AGENT_TASK_LIMIT,
  AGENT_VAULT_NITRO_LIMIT_ENV,
} from "./internal/agent-vault-limits"
import { NetworkingConstruct } from "./internal/networking-construct"
import {
  customerNetwork,
  existingVpc,
  TEST_DECISION_MODEL,
  testDomain,
} from "./test-fixtures"
import type { CtxPipeNetworkProps } from "./types"

type Rule = {
  GroupId?: unknown
  SourceSecurityGroupId?: unknown
  DestinationSecurityGroupId?: unknown
  CidrIp?: string
  FromPort: number
  ToPort: number
}

/** Agent Vault alone, with a stand-in for the network of the agent tasks. */
function synth(
  network?: (stack: cdk.Stack) => CtxPipeNetworkProps,
  networkAllowlist: string[] = [],
  vaultSubnetCidr = "10.1.9.0/28",
) {
  const stack = new cdk.Stack(new cdk.App(), "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  const networking = new NetworkingConstruct(stack, "Networking", {
    network: network?.(stack),
    maxAzs: 2,
    natGateways: 1,
  }).resources
  // Synthesis refuses a listener without an action.
  networking.httpListener.addAction("Default", {
    action: elbv2.ListenerAction.fixedResponse(404),
  })
  const taskSecurityGroup = new ec2.SecurityGroup(stack, "AgentTasks", {
    vpc: networking.vpc,
    allowAllOutbound: false,
  })
  const vault = new AgentVaultConstruct(stack, "AgentVault", {
    networking,
    sandboxNetwork: {
      taskSecurityGroup,
      vaultSubnet: new ec2.Subnet(stack, "VaultSubnet", {
        vpcId: networking.vpc.vpcId,
        availabilityZone: "us-east-1a",
        cidrBlock: vaultSubnetCidr,
      }),
    },
    networkAllowlist,
  }).resources
  const template = Template.fromStack(stack)
  const names = new Map(
    (
      [
        ["vault", "AgentVaultSecurityGroup"],
        ["clients", "AgentVaultClientSecurityGroup"],
        ["agents", "AgentTasks"],
        ["app", "NetworkingAppSecurityGroup"],
      ] as const
    ).map(([name, prefix]) => {
      const id = Object.keys(
        template.findResources("AWS::EC2::SecurityGroup"),
      ).find((it) => it.startsWith(prefix))
      return [JSON.stringify({ "Fn::GetAtt": [id, "GroupId"] }), name]
    }),
  )
  const name = (group: unknown) =>
    names.get(JSON.stringify(group)) ?? JSON.stringify(group)
  /** Each rule between groups as `<group> <peer> <from>-<to>`, sorted. */
  const rules = (type: "Ingress" | "Egress") =>
    Object.values(template.findResources(`AWS::EC2::SecurityGroup${type}`))
      .map((resource) => resource.Properties as Rule)
      .map(
        (rule) =>
          `${name(rule.GroupId)} ${name(
            rule.SourceSecurityGroupId ?? rule.DestinationSecurityGroupId,
          )} ${rule.FromPort}-${rule.ToPort}`,
      )
      // The rules of the other services: a name only for the groups here.
      .filter((rule) => !/^(app|\{)/.test(rule))
      .toSorted()
  /** The rules that a group holds itself: those with an address range. */
  const ownRules = (prefix: string) => {
    const group = Object.entries(
      template.findResources("AWS::EC2::SecurityGroup"),
    ).find(([id]) => id.startsWith(prefix))
    if (!group) throw new Error(`No security group ${prefix}`)
    const { SecurityGroupIngress = [], SecurityGroupEgress = [] } = group[1]
      .Properties as {
      SecurityGroupIngress?: Rule[]
      SecurityGroupEgress?: Rule[]
    }
    return { ingress: SecurityGroupIngress, egress: SecurityGroupEgress }
  }
  const [task] = Object.values(
    template.findResources("AWS::ECS::TaskDefinition"),
  )
  if (!task) throw new Error("No task definition")
  const [container] = task.Properties.ContainerDefinitions as {
    Environment: { Name: string; Value: unknown }[]
    Secrets?: unknown
  }[]
  const environment = Object.fromEntries(
    (container?.Environment ?? []).map(({ Name, Value }) => [Name, Value]),
  )
  return { template, vault, rules, ownRules, task, container, environment }
}

describe("Agent Vault", () => {
  const stack = synth()

  it("admits the API from the backend and the worker, and only the proxy from the agent tasks", () => {
    expect(stack.rules("Ingress")).toEqual([
      "clients clients 14330-14330",
      "clients vault 14330-14330",
      "clients vault 3000-3000",
      "clients vault 32768-60999",
      "vault agents 14322-14322",
      "vault clients 14321-14321",
    ])
    expect(stack.ownRules("AgentVaultSecurityGroup").ingress).toEqual([])
    expect(stack.ownRules("AgentVaultClientSecurityGroup").ingress).toEqual([])
  })

  it("dials out only to web ports and to the callback ports of the backend and the worker", () => {
    expect(stack.rules("Egress")).toEqual([
      "agents vault 14322-14322",
      "vault clients 14330-14330",
      "vault clients 3000-3000",
      "vault clients 32768-60999",
    ])
    expect(stack.ownRules("AgentVaultSecurityGroup").egress).toEqual(
      [80, 443].map((port) =>
        expect.objectContaining({
          CidrIp: "0.0.0.0/0",
          IpProtocol: "tcp",
          FromPort: port,
          ToPort: port,
        }),
      ),
    )
  })

  it("runs one task at a time, with a name that stays", () => {
    stack.template.hasResourceProperties("AWS::ECS::Service", {
      DesiredCount: 1,
      AvailabilityZoneRebalancing: "DISABLED",
      DeploymentConfiguration: Match.objectLike({
        MinimumHealthyPercent: 0,
        MaximumPercent: 100,
      }),
      NetworkConfiguration: {
        AwsvpcConfiguration: Match.objectLike({
          AssignPublicIp: "DISABLED",
          Subnets: [{ Ref: Match.stringLikeRegexp("^VaultSubnet") }],
          SecurityGroups: [
            {
              "Fn::GetAtt": [
                Match.stringLikeRegexp("^AgentVaultSecurityGroup"),
                "GroupId",
              ],
            },
          ],
        }),
      },
    })
    stack.template.hasResourceProperties("AWS::ServiceDiscovery::Service", {
      Name: "agent-vault",
      DnsConfig: Match.objectLike({ DnsRecords: [{ TTL: 10, Type: "A" }] }),
    })
    expect(stack.vault.apiUrl).toBe("http://agent-vault.ctxpipe.local:14321")
    expect(stack.vault.proxyHost).toBe("agent-vault.ctxpipe.local")
  })

  it("runs the pinned image with a random master password, no volume and no secret", () => {
    expect(stack.container).toMatchObject({ Image: AGENT_VAULT_IMAGE })
    expect(JSON.stringify(stack.container)).toContain("/dev/urandom")
    expect(stack.container?.Secrets).toBeUndefined()
    expect(stack.task.Properties.Volumes).toBeUndefined()
  })

  it("holds the largest request bodies of all sessions at once", () => {
    const limits = AGENT_VAULT_NITRO_LIMIT_ENV
    expect(stack.environment).toMatchObject(limits)
    const vaultMiB =
      (Number(limits.AGENT_VAULT_RATELIMIT_PROXY_CONCURRENCY) *
        Number(limits.AGENT_VAULT_MAX_REQUEST_BYTES)) /
      1024 ** 2
    const memoryMiB = Number(stack.task.Properties.Memory)
    // Agent Vault took 1,757 MiB for 960 MiB of bodies, so 1.85 MiB for each.
    expect(AGENT_TASK_LIMIT * vaultMiB * 1.85).toBeLessThan(memoryMiB)
    // Each session has a second vault, for the command channel. No command has
    // its token, and it sends one batch at a time; the bodies fit all the same.
    expect(2 * AGENT_TASK_LIMIT * vaultMiB).toBeLessThan(memoryMiB)
  })

  it("may dial no private address outside the private subnets, unless the operator allows it", () => {
    const network = (scope: cdk.Stack) => customerNetwork(existingVpc(scope))
    expect(synth(network).environment.AGENT_VAULT_NETWORK_ALLOWLIST).toBe(
      "10.1.2.0/24,10.1.3.0/24",
    )
    const open = synth(network, ["192.168.40.0/24", "172.31.5.9"])
    expect(open.environment.AGENT_VAULT_NETWORK_ALLOWLIST).toBe(
      "10.1.2.0/24,10.1.3.0/24,192.168.40.0/24,172.31.5.9",
    )
    expect(open.ownRules("AgentVaultSecurityGroup").egress.slice(2)).toEqual([
      expect.objectContaining({ CidrIp: "192.168.40.0/24", IpProtocol: "tcp" }),
      expect.objectContaining({ CidrIp: "172.31.5.9/32", IpProtocol: "tcp" }),
    ])
  })

  it.each(["10.1.0.0/16", "10.1.9.8/29", "10.1.9.3", "0.0.0.0/0"])(
    "refuses the allowlist entry %s, which holds an address of its own subnet",
    (entry) => {
      expect(() => synth(undefined, [entry])).toThrow(
        /overlaps the subnet of Agent Vault/,
      )
    },
  )

  it("refuses private subnets that hold its own subnet, as a later lookup of the VPC can give", () => {
    const network = (scope: cdk.Stack) => customerNetwork(existingVpc(scope))
    expect(() => synth(network, [], "10.1.3.0/28")).toThrow(
      /network\.privateSubnets: 10\.1\.3\.0\/24 overlaps the subnet of Agent Vault/,
    )
  })

  it.each(["172.32.0.0/28", "100.128.0.0/28", "198.51.100.0/28"])(
    "refuses a subnet that is not private: %s",
    (cidr) => {
      expect(() => synth(undefined, [], cidr)).toThrow(/private range/)
    },
  )

  it("refuses a private subnet with a CIDR that only the deploy knows, which can hold its own subnet", () => {
    const network = (scope: cdk.Stack) =>
      customerNetwork(
        ec2.Vpc.fromVpcAttributes(scope, "Late", {
          vpcId: "vpc-1",
          availabilityZones: ["us-east-1a"],
          publicSubnetIds: ["subnet-public"],
          privateSubnetIds: ["subnet-private"],
          privateSubnetRouteTableIds: ["rtb-1"],
          privateSubnetIpv4CidrBlocks: [cdk.Fn.importValue("PrivateCidr")],
        }),
      )
    expect(() => synth(network)).toThrow(/as a literal value/)
  })

  it("accepts an entry beside its own subnet", () => {
    expect(() => synth(undefined, ["10.1.9.16/28"])).not.toThrow()
  })

  it("names the subnet of an existing VPC that has no CIDR", () => {
    expect(() =>
      synth((scope) =>
        customerNetwork(
          ec2.Vpc.fromVpcAttributes(scope, "NoCidr", {
            vpcId: "vpc-1",
            availabilityZones: ["us-east-1a"],
            publicSubnetIds: ["subnet-public"],
            privateSubnetIds: ["subnet-private"],
          }),
        ),
      ),
    ).toThrow(/subnet-private has no IPv4 CIDR/)
  })
})

describe("Agent Vault in the complete stack", () => {
  const app = new cdk.Stack(new cdk.App(), "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(app, "CtxPipe", {
    customDomain: testDomain(app),
    modelProvider: { kind: "bedrock", models: { fast: "openai.gpt-5.5" } },
    decisionModel: TEST_DECISION_MODEL,
  })
  const template = Template.fromStack(app)
  const groupId = (prefix: string) => {
    const ids = Object.keys(
      template.findResources("AWS::EC2::SecurityGroup"),
    ).filter((id) => id.startsWith(prefix))
    expect(ids, prefix).toHaveLength(1)
    return ids[0] as string
  }
  const vault = groupId("CtxPipeAgentVaultSecurityGroup")
  const clients = groupId("CtxPipeAgentVaultClientSecurityGroup")

  it("is admitted by no group but that of the backend and the worker", () => {
    const admitting = Object.values(
      template.findResources("AWS::EC2::SecurityGroupIngress"),
    )
      .filter((rule) =>
        JSON.stringify(rule.Properties.SourceSecurityGroupId).includes(vault),
      )
      .map((rule) => rule.Properties.GroupId["Fn::GetAtt"][0])
    expect(new Set(admitting)).toEqual(new Set([clients]))
    // Nor by a rule that a group holds itself.
    expect(
      JSON.stringify(template.findResources("AWS::EC2::SecurityGroup")),
    ).not.toContain(`"${vault}","GroupId"`)
  })

  it("carries only its own group, in a subnet that it may not dial", () => {
    const [service] = Object.entries(
      template.findResources("AWS::ECS::Service"),
    )
      .filter(([id]) => id.startsWith("CtxPipeAgentVault"))
      .map(([, resource]) => resource)
    const network = service?.Properties.NetworkConfiguration.AwsvpcConfiguration
    expect(network.SecurityGroups).toEqual([
      { "Fn::GetAtt": [vault, "GroupId"] },
    ])
    expect(network.Subnets).toHaveLength(1)
    // It waits for the way out of its subnet, to pull its image.
    expect(service?.DependsOn).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/VaultSubnetRouteTableAssociation/),
      ]),
    )
    const subnet =
      template.findResources("AWS::EC2::Subnet")[network.Subnets[0].Ref]
    const cidr = subnet?.Properties.CidrBlock
    expect(cidr).toMatch(/^10\./)
    const [environment] = Object.entries(
      template.findResources("AWS::ECS::TaskDefinition"),
    )
      .filter(([id]) => id.startsWith("CtxPipeAgentVault"))
      .map(
        ([, task]) =>
          task.Properties.ContainerDefinitions[0].Environment as {
            Name: string
            Value: unknown
          }[],
      )
    const allowlist = environment?.find(
      ({ Name }) => Name === "AGENT_VAULT_NETWORK_ALLOWLIST",
    )?.Value
    expect(JSON.stringify(allowlist)).not.toContain(network.Subnets[0].Ref)
    expect(JSON.stringify(allowlist)).not.toContain(cidr)
  })
})
