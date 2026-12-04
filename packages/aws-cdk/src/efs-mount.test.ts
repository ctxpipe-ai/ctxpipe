import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { TEST_DECISION_MODEL, testDomain } from "./test-fixtures"

function synthCtxPipe(): Template {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(stack, "CtxPipe", {
    size: "small",
    customDomain: testDomain(stack),
    modelProvider: {
      kind: "bedrock",
      models: { fast: "openai.gpt-5.5" },
    },
    decisionModel: TEST_DECISION_MODEL,
  })
  return Template.fromStack(stack)
}

function findResourceByIdFragment(
  resources: Record<string, unknown>,
  fragment: string,
): [string, Record<string, unknown>] | undefined {
  return Object.entries(resources).find(([logicalId]) =>
    logicalId.includes(fragment),
  ) as [string, Record<string, unknown>] | undefined
}

describe("Codesearch EFS mount", () => {
  it("creates an EFS access point that keeps the uids of the client", () => {
    // The checkout sandbox gives each job its own uid, and the file owners
    // must stay distinct on EFS (ADR-079, decision 2): no fixed POSIX user.
    const template = synthCtxPipe()
    template.hasResourceProperties("AWS::EFS::AccessPoint", {
      RootDirectory: {
        Path: "/codesearch",
        CreationInfo: {
          OwnerUid: "0",
          OwnerGid: "0",
          Permissions: "755",
        },
      },
      PosixUser: Match.absent(),
    })
  })

  it("mounts codesearch EFS through the access point with IAM authorization", () => {
    const template = synthCtxPipe()
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      Volumes: Match.arrayWith([
        Match.objectLike({
          Name: "codesearch-data",
          EFSVolumeConfiguration: Match.objectLike({
            TransitEncryption: "ENABLED",
            AuthorizationConfig: Match.objectLike({
              IAM: "ENABLED",
              AccessPointId: Match.anyValue(),
            }),
          }),
        }),
      ]),
    })
  })

  it("grants codesearch task role EFS client permissions scoped to the access point", () => {
    const template = synthCtxPipe()
    const policies = template.findResources("AWS::IAM::Policy")
    const codesearchTaskPolicy = Object.values(policies).find((resource) => {
      const policyName =
        (resource.Properties as { PolicyName?: string }).PolicyName ?? ""
      return policyName.includes("CodesearchTaskTaskRoleDefaultPolicy")
    })

    expect(codesearchTaskPolicy).toBeDefined()
    const statements = (
      codesearchTaskPolicy?.Properties as {
        PolicyDocument?: { Statement?: Array<Record<string, unknown>> }
      }
    ).PolicyDocument?.Statement
    const accessPointScopedStatement = statements?.find((statement) => {
      const condition = statement.Condition as
        | { StringEquals?: Record<string, unknown> }
        | undefined
      return (
        Array.isArray(statement.Action) &&
        statement.Action.includes("elasticfilesystem:ClientMount") &&
        statement.Action.includes("elasticfilesystem:ClientWrite") &&
        statement.Action.includes("elasticfilesystem:ClientRootAccess") &&
        condition?.StringEquals?.["elasticfilesystem:AccessPointArn"] !==
          undefined
      )
    })

    expect(accessPointScopedStatement).toBeDefined()
  })

  it("gives EFS root access to the codesearch task role only", () => {
    const template = synthCtxPipe()
    const policies = template.findResources("AWS::IAM::Policy")
    const withRootAccess = Object.values(policies)
      .filter((resource) =>
        JSON.stringify(resource).includes("elasticfilesystem:ClientRootAccess"),
      )
      .map(
        (resource) =>
          (resource.Properties as { PolicyName?: string }).PolicyName ?? "",
      )

    expect(withRootAccess).toHaveLength(1)
    expect(withRootAccess[0]).toContain("CodesearchTaskTaskRoleDefaultPolicy")
  })

  it("runs the codesearch container as root, so that the checkout sandbox can change the uid of a job", () => {
    const template = synthCtxPipe()
    const taskDefinitions = template.findResources("AWS::ECS::TaskDefinition")
    const codesearchTask = findResourceByIdFragment(
      taskDefinitions,
      "CodesearchTask",
    )
    expect(codesearchTask).toBeDefined()
    const containerDefinitions = (
      codesearchTask?.[1].Properties as {
        ContainerDefinitions?: Array<{ Name?: string; User?: string }>
      }
    ).ContainerDefinitions
    const codesearchContainer = containerDefinitions?.find(
      (container) => container.Name === "codesearch",
    )
    expect(codesearchContainer).toBeDefined()
    expect(codesearchContainer?.User).toBeUndefined()
  })

  it("stops the old codesearch task before a deploy starts the new one", () => {
    // The jobs of a codesearch task run as job uids on the shared volume.
    // The next task frees those uids and gives their files back to root, so
    // no job of an older task may still run (ADR-079).
    const template = synthCtxPipe()
    const codesearchService = findResourceByIdFragment(
      template.findResources("AWS::ECS::Service"),
      "CodesearchService",
    )

    expect(
      (codesearchService?.[1].Properties as Record<string, unknown>)
        .DeploymentConfiguration,
    ).toMatchObject({ MinimumHealthyPercent: 0, MaximumPercent: 100 })
  })

  it("waits for EFS mount targets before starting codesearch service", () => {
    const template = synthCtxPipe()
    const services = template.findResources("AWS::ECS::Service")
    const codesearchService = findResourceByIdFragment(
      services,
      "CodesearchService",
    )
    const mountTargets = Object.keys(
      template.findResources("AWS::EFS::MountTarget"),
    )

    expect(codesearchService).toBeDefined()
    expect(mountTargets.length).toBeGreaterThan(0)

    const dependsOn = codesearchService?.[1].DependsOn
    expect(dependsOn).toBeDefined()
    const dependsOnList = Array.isArray(dependsOn) ? dependsOn : [dependsOn]
    expect(dependsOnList).toEqual(expect.arrayContaining(mountTargets))
  })

  it("keeps only the capabilities of the checkout sandbox in the codesearch container", () => {
    const template = synthCtxPipe()
    const [, codesearch] = Object.entries(
      template.findResources("AWS::ECS::TaskDefinition"),
    ).find(([, resource]) =>
      JSON.stringify(resource).includes('"Name":"codesearch"'),
    ) as [
      string,
      {
        Properties: {
          ContainerDefinitions: Array<{
            Name: string
            LinuxParameters?: {
              Capabilities?: { Add?: string[]; Drop?: string[] }
            }
          }>
        }
      },
    ]
    const container = codesearch.Properties.ContainerDefinitions.find(
      (definition) => definition.Name === "codesearch",
    )
    // The default set of the runtime, less SETUID, SETGID, CHOWN, FOWNER,
    // KILL and SETPCAP (ADR-079, decision 2), and SYS_PTRACE, which Fargate
    // can add.
    expect(container?.LinuxParameters?.Capabilities?.Drop?.toSorted()).toEqual([
      "AUDIT_WRITE",
      "DAC_OVERRIDE",
      "FSETID",
      "MKNOD",
      "NET_BIND_SERVICE",
      "NET_RAW",
      "SETFCAP",
      "SYS_CHROOT",
      "SYS_PTRACE",
    ])
    expect(container?.LinuxParameters?.Capabilities?.Add).toBeUndefined()
  })
})
