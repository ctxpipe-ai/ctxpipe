import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2"
import * as iam from "aws-cdk-lib/aws-iam"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { grantAgentBroker } from "./internal/agent-broker-rights"
import { AgentSandboxNetworkConstruct } from "./internal/agent-sandbox-network"
import { NetworkingConstruct } from "./internal/networking-construct"
import { TEST_DECISION_MODEL, testDomain } from "./test-fixtures"
import type { CtxPipeNetworkProps } from "./types"

// The isolation of the agent tasks in the network, and the rights of their
// brokers. Each test compares the complete list, so an extra route, rule or
// right fails it.

type Ref = { Ref: string }
type WithPolicy = { PolicyDocument: { Statement: { Effect: string }[] } }
type Association = { SubnetId: Ref; RouteTableId: unknown }
type AclEntry = {
  Egress: boolean
  RuleNumber: number
  RuleAction: string
  Protocol: number
  CidrBlock: unknown
  PortRange?: { From: number; To: number }
}

const ACCOUNT = "111111111111"
const REGION = "us-east-1"
const TASK_CIDR = "10.0.80.0/24"
const VAULT_CIDR = "10.0.81.0/24"

function synth(
  taskSubnetCidr = TASK_CIDR,
  vaultSubnetCidr = VAULT_CIDR,
  network?: (stack: cdk.Stack) => CtxPipeNetworkProps,
) {
  const stack = new cdk.Stack(new cdk.App(), "Test", {
    env: { account: ACCOUNT, region: REGION },
  })
  const networking = new NetworkingConstruct(stack, "Networking", {
    network: network?.(stack),
    maxAzs: 2,
    natGateways: 1,
  }).resources
  // CDK refuses a listener with no action.
  networking.httpListener.addAction("Default", {
    action: elbv2.ListenerAction.fixedResponse(404),
  })
  const role = (id: string) =>
    new iam.Role(stack, id, {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
    })
  const broker = role("Backend")
  const sandbox = new AgentSandboxNetworkConstruct(stack, "Sandbox", {
    networking,
    brokerRoles: [broker, role("Worker")],
    taskSubnetCidr,
    vaultSubnetCidr,
  }).resources
  grantAgentBroker(broker, {
    network: sandbox,
    tasks: {
      cluster: new ecs.Cluster(stack, "AgentCluster", {
        vpc: networking.vpc,
        clusterName: "agents",
      }),
      capacityProviderName: "nitro",
      taskFamily: "agent-sandbox",
      executionRole: iam.Role.fromRoleArn(
        stack,
        "Execution",
        `arn:aws:iam::${ACCOUNT}:role/execution`,
      ),
    },
  })
  const template = Template.fromStack(stack)
  /** The resources of a type, with their logical ids. */
  const all = <T = Record<string, unknown>>(type: string) =>
    Object.entries(template.findResources(type)).map(
      ([id, resource]): T & { id: string } => ({ id, ...resource.Properties }),
    )
  const named = <T = Record<string, unknown>>(type: string, prefix: string) => {
    const [found, ...others] = all<T>(type).filter(({ id }) =>
      id.startsWith(prefix),
    )
    if (!found || others.length)
      throw new Error(`Expected one ${type} ${prefix}`)
    return found
  }
  return { all, named, sandbox, stack, template }
}

const { all, named, sandbox, stack, template } = synth()
const subnet = named("AWS::EC2::Subnet", "SandboxSubnet")
const routeTable = named("AWS::EC2::RouteTable", "SandboxSubnet")
const endpoint = named<WithPolicy>("AWS::EC2::VPCEndpoint", "SandboxS3Endpoint")
const bucket = named("AWS::S3::Bucket", "SandboxConfigBucket")
const bucketArn = { "Fn::GetAtt": [bucket.id, "Arn"] }
const objectsArn = { "Fn::Join": ["", [bucketArn, "/*"]] }

