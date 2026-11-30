import { isIP } from "node:net"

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
    const privateSubnets = props.network?.privateSubnets ?? {
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
    }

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
    const peers = allowedCidrs?.map(loadBalancerPeer)
    if (peers && !peers.length)
      throw new Error(
        "loadBalancer.allowedCidrs is empty; omit it to admit all addresses",
      )

    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      vpc,
      internetFacing: true,
      vpcSubnets: publicSubnets,
      securityGroup,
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

    const httpListener = alb.addListener("HttpListener", {
      port: 80,
      open: listenersOpen,
    })

    this.resources = {
      vpc,
      publicSubnets,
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

/**
 * The peer of one entry of `loadBalancer.allowedCidrs`: an IPv4 or IPv6
 * CIDR. It throws for another value.
 */
function loadBalancerPeer(cidr: string): ec2.IPeer {
  const [address = "", prefix, ...rest] = cidr.split("/")
  const family = isIP(address)
  if (
    family &&
    !rest.length &&
    prefix !== undefined &&
    /^\d{1,3}$/.test(prefix) &&
    Number(prefix) <= (family === 4 ? 32 : 128)
  )
    return family === 4 ? ec2.Peer.ipv4(cidr) : ec2.Peer.ipv6(cidr)
  throw new Error(
    `loadBalancer.allowedCidrs must hold IPv4 or IPv6 CIDRs such as 203.0.113.0/24; got ${JSON.stringify(cidr)}`,
  )
}
