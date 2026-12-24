import * as cdk from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2"
import { Construct } from "constructs"

import type { NetworkingConstructProps, NetworkingResources } from "./contracts"

export class NetworkingConstruct extends Construct {
  public readonly resources: NetworkingResources

  public constructor(
    scope: Construct,
    id: string,
    props: NetworkingConstructProps,
  ) {
    super(scope, id)

    const vpc =
      props.network?.vpc ??
      new ec2.Vpc(this, "Vpc", {
        maxAzs: props.maxAzs,
        natGateways: props.natGateways,
        // Same-region S3 traffic (the cold parts of the knowledge store, image
        // layers) skips the NAT gateway and its per-GB charge.
        gatewayEndpoints: {
          S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
        },
        subnetConfiguration: [
          {
            name: "public",
            subnetType: ec2.SubnetType.PUBLIC,
            cidrMask: 24,
          },
          {
            name: "private",
            subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
            cidrMask: 24,
          },
        ],
      })
    const publicSubnets = props.network?.publicSubnets ?? {
      subnetType: ec2.SubnetType.PUBLIC,
    }
    const selected = props.network?.privateSubnets ?? {
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
    }
    // The first synth with `Vpc.fromLookup` has a stand-in VPC, without the
    // groups and ids of the real one. The CDK then looks it up and synths again.
    const privateSubnets = vpc.selectSubnets(selected).isPendingLookup
      ? { subnets: vpc.privateSubnets }
      : selected

    const appSecurityGroup = new ec2.SecurityGroup(this, "AppSecurityGroup", {
      vpc,
      allowAllOutbound: true,
    })
    appSecurityGroup.addIngressRule(
      appSecurityGroup,
      ec2.Port.tcp(3000),
      "Allow ECS services to reach backend on 3000",
    )
    appSecurityGroup.addIngressRule(
      appSecurityGroup,
      ec2.Port.tcp(3002),
      "Allow ECS services to reach UI on 3002",
    )
    appSecurityGroup.addIngressRule(
      appSecurityGroup,
      ec2.Port.tcp(3001),
      "Allow ECS services to reach codesearch on 3001",
    )

    const dbSecurityGroup = new ec2.SecurityGroup(this, "DbSecurityGroup", {
      vpc,
      allowAllOutbound: true,
    })
    dbSecurityGroup.addIngressRule(
      appSecurityGroup,
      ec2.Port.tcp(5432),
      "Allow PostgreSQL from ECS services",
    )

    const efsSecurityGroup = new ec2.SecurityGroup(this, "EfsSecurityGroup", {
      vpc,
      allowAllOutbound: true,
    })
    efsSecurityGroup.addIngressRule(
      appSecurityGroup,
      ec2.Port.tcp(2049),
      "Allow NFS from ECS services",
    )

    const cluster = new ecs.Cluster(this, "Cluster", {
      vpc,
      defaultCloudMapNamespace: {
        name: "ctxpipe.local",
      },
    })

    const { allowedCidrs, securityGroup } = props.loadBalancer ?? {}
    if (allowedCidrs && securityGroup)
      throw new Error(
        "loadBalancer: set allowedCidrs or securityGroup, not both. With securityGroup, add the ingress rules to it yourself.",
      )
    // The load balancer has IPv4 addresses only. CDK checks each CIDR.
    const peers = allowedCidrs?.map((cidr) => {
      if (cidr.includes(":"))
        throw new Error(
          `loadBalancer.allowedCidrs: the load balancer has IPv4 addresses only, so give IPv4 CIDRs; got ${JSON.stringify(cidr)}`,
        )
      return ec2.Peer.ipv4(cidr)
    })
    if (peers && !peers.length)
      throw new Error(
        "loadBalancer.allowedCidrs is empty; omit it to admit all addresses",
      )

    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      vpc,
      internetFacing: true,
      vpcSubnets: publicSubnets,
      securityGroup,
      // A chat stream can send no bytes for more than the AWS default of
      // 60 s during a model step or a tool run (CTX-1926). The backend
      // closes an idle connection after 255 s, so this stays below that.
      idleTimeout: cdk.Duration.seconds(240),
    })
    // Without allowedCidrs and securityGroup, the listeners admit all
    // addresses (`open`).
    const listenersOpen = !peers && !securityGroup
    for (const peer of peers ?? [])
      for (const port of [80, 443])
        alb.connections.allowFrom(
          peer,
          ec2.Port.tcp(port),
          `Allow ${port} from ${peer.uniqueId}`,
        )

    // Ingestion calls the app domain through the NAT gateway. In a VPC of the
    // customer, the customer admits its address.
    if (peers && !props.network)
      for (const subnet of vpc.publicSubnets) {
        const address = subnet.node.tryFindChild("EIP")
        if (address instanceof ec2.CfnEIP)
          alb.connections.allowFrom(
            ec2.Peer.ipv4(`${address.ref}/32`),
            ec2.Port.tcp(443),
            "Ingestion through the NAT gateway",
          )
      }

    const httpListener = alb.addListener("HttpListener", {
      port: 80,
      open: listenersOpen,
    })

    this.resources = {
      vpc,
      privateSubnets,
      appSecurityGroup,
      dbSecurityGroup,
      efsSecurityGroup,
      cluster,
      alb,
      httpListener,
      listenersOpen,
    }
  }
}
