// The fixtures that the tests of this package share. tsconfig.json keeps
// this file out of the published lib.

import * as cdk from "aws-cdk-lib"
import type { Template } from "aws-cdk-lib/assertions"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as route53 from "aws-cdk-lib/aws-route53"

import type {
  CtxPipeCustomDomainProps,
  CtxPipeDecisionModelProps,
  CtxPipeNetworkProps,
} from "./types"

/** The Route 53 zone `example.com`, imported with no lookup. */
export function testZone(scope: cdk.Stack): route53.IHostedZone {
  return route53.HostedZone.fromHostedZoneAttributes(scope, "Zone", {
    hostedZoneId: "Z0123456789ABCDEF",
    zoneName: "example.com",
  })
}

/** The domain `app.example.com` in the zone of `testZone`. */
export function testDomain(scope: cdk.Stack): CtxPipeCustomDomainProps {
  return { domainName: "app.example.com", hostedZone: testZone(scope) }
}

/**
 * A decision model of the knowledge plane. A `bedrock` install needs one:
 * Bedrock has no decision model, and synth fails without it.
 */
export const TEST_DECISION_MODEL: CtxPipeDecisionModelProps = {
  provider: "gemini",
  apiKey: cdk.SecretValue.unsafePlainText("decision-key"),
}

export const PUBLIC_SUBNETS = ["subnet-pub-a", "subnet-pub-b"]
export const PRIVATE_SUBNETS = ["subnet-priv-a", "subnet-priv-b"]

/** A VPC of the customer with two public and two private subnets. */
export function existingVpc(scope: cdk.Stack, id = "ExistingVpc"): ec2.IVpc {
  return ec2.Vpc.fromVpcAttributes(scope, id, {
    vpcId: "vpc-0123456789abcdef0",
    vpcCidrBlock: "10.1.0.0/16",
    availabilityZones: ["us-east-1a", "us-east-1b"],
    publicSubnetIds: PUBLIC_SUBNETS,
    privateSubnetIds: PRIVATE_SUBNETS,
    privateSubnetIpv4CidrBlocks: ["10.1.2.0/24", "10.1.3.0/24"],
    privateSubnetRouteTableIds: ["rtb-priv-a", "rtb-priv-b"],
  })
}

/** The `network` of a stack in `vpc`: `existingVpc`, or another VPC of the customer. */
export function customerNetwork(vpc: ec2.IVpc): CtxPipeNetworkProps {
  return {
    vpc,
    privateSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    agentSubnetCidr: "10.1.80.0/23",
  }
}

/** The environment of the backend container, with `<secret>` for each secret. */
export function backendEnvironment(
  template: Template,
): Record<string, unknown> {
  for (const resource of Object.values(
    template.findResources("AWS::ECS::TaskDefinition"),
  )) {
    const backend = (
      resource.Properties.ContainerDefinitions as Array<{
        Name: string
        Environment?: Array<{ Name: string; Value: unknown }>
        Secrets?: Array<{ Name: string }>
      }>
    ).find((container) => container.Name === "backend")
    if (backend)
      return Object.fromEntries([
        ...(backend.Environment ?? []).map(({ Name, Value }) => [Name, Value]),
        ...(backend.Secrets ?? []).map(({ Name }) => [Name, "<secret>"]),
      ])
  }
  throw new Error("backend task definition not found")
}