/** The entries of the network ACL as `rule action protocol cidr ports`. */
function aclEntries(entries: AclEntry[], egress: boolean) {
  return entries
    .filter((entry) => entry.Egress === egress)
    .sort((a, b) => a.RuleNumber - b.RuleNumber)
    .map((entry) => [
      entry.RuleNumber,
      entry.RuleAction,
      entry.Protocol,
      entry.CidrBlock,
      ...(entry.PortRange ? [entry.PortRange.From, entry.PortRange.To] : []),
    ])
}

describe("the network of the agent tasks", () => {
  it("has a subnet in the zone of the instances, with no public address", () => {
    expect(subnet).toMatchObject({
      CidrBlock: TASK_CIDR,
      MapPublicIpOnLaunch: false,
    })
    const instances = all("AWS::EC2::Subnet").find(
      ({ id }) => stack.resolve(sandbox.instanceSubnet.subnetId).Ref === id,
    )
    expect(subnet.AvailabilityZone).toEqual(instances?.AvailabilityZone)
  })

  it("has no route but the one of its own S3 endpoint", () => {
    expect(
      all<Association>("AWS::EC2::SubnetRouteTableAssociation").filter(
        ({ SubnetId }) => SubnetId.Ref === subnet.id,
      ),
    ).toEqual([
      expect.objectContaining({ RouteTableId: { Ref: routeTable.id } }),
    ])
    expect(
      all<{ RouteTableId: Ref }>("AWS::EC2::Route").filter(
        ({ RouteTableId }) => RouteTableId.Ref === routeTable.id,
      ),
    ).toEqual([])
    expect(
      all<{ RouteTableIds?: Ref[] }>("AWS::EC2::VPCEndpoint")
        .filter(({ RouteTableIds }) =>
          RouteTableIds?.some((table) => table.Ref === routeTable.id),
        )
        .map(({ id, RouteTableIds }) => [id, RouteTableIds]),
    ).toEqual([[endpoint.id, [{ Ref: routeTable.id }]]])
  })

  const brokerArns = ["Backend", "Worker"].map((role) => ({
    "Fn::GetAtt": [named("AWS::IAM::Role", role).id, "Arn"],
  }))

  it("passes through the S3 endpoint only the config objects, signed by a broker", () => {
    expect(endpoint.PolicyDocument.Statement).toEqual([
      {
        Sid: "AgentConfigObjects",
        Effect: "Allow",
        Principal: { AWS: "*" },
        Action: ["s3:GetObject", "s3:PutObject"],
        Resource: objectsArn,
        Condition: {
          StringEquals: {
            "aws:PrincipalAccount": ACCOUNT,
            "aws:ResourceAccount": ACCOUNT,
          },
          ArnEquals: { "aws:PrincipalArn": brokerArns },
        },
      },
    ])
  })

  it("drops the VPC and each private range, except the proxy port of Agent Vault", () => {
    const acl = named("AWS::EC2::NetworkAcl", "SandboxAcl")
    expect(
      all("AWS::EC2::SubnetNetworkAclAssociation").map((association) => [
        association.SubnetId,
        association.NetworkAclId,
      ]),
    ).toEqual([[{ Ref: subnet.id }, { Ref: acl.id }]])
    const vpc = {
      "Fn::GetAtt": [named("AWS::EC2::VPC", "Networking").id, "CidrBlock"],
    }
    const drops = [
      [100, "deny", -1, vpc],
      [110, "deny", -1, "10.0.0.0/8"],
      [120, "deny", -1, "172.16.0.0/12"],
      [130, "deny", -1, "192.168.0.0/16"],
      [140, "deny", -1, "100.64.0.0/10"],
      [200, "allow", -1, "0.0.0.0/0"],
    ]
    const entries = all<AclEntry>("AWS::EC2::NetworkAclEntry")
    expect(aclEntries(entries, true)).toEqual([
      [10, "allow", 6, VAULT_CIDR, 14322, 14322],
      ...drops,
    ])
    expect(aclEntries(entries, false)).toEqual([
      [10, "allow", 6, VAULT_CIDR, 1024, 65535],
      ...drops,
    ])
  })

  it("gives Agent Vault a subnet of its own, with the way out of the instances", () => {
    const vault = named("AWS::EC2::Subnet", "SandboxVaultSubnet")
    expect(vault).toMatchObject({
      CidrBlock: VAULT_CIDR,
      AvailabilityZone: subnet.AvailabilityZone,
      MapPublicIpOnLaunch: false,
    })
    expect(stack.resolve(sandbox.vaultSubnet.subnetId)).toEqual({
      Ref: vault.id,
    })
    expect(
      all<Association>("AWS::EC2::SubnetRouteTableAssociation")
        .filter(({ SubnetId }) => SubnetId.Ref === vault.id)
        .map(({ RouteTableId }) => RouteTableId),
    ).toEqual([stack.resolve(sandbox.instanceSubnet.routeTable.routeTableId)])
  })

  it("has a group with nothing in, and out only 443 to S3", () => {
    const group = named("AWS::EC2::SecurityGroup", "SandboxTaskSecurityGroup")
    const prefixList = named("Custom::AWS", "SandboxS3PrefixList")
    expect(group.SecurityGroupIngress).toBeUndefined()
    expect(group.SecurityGroupEgress ?? []).toEqual([])
    const ofGroup = (type: string) =>
      all<{ GroupId: { "Fn::GetAtt"?: string[] } }>(type).filter(
        ({ GroupId }) => GroupId["Fn::GetAtt"]?.[0] === group.id,
      )
    expect(ofGroup("AWS::EC2::SecurityGroupIngress")).toEqual([])
    expect(ofGroup("AWS::EC2::SecurityGroupEgress")).toEqual([
      {
        id: expect.any(String),
        GroupId: { "Fn::GetAtt": [group.id, "GroupId"] },
        Description: "S3 through the endpoint of the agent subnet",
        IpProtocol: "tcp",
        FromPort: 443,
        ToPort: 443,
        DestinationPrefixListId: {
          "Fn::GetAtt": [prefixList.id, "PrefixLists.0.PrefixListId"],
        },
      },
    ])
    expect(JSON.stringify(prefixList)).toContain(`com.amazonaws.${REGION}.s3`)
  })

  it("keeps the config bucket private, for a day, its objects for the brokers, and its presigned URLs in the subnet", () => {
    expect(bucket).toMatchObject({
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LifecycleConfiguration: {
        Rules: [{ ExpirationInDays: 1, Status: "Enabled" }],
      },
    })
    // The role of the function that empties the bucket at a delete.
    const [cleanup] = Object.values(
      template.findResources("Custom::S3AutoDeleteObjects"),
    )
    const cleanupFunction = cleanup?.Properties.ServiceToken["Fn::GetAtt"][0]
    const cleanupRole = template.findResources("AWS::Lambda::Function")[
      cleanupFunction
    ]?.Properties.Role
    expect(cleanupRole).toEqual({
      "Fn::GetAtt": [expect.stringContaining("AutoDelete"), "Arn"],
    })
    // It runs while the policy, with its allow, is in place.
    expect(cleanup?.DependsOn).toEqual([
      named("AWS::S3::BucketPolicy", "SandboxConfigBucket").id,
    ])
    const denies = named<WithPolicy>(
      "AWS::S3::BucketPolicy",
      "SandboxConfigBucket",
    ).PolicyDocument.Statement.filter(({ Effect }) => Effect === "Deny")
    const deny = {
      Effect: "Deny",
      Principal: { AWS: "*" },
      Action: "s3:*",
      Resource: [bucketArn, objectsArn],
    }
    expect(denies).toEqual([
      { ...deny, Condition: { Bool: { "aws:SecureTransport": "false" } } },
      {
        ...deny,
        Sid: "ObjectsOnlyForTheBrokers",
        Action: ["s3:GetObject*", "s3:PutObject"],
        Resource: objectsArn,
        Condition: { ArnNotEquals: { "aws:PrincipalArn": brokerArns } },
      },
      {
        ...deny,
        Sid: "DeleteOnlyForTheBrokersAndTheCleanup",
        Action: "s3:DeleteObject*",
        Resource: objectsArn,
        Condition: {
          ArnNotEquals: { "aws:PrincipalArn": [...brokerArns, cleanupRole] },
        },
      },
      {
        ...deny,
        Sid: "PresignedOnlyFromTheAgentSubnet",
        Condition: {
          StringEquals: { "s3:authType": "REST-QUERY-STRING" },
          StringNotEquals: { "aws:SourceVpce": { Ref: endpoint.id } },
        },
      },
    ])
  })

  const customerNetwork =
    (privateSubnetRouteTableIds?: string[], vpcCidrBlock?: string) =>
    (scope: cdk.Stack) => ({
      vpc: ec2.Vpc.fromVpcAttributes(scope, "Vpc", {
        vpcId: "vpc-1",
        vpcCidrBlock,
        availabilityZones: ["us-east-1b"],
        publicSubnetIds: ["subnet-public"],
        privateSubnetIds: ["subnet-private"],
        privateSubnetIpv4CidrBlocks: ["11.1.2.0/24"],
        privateSubnetRouteTableIds,
      }),
      privateSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      agentSubnetCidr: "11.1.80.0/23",
    })

  it("in a VPC of the customer, drops its range and uses the route table of its private subnet", () => {
    const customer = synth(
      "11.1.80.0/24",
      "11.1.81.0/24",
      customerNetwork(["rtb-private"], "11.1.0.0/16"),
    )
    for (const [prefix, CidrBlock] of [
      ["SandboxSubnet", "11.1.80.0/24"],
      ["SandboxVaultSubnet", "11.1.81.0/24"],
    ] as const)
      expect(customer.named("AWS::EC2::Subnet", prefix)).toMatchObject({
        VpcId: "vpc-1",
        CidrBlock,
        AvailabilityZone: "us-east-1b",
      })
    expect(
      customer.named<Association>(
        "AWS::EC2::SubnetRouteTableAssociation",
        "SandboxVaultSubnet",
      ).RouteTableId,
    ).toBe("rtb-private")
    expect(
      aclEntries(
        customer.all<AclEntry>("AWS::EC2::NetworkAclEntry"),
        true,
      ).slice(0, 2),
    ).toEqual([
      [10, "allow", 6, "11.1.81.0/24", 14322, 14322],
      [100, "deny", -1, "11.1.0.0/16"],
    ])
  })

  it("refuses a private subnet with no route table id", () => {
    expect(() =>
      synth(
        "11.1.80.0/24",
        "11.1.81.0/24",
        customerNetwork(undefined, "11.1.0.0/16"),
      ),
    ).toThrow(/subnet subnet-private has no route table id/)
  })

  it("refuses a VPC with no CIDR", () => {
    expect(() =>
      synth("11.1.80.0/24", "11.1.81.0/24", customerNetwork(["rtb-private"])),
    ).toThrow(/VPC vpc-1 has no IPv4 CIDR/)
  })
})

