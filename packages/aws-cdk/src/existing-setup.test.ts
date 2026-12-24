import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import * as acm from "aws-cdk-lib/aws-certificatemanager"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import {
  backendEnvironment,
  customerNetwork,
  existingVpc,
  PRIVATE_SUBNETS,
  PUBLIC_SUBNETS,
  TEST_DECISION_MODEL,
  testZone,
} from "./test-fixtures"
import type { CtxPipeProps } from "./types"

// The two paths of the construct (ADR-076 decision 7.1): a new VPC with a
// Route 53 zone, and a VPC, a certificate and a DNS that the customer has.

function newTestStack(): cdk.Stack {
  return new cdk.Stack(new cdk.App(), "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
}

const CERTIFICATE_ARN = "arn:aws:acm:us-east-1:123456789012:certificate/example"

function synth(props: (stack: cdk.Stack) => Partial<CtxPipeProps>): {
  template: Template
  ctxpipe: CtxPipe
} {
  const stack = newTestStack()
  const own = props(stack)
  const ctxpipe = new CtxPipe(stack, "CtxPipe", {
    modelProvider: { kind: "bedrock" },
    decisionModel: TEST_DECISION_MODEL,
    ...own,
    customDomain: own.customDomain ?? {
      domainName: "app.example.com",
      hostedZone: testZone(stack),
    },
  })
  return { template: Template.fromStack(stack), ctxpipe }
}

/** The external setup: an existing VPC, a certificate, and no zone. */
function external(
  stack: cdk.Stack,
  more: Partial<CtxPipeProps> = {},
): Partial<CtxPipeProps> {
  return {
    network: customerNetwork(existingVpc(stack)),
    customDomain: {
      domainName: "app.example.com",
      certificate: acm.Certificate.fromCertificateArn(
        stack,
        "Certificate",
        CERTIFICATE_ARN,
      ),
    },
    ...more,
  }
}

/**
 * The value of the output `DnsRecords`, with `<LogicalId.Attribute>` for
 * each value that CloudFormation knows only at deploy.
 */
function dnsRecords(template: Template): DnsRecord[] | undefined {
  const outputs = template.toJSON().Outputs as Record<
    string,
    { Value: unknown }
  >
  const entry = Object.entries(outputs).find(([key]) =>
    key.includes("DnsRecords"),
  )
  if (!entry) return undefined
  const text = (node: unknown): string => {
    if (typeof node === "string") return node
    const join = field(node, "Fn::Join")
    if (
      Array.isArray(join) &&
      typeof join[0] === "string" &&
      Array.isArray(join[1])
    )
      return join[1].map(text).join(join[0])
    const attribute = field(node, "Fn::GetAtt")
    if (
      Array.isArray(attribute) &&
      attribute.every((part) => typeof part === "string")
    )
      return `<${attribute.join(".")}>`
    throw new Error(`no text for ${JSON.stringify(node)}`)
  }
  const records: unknown = JSON.parse(text(entry[1].Value))
  if (!Array.isArray(records) || !records.every(isDnsRecord))
    throw new Error(
      `DnsRecords is not a list of records: ${JSON.stringify(records)}`,
    )
  return records
}

type DnsRecord = { name: string; type: string; value: string }

function field(node: unknown, key: string): unknown {
  return typeof node === "object" && node !== null
    ? new Map(Object.entries(node)).get(key)
    : undefined
}

function isDnsRecord(record: unknown): record is DnsRecord {
  return ["name", "type", "value"].every(
    (key) => typeof field(record, key) === "string",
  )
}

/** The subnets of each ECS service of the template. */
function serviceSubnets(template: Template): unknown[] {
  return Object.entries(template.findResources("AWS::ECS::Service"))
    .filter(([id]) => !id.startsWith("CtxPipeAgentVault"))
    .map(
      ([, service]) =>
        service.Properties.NetworkConfiguration.AwsvpcConfiguration.Subnets,
    )
}

describe("a new VPC with a hosted zone", () => {
  const { template, ctxpipe } = synth(() => ({}))

  it("makes the VPC, the certificate, the alias records and the DKIM records in the zone", () => {
    template.resourceCountIs("AWS::EC2::VPC", 1)
    template.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: "app.example.com",
      DomainValidationOptions: [
        { DomainName: "app.example.com", HostedZoneId: "Z0123456789ABCDEF" },
      ],
    })
    for (const type of ["A", "AAAA"])
      template.hasResourceProperties("AWS::Route53::RecordSet", {
        Name: "app.example.com.",
        Type: type,
        HostedZoneId: "Z0123456789ABCDEF",
      })
    template.hasResourceProperties("AWS::SES::EmailIdentity", {
      EmailIdentity: "example.com",
    })
    expect(
      Object.values(
        template.findResources("AWS::Route53::RecordSet", {
          Properties: { Type: "CNAME" },
        }),
      ),
    ).toHaveLength(3)
    expect(dnsRecords(template)).toBeUndefined()
  })

  it("makes no hosted zone lookup, no IAM user and no SMTP secret", () => {
    template.resourceCountIs("AWS::IAM::User", 0)
    template.resourceCountIs("AWS::IAM::AccessKey", 0)
    expect(JSON.stringify(template.toJSON())).not.toContain("getHostedZone")
    const environment = backendEnvironment(template)
    expect(environment.SMTP_CONNECTION_URL).toBeUndefined()
    expect(Object.keys(template.toJSON().Outputs)).not.toContainEqual(
      expect.stringContaining("Smtp"),
    )
  })

  it("sends mail through the SES API with the task role of the backend only", () => {
    const environment = backendEnvironment(template)
    expect(environment.EMAIL_TRANSPORT).toBe("ses")
    expect(environment.EMAIL_FROM_ADDRESS).toBe("ctxpipe-noreply@example.com")
    const sendPolicies = Object.values(
      template.findResources("AWS::IAM::Policy", {
        Properties: {
          PolicyDocument: {
            Statement: Match.arrayWith([
              Match.objectLike({
                Action: ["ses:SendEmail", "ses:SendRawEmail"],
                Condition: {
                  StringEquals: {
                    "ses:FromAddress": "ctxpipe-noreply@example.com",
                  },
                },
              }),
            ]),
          },
        },
      }),
    )
    expect(sendPolicies).toHaveLength(1)
    expect(JSON.stringify(sendPolicies[0].Properties.Roles)).toContain(
      "BackendTask",
    )
  })

  it("admits all addresses to the load balancer", () => {
    template.hasResourceProperties("AWS::EC2::SecurityGroup", {
      SecurityGroupIngress: Match.arrayWith([
        Match.objectLike({ CidrIp: "0.0.0.0/0", FromPort: 80 }),
        Match.objectLike({ CidrIp: "0.0.0.0/0", FromPort: 443 }),
      ]),
    })
  })

  it("gives the VPC, the load balancer and the cluster", () => {
    expect(ctxpipe.vpc).toBeInstanceOf(ec2.Vpc)
    expect(ctxpipe.loadBalancer.loadBalancerDnsName).toBeDefined()
    expect(ctxpipe.cluster.vpc).toBe(ctxpipe.vpc)
  })
})

