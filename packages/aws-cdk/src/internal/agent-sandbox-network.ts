import * as cdk from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as iam from "aws-cdk-lib/aws-iam"
import * as s3 from "aws-cdk-lib/aws-s3"
import * as cr from "aws-cdk-lib/custom-resources"
import { Construct, DependencyGroup } from "constructs"

import { AGENT_VAULT_PROXY_PORT, PRIVATE_RANGES } from "./agent-vault-construct"
import type {
  AgentSandboxNetworkConstructProps,
  AgentSandboxNetworkResources,
} from "./contracts"

/**
 * The network of the agent tasks (ADR-082 decision 4). A session reaches two
 * things: the objects of the config bucket that a broker signed a URL for,
 * and the proxy of Agent Vault.
 *
 * - The subnet has its own route table with no default route. It is not in the
 *   subnet configuration of the VPC: the S3 endpoint of the VPC has no policy.
 * - Its own S3 endpoint passes only the presigned URLs of the brokers.
 * - The network ACL drops the VPC and each private range, except the proxy
 *   port to the subnet of Agent Vault. It does not act inside the subnet, so
 *   the security group, with no inbound rule, keeps one session from another.
 *
 * Agent Vault has a subnet of its own. It may dial the private subnets, so in
 * one of them a session could reach its API through its proxy.
 */
export class AgentSandboxNetworkConstruct extends Construct {
  public readonly resources: AgentSandboxNetworkResources