describe("the services of the brokers", () => {
  it("start only when the task subnet is isolated", () => {
    const scope = new cdk.Stack(new cdk.App(), "Test", {
      env: { account: ACCOUNT, region: REGION },
    })
    new CtxPipe(scope, "CtxPipe", {
      customDomain: testDomain(scope),
      modelProvider: { kind: "bedrock" },
      decisionModel: TEST_DECISION_MODEL,
    })
    const { Resources } = Template.fromStack(scope).toJSON() as {
      Resources: Record<string, { Type: string; DependsOn?: string[] }>
    }
    const isolation = Object.keys(Resources).filter((id) =>
      /^CtxPipeAgentSandboxNetwork(Subnet|Acl|S3Endpoint|TaskSecurityGroup|ConfigBucket)/.test(
        id,
      ),
    )
    expect(new Set(isolation.map((id) => Resources[id]?.Type))).toEqual(
      new Set([
        "AWS::EC2::Subnet",
        "AWS::EC2::RouteTable",
        "AWS::EC2::SubnetRouteTableAssociation",
        "AWS::EC2::NetworkAcl",
        "AWS::EC2::NetworkAclEntry",
        "AWS::EC2::SubnetNetworkAclAssociation",
        "AWS::EC2::VPCEndpoint",
        "AWS::EC2::SecurityGroup",
        "AWS::EC2::SecurityGroupEgress",
        "AWS::S3::Bucket",
        "AWS::S3::BucketPolicy",
        "Custom::S3AutoDeleteObjects",
      ]),
    )
    const brokers = Object.entries(Resources).filter(
      ([id, { Type }]) =>
        Type === "AWS::ECS::Service" &&
        /^CtxPipeServices(Backend|Worker)/.test(id),
    )
    expect(brokers).toHaveLength(2)
    // The cleanup is between them: at a delete, the brokers go, then all agent
    // tasks stop, and only then their isolation goes.
    const [cleanup, ...others] = Object.keys(Resources).filter((id) =>
      id.startsWith("CtxPipeAgentTasksStopTasksOnDelete"),
    )
    expect(others).toEqual([])
    for (const [, { DependsOn }] of brokers)
      expect(DependsOn).toContain(cleanup)
    expect(Resources[cleanup ?? ""]?.DependsOn).toEqual(
      expect.arrayContaining(isolation),
    )
  })
})