describe("an existing VPC with a certificate and no hosted zone", () => {
  const { template, ctxpipe } = synth((stack) => external(stack))

  it("makes no VPC, no certificate and no DNS record", () => {
    template.resourceCountIs("AWS::EC2::VPC", 0)
    template.resourceCountIs("AWS::EC2::NatGateway", 0)
    template.resourceCountIs("AWS::CertificateManager::Certificate", 0)
    template.resourceCountIs("AWS::Route53::RecordSet", 0)
    template.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
      Port: 443,
      Certificates: [{ CertificateArn: CERTIFICATE_ARN }],
    })
    expect(ctxpipe.vpc.vpcId).toBe("vpc-0123456789abcdef0")
  })

  it("puts the load balancer in the public subnets, and everything else in the private subnets", () => {
    template.hasResourceProperties(
      "AWS::ElasticLoadBalancingV2::LoadBalancer",
      { Subnets: PUBLIC_SUBNETS },
    )
    expect(serviceSubnets(template)).toEqual(Array(4).fill(PRIVATE_SUBNETS))
    template.hasResourceProperties("AWS::RDS::DBSubnetGroup", {
      SubnetIds: PRIVATE_SUBNETS,
    })
    const mountTargets = Object.values(
      template.findResources("AWS::EFS::MountTarget"),
    ).map((target) => target.Properties.SubnetId)
    expect(mountTargets.sort()).toEqual(PRIVATE_SUBNETS)
    const groups = Object.values(
      template.findResources("AWS::AutoScaling::AutoScalingGroup"),
    ).map((group) => group.Properties.VPCZoneIdentifier)
    // The knowledge store stays in the zone of its volume, the first one.
    expect(groups).toEqual([[PRIVATE_SUBNETS[0]]])
    const migrate = Object.values(
      template.findResources("AWS::CloudFormation::CustomResource"),
    ).find((resource) => resource.Properties.SubnetIds)
    expect(migrate?.Properties.SubnetIds).toEqual(PRIVATE_SUBNETS)
  })

  it("verifies the app domain in SES, and gives the domain and DKIM records in DnsRecords", () => {
    template.hasResourceProperties("AWS::SES::EmailIdentity", {
      EmailIdentity: "app.example.com",
    })
    expect(backendEnvironment(template).EMAIL_FROM_ADDRESS).toBe(
      "ctxpipe-noreply@app.example.com",
    )
    const records = dnsRecords(template)
    expect(records).toHaveLength(4)
    expect(records?.[0]).toEqual({
      name: "app.example.com",
      type: "CNAME",
      value: expect.stringMatching(/^<CtxPipeNetworkingAlb\w+\.DNSName>$/),
    })
    for (const index of [1, 2, 3])
      expect(records?.[index]).toEqual({
        name: expect.stringMatching(
          new RegExp(`\\.DkimDNSTokenName${index}>$`),
        ),
        type: "CNAME",
        value: expect.stringMatching(
          new RegExp(`\\.DkimDNSTokenValue${index}>$`),
        ),
      })
  })
})