  public constructor(
    scope: Construct,
    id: string,
    props: AgentSandboxNetworkConstructProps,
  ) {
    super(scope, id)
    const { vpc, privateSubnets } = props.networking
    const stack = cdk.Stack.of(this)
    const [instanceSubnet] = vpc.selectSubnets(privateSubnets).subnets
    if (!instanceSubnet)
      throw new Error("The agent sandboxes need a private subnet of the stack")

    const subnet = new ec2.Subnet(this, "Subnet", {
      vpcId: vpc.vpcId,
      cidrBlock: props.taskSubnetCidr,
      availabilityZone: instanceSubnet.availabilityZone,
      mapPublicIpOnLaunch: false,
    })

    const vaultSubnet = this.vaultSubnet(props, instanceSubnet)

    const acl = new ec2.NetworkAcl(this, "Acl", {
      vpc,
      subnetSelection: { subnets: [subnet] },
    })
    const entry = (
      name: string,
      direction: ec2.TrafficDirection,
      ruleNumber: number,
      ruleAction: ec2.Action,
      cidr: string,
      traffic: ec2.AclTraffic,
    ) =>
      acl.addEntry(name, {
        direction,
        ruleNumber,
        ruleAction,
        cidr: ec2.AclCidr.ipv4(cidr),
        traffic,
      })
    const { EGRESS, INGRESS } = ec2.TrafficDirection
    entry(
      "VaultOut",
      EGRESS,
      10,
      ec2.Action.ALLOW,
      props.vaultSubnetCidr,
      ec2.AclTraffic.tcpPort(AGENT_VAULT_PROXY_PORT),
    )
    // The replies go to the port that the session dialed from: a network ACL
    // keeps no state, and matches no source port.
    entry(
      "VaultIn",
      INGRESS,
      10,
      ec2.Action.ALLOW,
      props.vaultSubnetCidr,
      ec2.AclTraffic.tcpPortRange(1024, 65535),
    )
    for (const [name, direction] of [
      ["Out", EGRESS],
      ["In", INGRESS],
    ] as const) {
      // A VPC can have a range that is not private.
      for (const [i, cidr] of [vpcCidr(vpc), ...PRIVATE_RANGES].entries())
        entry(
          `Drop${name}${i}`,
          direction,
          100 + 10 * i,
          ec2.Action.DENY,
          cidr,
          ec2.AclTraffic.allTraffic(),
        )
      // S3 has public addresses. The route table has a route to nothing else.
      entry(
        `Rest${name}`,
        direction,
        200,
        ec2.Action.ALLOW,
        "0.0.0.0/0",
        ec2.AclTraffic.allTraffic(),
      )
    }

    const configBucket = new s3.Bucket(this, "ConfigBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // The brokers delete the objects; this is the second guard.
      lifecycleRules: [{ expiration: cdk.Duration.days(1) }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    })

    const s3Endpoint = new ec2.GatewayVpcEndpoint(this, "S3Endpoint", {
      vpc,
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnets: [subnet] }],
    })
    const brokerArns = props.brokerRoles.map((role) => role.roleArn)
    // Without a policy, an endpoint passes each bucket of each account.
    s3Endpoint.addToPolicy(
      new iam.PolicyStatement({
        sid: "AgentConfigObjects",
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:GetObject", "s3:PutObject"],
        resources: [configBucket.arnForObjects("*")],
        conditions: {
          StringEquals: {
            "aws:PrincipalAccount": stack.account,
            "aws:ResourceAccount": stack.account,
          },
          ArnEquals: {
            "aws:PrincipalArn": brokerArns,
          },
        },
      }),
    )
    // A config object holds the credentials of a session, so other roles of the
    // account cannot read it. A presigned URL has the role of its broker.
    configBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "ObjectsOnlyForTheBrokers",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:GetObject*", "s3:PutObject"],
        resources: [configBucket.arnForObjects("*")],
        conditions: { ArnNotEquals: { "aws:PrincipalArn": brokerArns } },
      }),
    )
    // A delete ends a session that starts. At a delete of the stack, the
    // auto-delete resource empties the bucket while this policy is in place.
    configBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "DeleteOnlyForTheBrokersAndTheCleanup",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:DeleteObject*"],
        resources: [configBucket.arnForObjects("*")],
        conditions: {
          ArnNotEquals: {
            "aws:PrincipalArn": [...brokerArns, autoDeleteRoleArn(stack)],
          },
        },
      }),
    )
    // A presigned URL works only from the agent subnet. The calls of the
    // brokers themselves sign a header, and can come through a NAT gateway.
    configBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "PresignedOnlyFromTheAgentSubnet",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:*"],
        resources: [configBucket.bucketArn, configBucket.arnForObjects("*")],
        conditions: {
          StringEquals: { "s3:authType": "REST-QUERY-STRING" },
          StringNotEquals: { "aws:SourceVpce": s3Endpoint.vpcEndpointId },
        },
      }),
    )

    const taskSecurityGroup = new ec2.SecurityGroup(this, "TaskSecurityGroup", {
      vpc,
      description: "ctxpipe agent sessions: out to S3 and Agent Vault only",
      allowAllOutbound: false,
    })
    // CloudFormation does not give the prefix list of a gateway endpoint.
    const s3PrefixList = new cr.AwsCustomResource(this, "S3PrefixList", {
      onUpdate: {
        service: "EC2",
        action: "describeManagedPrefixLists",
        parameters: {
          Filters: [
            {
              Name: "prefix-list-name",
              Values: [`com.amazonaws.${stack.region}.s3`],
            },
          ],
        },
        outputPaths: ["PrefixLists.0.PrefixListId"],
        physicalResourceId: cr.PhysicalResourceId.of("s3-prefix-list"),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ["ec2:DescribeManagedPrefixLists"],
          resources: ["*"],
        }),
      ]),
      installLatestAwsSdk: false,
    })
    taskSecurityGroup.addEgressRule(
      ec2.Peer.prefixList(
        s3PrefixList.getResponseField("PrefixLists.0.PrefixListId"),
      ),
      ec2.Port.tcp(443),
      "S3 through the endpoint of the agent subnet",
    )

    this.resources = {
      taskSubnetId: subnet.subnetId,
      vaultSubnet,
      instanceSubnet,
      taskSecurityGroup,
      configBucket,
      ready: new DependencyGroup(
        subnet,
        acl,
        s3Endpoint,
        taskSecurityGroup,
        configBucket,
      ),
    }
  }

  /** The subnet of Agent Vault, with the way out of `instanceSubnet`. */
  private vaultSubnet(
    { networking, vaultSubnetCidr }: AgentSandboxNetworkConstructProps,
    instanceSubnet: ec2.ISubnet,
  ): ec2.ISubnet {
    const { availabilityZone } = instanceSubnet
    // An imported subnet can have no route table id, against its type.
    const routeTableId: string | undefined =
      instanceSubnet.routeTable.routeTableId
    if (!routeTableId)
      throw new Error(
        `network.privateSubnets: subnet ${instanceSubnet.subnetId} has no route table id, which the subnet of Agent Vault needs. Import the VPC with Vpc.fromLookup, or give the ids (privateSubnetRouteTableIds, or routeTableId of Subnet.fromSubnetAttributes).`,
      )
    // `ec2.Subnet` always makes a route table of its own.
    const { ref: subnetId } = new ec2.CfnSubnet(this, "VaultSubnetResource", {
      vpcId: networking.vpc.vpcId,
      cidrBlock: vaultSubnetCidr,
      availabilityZone,
      mapPublicIpOnLaunch: false,
      tags: [{ key: "Name", value: `${this.node.path}/VaultSubnet` }],
    })
    const subnet = ec2.Subnet.fromSubnetAttributes(this, "VaultSubnet", {
      subnetId,
      availabilityZone,
      ipv4CidrBlock: vaultSubnetCidr,
      routeTableId,
    })
    // In the scope of the subnet: what depends on the subnet waits for its
    // way out.
    new ec2.CfnSubnetRouteTableAssociation(subnet, "RouteTableAssociation", {
      subnetId,
      routeTableId,
    })
    return subnet
  }
}

function vpcCidr(vpc: ec2.IVpc): string {
  // An imported VPC throws when it has no CIDR.
  try {
    return vpc.vpcCidrBlock
  } catch {
    throw new Error(
      `network.vpc: VPC ${vpc.vpcId} has no IPv4 CIDR, which the network of the agent sandboxes needs. Import the VPC with Vpc.fromLookup, or give vpcCidrBlock.`,
    )
  }
}

/** The role of the one provider of `autoDeleteObjects` in the stack. */
function autoDeleteRoleArn(stack: cdk.Stack): string {
  const provider = stack.node.findChild(
    "Custom::S3AutoDeleteObjectsCustomResourceProvider",
  )
  if (!(provider instanceof cdk.CustomResourceProviderBase))
    throw new Error("The CDK has no provider for autoDeleteObjects")
  return provider.roleArn
}
