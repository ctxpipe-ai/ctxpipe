import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { TEST_DECISION_MODEL, testDomain } from "./test-fixtures"

function synthCtxPipe(after?: (stack: cdk.Stack) => void): Template {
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
  after?.(stack)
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
        Path: "/codesearch-v3",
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

  it("grants the codesearch task role EFS client permissions only through its access point", () => {
    const template = synthCtxPipe()
    const policies = template.findResources("AWS::IAM::Policy")
    const codesearchTaskPolicy = Object.values(policies).find((resource) => {
      const policyName =
        (resource.Properties as { PolicyName?: string }).PolicyName ?? ""
      return policyName.includes("CodesearchTaskRoleV3DefaultPolicy")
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
    // Each EFS allow of the role holds the condition: a mount of the file
    // system root is denied.
    const efsStatements = (statements ?? []).filter((statement) =>
      ([] as unknown[])
        .concat(statement.Action)
        .some((action) => String(action).startsWith("elasticfilesystem:")),
    )
    expect(efsStatements).toEqual([accessPointScopedStatement])
  })

  it("gives EFS root access to the codesearch task role and the one-time removal of the old data only", () => {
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

    expect(withRootAccess).toHaveLength(2)
    expect(withRootAccess.sort()).toEqual([
      expect.stringContaining("CodesearchOldDataTaskTaskRoleDefaultPolicy"),
      expect.stringContaining("CodesearchTaskRoleV3DefaultPolicy"),
    ])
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
    // ECS refuses an update with AZ rebalancing when MaximumPercent is 100
    // or less (CTX-1945).
    expect(
      (codesearchService?.[1].Properties as Record<string, unknown>)
        .AvailabilityZoneRebalancing,
    ).toBe("DISABLED")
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

describe("Codesearch data of the older layout", () => {
  it("empties the old EFS root after the codesearch service is stable, and the deploy waits for the task", () => {
    // A resource of the stack outside CtxPipe, added after it.
    const template = synthCtxPipe((stack) => {
      new cdk.CfnResource(stack, "LaterSibling", { type: "AWS::SNS::Topic" })
    })
    template.hasResourceProperties("AWS::EFS::AccessPoint", {
      RootDirectory: Match.objectLike({ Path: "/codesearch" }),
    })
    const tasks = template.findResources("AWS::ECS::TaskDefinition")
    const task = findResourceByIdFragment(tasks, "CodesearchOldDataTask")
    expect(task).toBeDefined()
    const [taskId, taskResource] = task as [
      string,
      {
        Properties: {
          ContainerDefinitions: Array<{
            User?: string
            EntryPoint?: string[]
            MountPoints?: Array<{ ContainerPath?: string }>
          }>
        }
      },
    ]
    const [container] = taskResource.Properties.ContainerDefinitions
    expect(container?.User).toBe("0")
    expect(container?.EntryPoint?.join(" ")).toContain(
      "find /old -mindepth 1 -delete",
    )
    expect(container?.MountPoints?.[0]?.ContainerPath).toBe("/old")

    // A provider with a wait for the stop of the task (isComplete), as for
    // migrate; a failed task fails the deploy.
    const runs = template.findResources("AWS::CloudFormation::CustomResource")
    const run = findResourceByIdFragment(runs, "CodesearchOldDataRun")
    expect(run).toBeDefined()
    const [, resource] = run as [
      string,
      {
        DependsOn?: string[]
        Properties: { TaskDefinitionArn: unknown }
      },
    ]
    expect(JSON.stringify(resource.Properties.TaskDefinitionArn)).toContain(
      taskId,
    )
    // It comes last: it waits for each other resource of the stack, so no
    // rollback can follow it.
    const others = Object.keys(template.toJSON().Resources).filter(
      (id) => !id.startsWith("CtxPipeCodesearchOldData"),
    )
    expect(others.length).toBeGreaterThan(50)
    expect(others).toContain("LaterSibling")
    expect(
      others.filter((id) => !(resource.DependsOn ?? []).includes(id)),
    ).toEqual([])
    const functions = template.findResources("AWS::Lambda::Function")
    expect(
      findResourceByIdFragment(functions, "CodesearchOldDataRemoveIsComplete"),
    ).toBeDefined()

    // The provider may start only this task.
    const policies = template.findResources("AWS::IAM::Policy")
    const onEvent = Object.entries(policies).find(([id]) =>
      id.includes("CodesearchOldDataRemoveOnEvent"),
    )
    const runTask = JSON.stringify(onEvent?.[1])
    expect(runTask).toContain("ecs:RunTask")
    expect(runTask).toContain(taskId)
    expect(runTask).not.toContain("CodesearchTask")
  })

  it("gives no codesearch task the access point of the old root", () => {
    const template = synthCtxPipe()
    const points = template.findResources("AWS::EFS::AccessPoint")
    const old = findResourceByIdFragment(points, "OldRoot")
    expect(old).toBeDefined()
    const [oldId] = old as [string, unknown]
    const tasks = template.findResources("AWS::ECS::TaskDefinition")
    const users = Object.entries(tasks)
      .filter(([, task]) => JSON.stringify(task).includes(oldId))
      .map(([id]) => id)
    expect(users).toHaveLength(1)
    expect(users[0]).toContain("CodesearchOldData")
  })

  it("stops at a delete only the task that the removal started, by its tag", () => {
    const template = synthCtxPipe()
    const stops = Object.values(template.findResources("AWS::IAM::Policy"))
      .flatMap(
        (policy) =>
          (
            policy as {
              Properties: {
                PolicyDocument: {
                  Statement: Array<{ Action: unknown; Condition?: unknown }>
                }
              }
            }
          ).Properties.PolicyDocument.Statement,
      )
      .filter((statement) => statement.Action === "ecs:StopTask")
    expect(stops).toHaveLength(1)
    expect(stops[0]?.Condition).toMatchObject({
      StringEquals: { "aws:ResourceTag/ctxpipe-run": "codesearch-old-data" },
    })
  })
})

describe("The data token of layout 3", () => {
  it("gives codesearch the ID of its new access point as the token of its layout file", () => {
    const template = synthCtxPipe()
    const points = template.findResources("AWS::EFS::AccessPoint")
    const [pointId] =
      findResourceByIdFragment(points, "CodesearchAccessPoint") ?? []
    expect(pointId).toBeDefined()
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: "codesearch",
          Environment: Match.arrayWith([
            { Name: "CODESEARCH_DATA_TOKEN", Value: { Ref: pointId } },
          ]),
        }),
      ]),
    })
  })
})