describe("the other inputs", () => {
  it("synths before the CDK has looked up the VPC, also with a subnet group that only the real VPC has", () => {
    const app = new cdk.App()
    const stack = new cdk.Stack(app, "TestStack", {
      env: { account: "123456789012", region: "us-east-1" },
    })
    const vpc = ec2.Vpc.fromLookup(stack, "Vpc", { vpcId: "vpc-1" })
    new CtxPipe(stack, "CtxPipe", {
      modelProvider: { kind: "bedrock" },
      decisionModel: TEST_DECISION_MODEL,
      ...external(stack, {
        network: {
          vpc,
          privateSubnets: { subnetGroupName: "ctxpipe" },
          agentSubnetCidr: "10.20.80.0/23",
        },
      }),
    } as CtxPipeProps)
    // The CDK looks up what is missing, and synths again.
    expect(app.synth().manifest.missing).toEqual([
      expect.objectContaining({ provider: "vpc-provider" }),
    ])
  })

  it("uses the subnets that the props select", () => {
    const { template } = synth((stack) =>
      external(stack, {
        network: {
          vpc: existingVpc(stack, "SelectedVpc"),
          agentSubnetCidr: "10.1.80.0/23",
          privateSubnets: {
            subnets: [
              ec2.Subnet.fromSubnetAttributes(stack, "OnlySubnet", {
                subnetId: "subnet-ctxpipe",
                availabilityZone: "us-east-1a",
                ipv4CidrBlock: "10.1.9.0/24",
                routeTableId: "rtb-ctxpipe",
              }),
            ],
          },
        },
      }),
    )

    for (const subnets of serviceSubnets(template))
      expect(subnets).toEqual(["subnet-ctxpipe"])
    expect(JSON.stringify(template.toJSON())).toContain(
      '{"Name":"AGENT_VAULT_NETWORK_ALLOWLIST","Value":"10.1.9.0/24"}',
    )
  })

  it("admits only allowedCidrs to the load balancer, on ports 80 and 443", () => {
    const { template } = synth((stack) =>
      external(stack, {
        loadBalancer: { allowedCidrs: ["203.0.113.0/24", "198.51.100.0/24"] },
      }),
    )
    const [group] = Object.values(
      template.findResources("AWS::EC2::SecurityGroup", {
        Properties: { GroupDescription: Match.stringLikeRegexp("Alb") },
      }),
    )
    if (!group) throw new Error("no security group of the load balancer")
    const rules = (
      group.Properties.SecurityGroupIngress as Array<Record<string, unknown>>
    ).map((rule) => `${rule.CidrIp ?? rule.CidrIpv6}:${rule.FromPort}`)
    expect(rules.sort()).toEqual([
      "198.51.100.0/24:443",
      "198.51.100.0/24:80",
      "203.0.113.0/24:443",
      "203.0.113.0/24:80",
    ])
  })

  it("admits the NAT gateway of a new VPC with allowedCidrs, because ingestion calls the app domain through it", () => {
    const { template } = synth((stack) => ({
      ...external(stack, {
        loadBalancer: { allowedCidrs: ["203.0.113.0/24"] },
      }),
      network: undefined,
    }))
    const nat = Object.keys(template.findResources("AWS::EC2::EIP"))
    expect(nat).toHaveLength(1)
    template.hasResourceProperties("AWS::EC2::SecurityGroup", {
      GroupDescription: Match.stringLikeRegexp("Alb"),
      SecurityGroupIngress: Match.arrayWith([
        Match.objectLike({
          CidrIp: { "Fn::Join": ["", [{ Ref: nat[0] }, "/32"]] },
          FromPort: 443,
          ToPort: 443,
        }),
      ]),
    })
  })

  it("adds no ingress rule to a load balancer security group of the customer", () => {
    const { template } = synth((stack) =>
      external(stack, {
        loadBalancer: {
          securityGroup: ec2.SecurityGroup.fromSecurityGroupId(
            stack,
            "AlbGroup",
            "sg-0123456789abcdef0",
          ),
        },
      }),
    )

    template.hasResourceProperties(
      "AWS::ElasticLoadBalancingV2::LoadBalancer",
      { SecurityGroups: ["sg-0123456789abcdef0"] },
    )
    expect(JSON.stringify(template.toJSON())).not.toContain(
      '"GroupId":"sg-0123456789abcdef0"',
    )
  })

  it("writes the DKIM records of an email subdomain in the zone", () => {
    const { template } = synth(() => ({
      email: { domain: "mail.example.com" },
    }))

    template.hasResourceProperties("AWS::SES::EmailIdentity", {
      EmailIdentity: "mail.example.com",
    })
    expect(
      Object.values(
        template.findResources("AWS::Route53::RecordSet", {
          Properties: {
            Type: "CNAME",
            HostedZoneId: "Z0123456789ABCDEF",
          },
        }),
      ),
    ).toHaveLength(3)
    expect(dnsRecords(template)).toBeUndefined()
    expect(backendEnvironment(template).EMAIL_FROM_ADDRESS).toBe(
      "ctxpipe-noreply@mail.example.com",
    )
  })

  it("gives the DKIM records of an email domain outside the zone in DnsRecords", () => {
    const { template } = synth(() => ({
      email: { domain: "example.org", fromAddress: "team@example.org" },
    }))

    expect(
      Object.values(
        template.findResources("AWS::Route53::RecordSet", {
          Properties: { Type: "CNAME" },
        }),
      ),
    ).toHaveLength(0)
    expect(dnsRecords(template)?.map((record) => record.type)).toEqual([
      "CNAME",
      "CNAME",
      "CNAME",
    ])
    expect(backendEnvironment(template).EMAIL_FROM_ADDRESS).toBe(
      "team@example.org",
    )
  })

  it.each<[string, (stack: cdk.Stack) => Partial<CtxPipeProps>, RegExp]>([
    [
      "no hosted zone and no certificate",
      () => ({ customDomain: { domainName: "app.example.com" } }),
      /customDomain: set certificate/,
    ],
    [
      "allowedCidrs and a security group",
      (stack) =>
        external(stack, {
          loadBalancer: {
            allowedCidrs: ["203.0.113.0/24"],
            securityGroup: ec2.SecurityGroup.fromSecurityGroupId(
              stack,
              "AlbGroup",
              "sg-0123456789abcdef0",
            ),
          },
        }),
      /not both/,
    ],
    [
      "an address that is not a CIDR",
      (stack) =>
        external(stack, { loadBalancer: { allowedCidrs: ["203.0.113.7"] } }),
      /CIDR mask is missing/,
    ],
    [
      "an IPv6 CIDR for the IPv4 load balancer",
      (stack) =>
        external(stack, { loadBalancer: { allowedCidrs: ["2001:db8::/32"] } }),
      /IPv4 addresses only/,
    ],
    [
      "a VPC of the customer with no private subnets selected",
      (stack) =>
        external(stack, {
          network: {
            vpc: existingVpc(stack, "Bare"),
            agentSubnetCidr: "10.1.80.0/23",
          } as CtxPipeProps["network"],
        }),
      /network\.privateSubnets: select the subnets of the stack/,
    ],
    [
      "a private subnet with no IPv4 CIDR",
      (stack) =>
        external(stack, {
          network: {
            vpc: existingVpc(stack, "NoCidr"),
            agentSubnetCidr: "10.1.80.0/23",
            privateSubnets: {
              subnets: [
                ec2.Subnet.fromSubnetAttributes(stack, "NoCidrSubnet", {
                  subnetId: "subnet-no-cidr",
                  availabilityZone: "us-east-1a",
                  routeTableId: "rtb-no-cidr",
                }),
              ],
            },
          },
        }),
      /subnet subnet-no-cidr has no IPv4 CIDR/,
    ],
    [
      "an empty allowedCidrs",
      (stack) => external(stack, { loadBalancer: { allowedCidrs: [] } }),
      /allowedCidrs is empty/,
    ],
    [
      "a sender outside the email domain",
      () => ({ email: { fromAddress: "noreply@example.org" } }),
      /is not in the SES domain example\.com/,
    ],
  ])("refuses %s", (_, props, error) => {
    expect(() => synth(props)).toThrow(error)
  })
})