describe("the rights of an agent broker", () => {
  it("name only its cluster, family, tag, execution role and bucket", () => {
    const arn = (resource: unknown[]) => ({
      "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ...resource]],
    })
    const ecsPrefix = `:ecs:${REGION}:${ACCOUNT}:`
    const cluster = named("AWS::ECS::Cluster", "AgentCluster")
    const inCluster = {
      ArnEquals: { "ecs:cluster": { "Fn::GetAtt": [cluster.id, "Arn"] } },
    }
    const taskArns = arn([`${ecsPrefix}task/`, { Ref: cluster.id }, "/*"])
    const requestTag = { "aws:RequestTag/ctxpipe:sandbox": "agent" }
    const policy = named<WithPolicy>("AWS::IAM::Policy", "BackendDefaultPolicy")
    expect(policy.PolicyDocument.Statement).toEqual([
      {
        Sid: "AgentRunTask",
        Effect: "Allow",
        Action: "ecs:RunTask",
        Resource: arn([`${ecsPrefix}task-definition/agent-sandbox:*`]),
        Condition: {
          ...inCluster,
          "ForAllValues:ArnEquals": {
            "ecs:capacity-provider": arn([
              `${ecsPrefix}capacity-provider/nitro`,
            ]),
          },
          Null: { "ecs:capacity-provider": "false" },
          "ForAllValues:StringEquals": { "aws:TagKeys": "ctxpipe:sandbox" },
          StringEquals: requestTag,
        },
      },
      {
        Sid: "AgentTagAtRunTask",
        Effect: "Allow",
        Action: "ecs:TagResource",
        Resource: taskArns,
        Condition: {
          StringEquals: { "ecs:CreateAction": "RunTask", ...requestTag },
          "ForAllValues:StringEquals": { "aws:TagKeys": "ctxpipe:sandbox" },
        },
      },
      {
        Sid: "AgentTasks",
        Effect: "Allow",
        Action: ["ecs:DescribeTasks", "ecs:StopTask"],
        Resource: taskArns,
        Condition: {
          StringEquals: { "ecs:ResourceTag/ctxpipe:sandbox": "agent" },
        },
      },
      {
        Sid: "AgentTaskList",
        Effect: "Allow",
        Action: "ecs:ListTasks",
        Resource: "*",
        Condition: inCluster,
      },
      {
        Sid: "AgentPassExecutionRole",
        Effect: "Allow",
        Action: "iam:PassRole",
        Resource: `arn:aws:iam::${ACCOUNT}:role/execution`,
        Condition: {
          StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" },
        },
      },
      {
        Sid: "AgentConfigObjects",
        Effect: "Allow",
        Action: ["s3:DeleteObject", "s3:GetObject", "s3:PutObject"],
        Resource: objectsArn,
      },
      {
        Sid: "AgentConfigList",
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: bucketArn,
      },
    ])
  })
})