describe("The codesearch role of layout 3", () => {
  it("denies the file system to each principal but the new codesearch role and the removal of the old root, and each mount without an access point", () => {
    const template = synthCtxPipe()
    const roles = template.findResources("AWS::IAM::Role")
    const role = findResourceByIdFragment(roles, "CodesearchTaskRoleV3")
    const removal = findResourceByIdFragment(
      roles,
      "CodesearchOldDataTaskTaskRole",
    )
    expect(role).toBeDefined()
    expect(removal).toBeDefined()
    template.hasResourceProperties("AWS::EFS::FileSystem", {
      FileSystemPolicy: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: Match.arrayWith(["elasticfilesystem:ClientMount"]),
            Condition: {
              ArnNotEquals: {
                "aws:PrincipalArn": [
                  { "Fn::GetAtt": [role?.[0], "Arn"] },
                  { "Fn::GetAtt": [removal?.[0], "Arn"] },
                ],
              },
            },
          }),
          // A mount of the file system root, with no access point.
          Match.objectLike({
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: [
              "elasticfilesystem:ClientMount",
              "elasticfilesystem:ClientWrite",
              "elasticfilesystem:ClientRootAccess",
            ],
            Condition: {
              Null: { "elasticfilesystem:AccessPointArn": "true" },
            },
          }),
        ]),
      },
    })
  })
})
