import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import * as acm from "aws-cdk-lib/aws-certificatemanager"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as route53 from "aws-cdk-lib/aws-route53"
import * as cxapi from "aws-cdk-lib/cx-api"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { deploymentNeeds } from "./deployment-needs"
import type { CtxPipeProps, CtxPipeSize } from "./types"

// The vCPUs of the instance types that the sizes use, from the EC2 docs.
const VCPUS: Record<string, number> = {
  "t4g.medium": 2,
  "t4g.large": 2,
  "t4g.xlarge": 4,
  "r7g.large": 2,
  "r7g.xlarge": 4,
}

function synth(props: CtxPipeProps, region: string) {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region },
  })
  new CtxPipe(stack, "CtxPipe", props)
  const template = Template.fromStack(stack)
  const assembly = app.synth()
  const bootstrapVersions = assembly.artifacts.flatMap((artifact) =>
    artifact instanceof cxapi.CloudFormationStackArtifact ||
    artifact instanceof cxapi.AssetManifestArtifact
      ? [artifact.requiresBootstrapStackVersion ?? 0]
      : [],
  )
  return { template, bootstrapVersions }
}

function backendEnvironment(template: Template): Record<string, unknown> {
  for (const resource of Object.values(
    template.findResources("AWS::ECS::TaskDefinition"),
  )) {
    const containers = resource.Properties.ContainerDefinitions as Array<{
      Name: string
      Environment?: Array<{ Name: string; Value: unknown }>
    }>
    const backend = containers.find((container) => container.Name === "backend")
    if (backend)
      return Object.fromEntries(
        (backend.Environment ?? []).map(({ Name, Value }) => [Name, Value]),
      )
  }
  throw new Error("backend task definition not found")
}

/** The peak Fargate vCPUs of the template: each service at its maximum percent, and the migrate task. */
function peakFargateVcpus(template: Template): number {
  const tasks = template.findResources("AWS::ECS::TaskDefinition")
  const taskVcpus = (logicalId: string) =>
    Number(tasks[logicalId]?.Properties.Cpu) / 1024
  let peak = 0
  for (const service of Object.values(
    template.findResources("AWS::ECS::Service"),
  )) {
    const properties = service.Properties as {
      TaskDefinition: { Ref: string }
      DesiredCount: number
      DeploymentConfiguration?: { MaximumPercent?: number }
    }
    const maximumPercent =
      properties.DeploymentConfiguration?.MaximumPercent ?? 200
    peak +=
      (taskVcpus(properties.TaskDefinition.Ref) *
        properties.DesiredCount *
        maximumPercent) /
      100
  }
  const migrate = Object.entries(tasks).find(([, task]) =>
    (task.Properties.ContainerDefinitions as Array<{ Name: string }>).some(
      (container) => container.Name === "migrate",
    ),
  )
  if (!migrate) throw new Error("migrate task definition not found")
  return peak + taskVcpus(migrate[0])
}

function launchTemplateInstanceTypes(template: Template): string[] {
  return Object.values(template.findResources("AWS::EC2::LaunchTemplate")).map(
    (resource) => resource.Properties.LaunchTemplateData.InstanceType as string,
  )
}

/**
 * The value of `node` when CloudFormation deploys the template in `region`:
 * it evaluates the condition functions that the construct uses.
 */
function deployedValue(
  node: unknown,
  conditions: Record<string, unknown>,
  region: string,
): unknown {
  const value = (child: unknown) => deployedValue(child, conditions, region)
  if (typeof node !== "object" || node === null) return node
  const [[name, args]] = Object.entries(node) as [[string, unknown]]
  const list = args as unknown[]
  switch (name) {
    case "Ref":
      if (args !== "AWS::Region") throw new Error(`no value for Ref ${args}`)
      return region
    case "Condition":
      return value(conditions[args as string])
    case "Fn::Split":
      return (value(list[1]) as string).split(list[0] as string)
    case "Fn::Select":
      return (value(list[1]) as unknown[])[Number(list[0])]
    case "Fn::Equals":
      return value(list[0]) === value(list[1])
    case "Fn::And":
      return list.every((item) => value(item) === true)
    case "Fn::Not":
      return value(list[0]) !== true
    case "Fn::If":
      return value(conditions[list[0] as string]) === true
        ? value(list[1])
        : value(list[2])
    default:
      throw new Error(`no evaluator for ${name}`)
  }
}

// An imported zone holds plain values, so the stacks of the tests can share it.
const domain = {
  domainName: "app.example.com",
  hostedZone: route53.HostedZone.fromHostedZoneAttributes(
    new cdk.Stack(),
    "Zone",
    { hostedZoneId: "Z0123456789ABCDEF", zoneName: "example.com." },
  ),
}

describe("deploymentNeeds", () => {
  it.each<CtxPipeSize>(["small", "medium", "large"])(
    "matches the synthesized template of size %s",
    (size) => {
      const props: CtxPipeProps = {
        size,
        customDomain: domain,
        modelProvider: { kind: "bedrock" },
      }
      const { template, bootstrapVersions } = synth(props, "us-east-1")
      const needs = deploymentNeeds(props, {
        region: "us-east-1",
      })

      const environment = backendEnvironment(template)
      expect(needs.models).toMatchObject({
        provider: environment.MODEL_PROVIDER,
        region: environment.MODEL_BEDROCK_AWS_REGION,
        fast: environment.MODEL_FAST_NAME,
        medium: environment.MODEL_MEDIUM_NAME,
        high: environment.MODEL_HIGH_NAME,
        embedding: environment.MODEL_EMBEDDING_NAME,
      })
      // The construct sets no image model: the backend default applies.
      expect(environment.MODEL_VISION_NAME).toBeUndefined()
      expect(needs.models.vision).toBe("us.amazon.nova-2-lite-v1:0")

      const [cluster] = Object.values(
        template.findResources("AWS::RDS::DBCluster"),
      )
      expect(needs.auroraPostgresVersion).toBe(
        cluster?.Properties.EngineVersion,
      )
      expect(needs.cdkBootstrapVersion).toBe(Math.max(...bootstrapVersions))

      const quota = (code: string) =>
        needs.quotas.find((need) => need.quotaCode === code)?.need
      expect(quota("L-3032A538")).toBe(peakFargateVcpus(template))
      expect(quota("L-1216C47A")).toBe(
        launchTemplateInstanceTypes(template).reduce(
          (sum, type) => sum + (VCPUS[type] ?? Number.NaN),
          0,
        ),
      )
      expect(quota("L-F678F1CE")).toBe(
        Object.keys(template.findResources("AWS::EC2::VPC")).length,
      )
      expect(quota("L-0263D0A3")).toBe(
        Object.keys(template.findResources("AWS::EC2::EIP")).length,
      )

      expect(needs.ses).toEqual({
        senderDomain: "example.com",
        senderAddress: "ctxpipe-noreply@example.com",
      })
      expect(environment.EMAIL_FROM_ADDRESS).toBe(needs.ses.senderAddress)
      expect(needs.network).toEqual({ createsVpc: true })
      expect(needs.dns).toEqual({ hostedZone: true, createsCertificate: true })

      const { total, ...items } = needs.monthlyCostUsd
      expect(total).toBe(Object.values(items).reduce((a, b) => a + b, 0))
    },
  )

  it("matches the synthesized template of a stack in an existing VPC with external DNS", () => {
    const app = new cdk.App()
    const stack = new cdk.Stack(app, "TestStack", {
      env: { account: "123456789012", region: "us-east-1" },
    })
    const props: CtxPipeProps = {
      customDomain: {
        domainName: "app.example.com",
        certificate: acm.Certificate.fromCertificateArn(
          stack,
          "Certificate",
          "arn:aws:acm:us-east-1:123456789012:certificate/example",
        ),
      },
      network: {
        vpc: ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
          vpcId: "vpc-0123456789abcdef0",
          availabilityZones: ["us-east-1a", "us-east-1b"],
          publicSubnetIds: ["subnet-pub-a", "subnet-pub-b"],
          privateSubnetIds: ["subnet-priv-a", "subnet-priv-b"],
          privateSubnetIpv4CidrBlocks: ["10.1.2.0/24", "10.1.3.0/24"],
        }),
        privateSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      },
      modelProvider: { kind: "bedrock" },
    }
    new CtxPipe(stack, "CtxPipe", props)
    const template = Template.fromStack(stack)
    const needs = deploymentNeeds(props, { region: "us-east-1" })
    const created = deploymentNeeds(
      { customDomain: domain, modelProvider: { kind: "bedrock" } },
      { region: "us-east-1" },
    )

    expect(needs.network).toEqual({ createsVpc: false })
    expect(needs.dns).toEqual({ hostedZone: false, createsCertificate: false })
    const codes = needs.quotas.map((quota) => quota.quotaCode)
    expect(codes).not.toContain("L-F678F1CE")
    expect(codes).not.toContain("L-0263D0A3")
    template.resourceCountIs("AWS::EC2::VPC", 0)
    template.resourceCountIs("AWS::EC2::EIP", 0)
    template.resourceCountIs("AWS::EC2::NatGateway", 0)
    // No NAT gateway ($0.045) and its address ($0.005) for 730 hours; each
    // amount is rounded to a dollar.
    expect(
      Math.abs(
        created.monthlyCostUsd.network -
          needs.monthlyCostUsd.network -
          0.05 * 730,
      ),
    ).toBeLessThanOrEqual(1)
    expect(needs.ses).toEqual({
      senderDomain: "app.example.com",
      senderAddress: "ctxpipe-noreply@app.example.com",
    })
    expect(backendEnvironment(template).EMAIL_FROM_ADDRESS).toBe(
      needs.ses.senderAddress,
    )
  })

  it("gives the embedding model of a stack with no Region, in each Region", () => {
    const props: CtxPipeProps = {
      customDomain: domain,
      modelProvider: { kind: "bedrock" },
    }
    const stack = new cdk.Stack(new cdk.App(), "AgnosticStack")
    new CtxPipe(stack, "CtxPipe", props)
    const template = Template.fromStack(stack)
    const conditions = (template.toJSON().Conditions ?? {}) as Record<
      string,
      unknown
    >
    const value = backendEnvironment(template).MODEL_EMBEDDING_NAME

    for (const region of [
      "us-east-1",
      "us-west-2",
      "eu-central-1",
      "ap-southeast-2",
      "us-gov-west-1",
      "sa-east-1",
      // Regions that are newer than this release.
      "us-north-9",
      "eu-east-9",
      "mx-west-9",
    ])
      expect(deployedValue(value, conditions, region)).toBe(
        deploymentNeeds(props, { region }).models.embedding,
      )
  })

  const decisionModel = {
    provider: "openrouter" as const,
    apiKey: cdk.SecretValue.unsafePlainText("unused"),
  }

  it("gives the models that a new account can call when the props set none", () => {
    const needs = deploymentNeeds(
      {
        customDomain: domain,
        modelProvider: { kind: "bedrock" },
        decisionModel,
      },
      { region: "eu-central-1" },
    )

    expect(needs.models.bedrockModelIds).toEqual([
      "openai.gpt-oss-120b-1:0",
      "eu.cohere.embed-v4:0",
      "eu.amazon.nova-2-lite-v1:0",
    ])
  })

  it("adds the Titan plane model outside the US and the EU", () => {
    const needs = deploymentNeeds(
      {
        customDomain: domain,
        modelProvider: { kind: "bedrock" },
        decisionModel,
      },
      { region: "ap-southeast-2" },
    )

    expect(needs.models.bedrockModelIds).toEqual([
      "openai.gpt-oss-120b-1:0",
      "cohere.embed-v4:0",
      "apac.openai.gpt-6.1-terra",
      "amazon.titan-embed-text-v2:0",
    ])
  })

  it("gives each model id once, without the options of a tier", () => {
    const needs = deploymentNeeds(
      {
        customDomain: domain,
        modelProvider: {
          kind: "bedrock",
          models: {
            fast: "openai.gpt-oss-120b-1:0?reasoning.effort=low",
            medium: "openai.gpt-oss-120b-1:0?reasoning.effort=medium",
            high: "openai.gpt-oss-120b-1:0?reasoning.effort=high",
          },
        },
      },
      { region: "us-east-1" },
    )

    // No decision model: the plane does not run, so its models are not called.
    expect(needs.models.bedrockModelIds).toEqual([
      "openai.gpt-oss-120b-1:0",
      "us.cohere.embed-v4:0",
    ])
  })

  it("counts no sandbox host when it is off", () => {
    const props = (enabled: boolean): CtxPipeProps => ({
      customDomain: domain,
      modelProvider: { kind: "bedrock" },
      sandboxHost: { enabled },
    })
    const target = { region: "us-east-1" }
    const on = deploymentNeeds(props(true), target)
    const off = deploymentNeeds(props(false), target)
    const ec2 = (needs: typeof on) =>
      needs.quotas.find((quota) => quota.quotaCode === "L-1216C47A")?.need

    expect(off.monthlyCostUsd.sandboxHost).toBe(0)
    expect(off.monthlyCostUsd.total).toBe(
      on.monthlyCostUsd.total - on.monthlyCostUsd.sandboxHost,
    )
    expect(ec2(off)).toBe((ec2(on) ?? 0) - 2)
  })

  it("prices the sandbox host that the props set", () => {
    const target = { region: "us-east-1" }
    const base = deploymentNeeds(
      { customDomain: domain, modelProvider: { kind: "bedrock" } },
      target,
    )
    const bigger = deploymentNeeds(
      {
        customDomain: domain,
        modelProvider: { kind: "bedrock" },
        sandboxHost: {
          instanceType: new ec2.InstanceType("t4g.xlarge"),
          dockerVolumeSizeGiB: 500,
        },
      },
      target,
    )

    // t4g.xlarge is $0.1344 an hour; the volumes are 500 + 16 GiB of gp3.
    expect(bigger.monthlyCostUsd.sandboxHost).toBe(
      Math.round(0.1344 * 730 + 516 * 0.08),
    )
    expect(bigger.monthlyCostUsd.sandboxHost).toBeGreaterThan(
      base.monthlyCostUsd.sandboxHost,
    )
    // m7g.medium has 1 vCPU; the t4g.medium of `small` has 2.
    const ec2Need = (needs: typeof base) =>
      needs.quotas.find((quota) => quota.quotaCode === "L-1216C47A")?.need
    const oneVcpu = deploymentNeeds(
      {
        customDomain: domain,
        modelProvider: { kind: "bedrock" },
        sandboxHost: { instanceType: new ec2.InstanceType("m7g.medium") },
      },
      target,
    )
    expect(ec2Need(oneVcpu)).toBe((ec2Need(base) ?? 0) - 1)
    expect(() =>
      deploymentNeeds(
        {
          customDomain: domain,
          modelProvider: { kind: "bedrock" },
          sandboxHost: { instanceType: new ec2.InstanceType("x2gd.xlarge") },
        },
        target,
      ),
    ).toThrow(/no price for x2gd\.xlarge/)
  })

  it("calls no Bedrock model with an OpenAI-compatible provider", () => {
    const needs = deploymentNeeds(
      {
        customDomain: domain,
        modelProvider: {
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: cdk.SecretValue.unsafePlainText("unused"),
          models: { fast: "openai/gpt-6-luna" },
        },
      },
      { region: "us-east-1" },
    )

    expect(needs.models.bedrockModelIds).toEqual([])
    expect(needs.models.vision).toBeUndefined()
  })
})
