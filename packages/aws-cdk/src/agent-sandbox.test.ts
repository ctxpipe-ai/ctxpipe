import { runInNewContext } from "node:vm"

import * as awsEcs from "@aws-sdk/client-ecs"
import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { CtxPipe } from "./ctxpipe"
import { STOP_TASKS_SOURCE } from "./internal/agent-sandbox-construct"
import describedExit0 from "./recordings/ecs/describetasks-exit0.json"
import describedRunning from "./recordings/ecs/describetasks-running.json"
import listedInstances from "./recordings/ecs/listcontainerinstances.json"
import listedStoppingRunning from "./recordings/ecs/listtasks-stopping-running.json"
import listedStoppingStopped from "./recordings/ecs/listtasks-stopping-stopped.json"
import stopping from "./recordings/ecs/stoptask-stopping.json"
import { existingVpc, TEST_DECISION_MODEL, testDomain } from "./test-fixtures"
import type { CtxPipeProps } from "./types"

// The agent tasks of the stack: their isolation, the capacity that runs
// them, and what the brokers (the backend and the worker) get. The tests of
// the network, the rights and Agent Vault are beside this file.

type Properties = Record<string, any>

function synth(
  overrides: (stack: cdk.Stack) => Partial<CtxPipeProps> = () => ({}),
  change: (stack: cdk.Stack) => void = () => {},
) {
  const stack = new cdk.Stack(new cdk.App(), "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(stack, "CtxPipe", {
    customDomain: testDomain(stack),
    modelProvider: { kind: "bedrock" },
    decisionModel: TEST_DECISION_MODEL,
    ...overrides(stack),
  })
  change(stack)
  return Template.fromStack(stack)
}

let template: Template
beforeAll(() => {
  template = synth()
})

/** The one resource of `type` whose logical id starts with `prefix`. */
function one(t: Template, type: string, prefix: string) {
  const found = Object.entries(t.findResources(type)).filter(([id]) =>
    id.startsWith(prefix),
  )
  expect(found, `${type} ${prefix}`).toHaveLength(1)
  const [id, resource] = found[0] as [string, Properties]
  return { id, resource, properties: resource.Properties as Properties }
}

const agentTask = () =>
  one(template, "AWS::ECS::TaskDefinition", "CtxPipeAgentTasks")
const provider = (t: Template) =>
  one(t, "AWS::ECS::CapacityProvider", "").properties

describe("the task of an agent session", () => {
  // The complete properties: an added task role, secret, variable, volume, log
  // driver or capability fails the test.
  it("runs in a Nitro sandbox of its own, with no role, secret, variable, volume or log driver", () => {
    const { properties } = agentTask()
    const executionRole = one(
      template,
      "AWS::IAM::Role",
      "CtxPipeAgentTasksExecutionRole",
    )
    const backend = one(
      template,
      "AWS::ECS::TaskDefinition",
      "CtxPipeTaskDefinitionsBackendTask",
    ).properties.ContainerDefinitions[0].Image as string

    expect(properties).toEqual({
      Family: expect.any(String),
      RequiresCompatibilities: ["MANAGED_INSTANCES"],
      NetworkMode: "awsvpc",
      Cpu: "1024",
      Memory: "2048",
      RuntimePlatform: {
        CpuArchitecture: "ARM64",
        OperatingSystemFamily: "LINUX",
      },
      TrustedExecutionConfiguration: { IsolationMode: "ISOLATED_SANDBOX" },
      ExecutionRoleArn: { "Fn::GetAtt": [executionRole.id, "Arn"] },
      ContainerDefinitions: [
        {
          Name: "agent",
          // The image moves with the release, as the images of the services.
          Image: backend.replace("/backend:", "/chat-sandbox-nitro:"),
          Essential: true,
          LinuxParameters: {
            Capabilities: {
              Drop: ["ALL"],
              Add: ["CHOWN", "DAC_OVERRIDE", "KILL", "SETGID", "SETUID"],
            },
          },
        },
      ],
    })
  })

  it("has an execution role with no right", () => {
    const { id, properties } = one(
      template,
      "AWS::IAM::Role",
      "CtxPipeAgentTasksExecutionRole",
    )
    expect(Object.keys(properties)).toEqual(["AssumeRolePolicyDocument"])
    for (const policy of Object.values(
      template.findResources("AWS::IAM::Policy"),
    ))
      expect(policy.Properties.Roles).not.toContainEqual({ Ref: id })
  })

  it("keeps the older revisions for the services that still name them", () => {
    expect(agentTask().resource.UpdateReplacePolicy).toBe("Retain")
  })
})

describe("the capacity of the agent tasks", () => {
  it("has Nitro on, in the first private subnet, on m8g.large", () => {
    const group = one(
      template,
      "AWS::EC2::SecurityGroup",
      "CtxPipeAgentTasksInstanceSecurityGroup",
    )
    expect(
      provider(template).ManagedInstancesProvider.InstanceLaunchTemplate,
    ).toMatchObject({
      NitroEnclavesEnabled: true,
      NetworkConfiguration: {
        Subnets: [
          { Ref: expect.stringMatching(/^CtxPipeNetworkingVpcprivateSubnet1/) },
        ],
        SecurityGroups: [{ "Fn::GetAtt": [group.id, "GroupId"] }],
      },
      InstanceRequirements: { AllowedInstanceTypes: ["m8g.large"] },
    })
    // Nothing in.
    expect(group.properties.SecurityGroupIngress).toBeUndefined()
    for (const rule of Object.values(
      template.findResources("AWS::EC2::SecurityGroupIngress"),
    ))
      expect(rule.Properties.GroupId).not.toEqual({
        "Fn::GetAtt": [group.id, "GroupId"],
      })
  })

  // A new name would delete the provider under live sessions.
  it("keeps the name of its provider when its settings or tags change", () => {
    const name = provider(template).Name
    expect(name).toMatch(/^ctxpipe-agents-TestStack-/)
    const changed = synth(
      (stack) => ({
        network: {
          vpc: existingVpc(stack),
          privateSubnets: {
            subnetType: cdk.aws_ec2.SubnetType.PRIVATE_WITH_EGRESS,
          },
          agentSubnetCidr: "10.1.80.0/23",
        },
      }),
      (stack) => cdk.Tags.of(stack).add("team", "platform"),
    )
    expect(provider(changed).ManagedInstancesProvider).not.toEqual(
      provider(template).ManagedInstancesProvider,
    )
    expect(provider(changed).Name).toBe(name)
  })
})

describe("the brokers of the agent tasks", () => {
  const task = (name: string) =>
    one(
      template,
      "AWS::ECS::TaskDefinition",
      `CtxPipeTaskDefinitions${name}Task`,
    ).properties
  const app = (name: string) =>
    task(name).ContainerDefinitions[0] as {
      Environment?: Array<{ Name: string; Value: unknown }>
      Secrets?: Array<{ Name: string }>
    }
  const others = ["Ui", "Codesearch", "Migrate"]

  it("are the backend and the worker only: the same settings and the owner password", () => {
    const { id } = agentTask()
    const ref = (prefix: string, type: string) => one(template, type, prefix).id
    for (const name of ["Backend", "Worker"]) {
      const env = Object.fromEntries(
        (app(name).Environment ?? []).map((entry) => [entry.Name, entry.Value]),
      )
      expect(env).toMatchObject({
        SANDBOX_PROVIDER: "nitro",
        CTXPIPE_SELF_HOST: "true",
        AGENT_SANDBOX_CLUSTER: {
          Ref: ref("CtxPipeAgentTasksCluster", "AWS::ECS::Cluster"),
        },
        AGENT_SANDBOX_CAPACITY_PROVIDER: {
          Ref: ref("CtxPipeAgentTasks", "AWS::ECS::CapacityProvider"),
        },
        // The Ref of a task definition is its ARN with the revision.
        AGENT_SANDBOX_TASK_DEFINITION: { Ref: id },
        AGENT_SANDBOX_SUBNET: {
          Ref: ref("CtxPipeAgentSandboxNetworkSubnet", "AWS::EC2::Subnet"),
        },
        AGENT_SANDBOX_SECURITY_GROUP: {
          "Fn::GetAtt": [
            ref(
              "CtxPipeAgentSandboxNetworkTaskSecurityGroup",
              "AWS::EC2::SecurityGroup",
            ),
            "GroupId",
          ],
        },
        AGENT_SANDBOX_BUCKET: {
          Ref: ref("CtxPipeAgentSandboxNetworkConfigBucket", "AWS::S3::Bucket"),
        },
        AGENT_SANDBOX_POOL_SIZE: "1",
        AGENT_VAULT_ADDR: "http://agent-vault.ctxpipe.local:14321",
        AGENT_VAULT_SANDBOX_PROXY_HOST: "agent-vault.ctxpipe.local",
        SANDBOX_CALLBACK_DNS_SUFFIX: { "Fn::If": expect.any(Array) },
      })
      expect(app(name).Secrets?.map((secret) => secret.Name)).toContain(
        "AGENT_VAULT_OWNER_PASSWORD",
      )
    }
    for (const name of others)
      expect(JSON.stringify(app(name))).not.toMatch(
        /SANDBOX|AGENT_VAULT|SELF_HOST/,
      )
  })

  it("are the only ones with the right to run an agent task", () => {
    const roles = Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((policy) =>
        JSON.stringify(policy.Properties.PolicyDocument).includes(
          '"AgentRunTask"',
        ),
      )
      .flatMap((policy) => policy.Properties.Roles as Array<{ Ref: string }>)
      .map((role) => role.Ref.replace(/[0-9A-F]{8}$/, ""))
    expect(roles.sort()).toEqual([
      "CtxPipeTaskDefinitionsBackendTaskTaskRole",
      "CtxPipeTaskDefinitionsWorkerTaskTaskRole",
    ])
  })

  it("are the only clients of Agent Vault, and stop before the agent tasks at a delete of the stack", () => {
    const clients = one(
      template,
      "AWS::EC2::SecurityGroup",
      "CtxPipeAgentVaultClientSecurityGroup",
    ).id
    const cleanup = one(
      template,
      "AWS::CloudFormation::CustomResource",
      "CtxPipeAgentTasksStopTasksOnDelete",
    )
    for (const name of ["Backend", "Worker", "Ui", "Codesearch"]) {
      const service = one(
        template,
        "AWS::ECS::Service",
        `CtxPipeServices${name}Service`,
      )
      const broker = name === "Backend" || name === "Worker"
      const groups = JSON.stringify(
        service.properties.NetworkConfiguration.AwsvpcConfiguration
          .SecurityGroups,
      )
      expect(groups.includes(clients), name).toBe(broker)
      expect(service.resource.DependsOn.includes(cleanup.id), name).toBe(broker)
    }
    // CloudFormation deletes these after the cleanup.
    expect(cleanup.resource.DependsOn).toContain(
      one(template, "AWS::ECS::CapacityProvider", "").id,
    )
  })
})

describe("a delete of the stack", () => {
  // Without its way to ECS, an instance does not learn that a task must stop:
  // the task stays, and with it the interface that holds the task subnet.
  it("keeps the way of the instances to ECS until their tasks and the capacity provider are gone", () => {
    const capacity = one(template, "AWS::ECS::CapacityProvider", "")
    const cleanup = one(
      template,
      "AWS::CloudFormation::CustomResource",
      "CtxPipeAgentTasksStopTasksOnDelete",
    )
    const [subnet] =
      capacity.properties.ManagedInstancesProvider.InstanceLaunchTemplate
        .NetworkConfiguration.Subnets
    const inSubnet = Object.entries(
      template.findResources("AWS::EC2::SubnetRouteTableAssociation"),
    ).filter(([, { Properties }]) => Properties.SubnetId.Ref === subnet.Ref)
    expect(inSubnet).toHaveLength(1)
    const [associationId, association] = inSubnet[0] as [string, Properties]
    const routes = Object.entries(
      template.findResources("AWS::EC2::Route"),
    ).filter(
      ([, { Properties }]) =>
        Properties.RouteTableId.Ref ===
          association.Properties.RouteTableId.Ref &&
        Properties.DestinationCidrBlock === "0.0.0.0/0",
    )
    expect(routes).toHaveLength(1)
    const [routeId, route] = routes[0] as [string, Properties]
    const natId = route.Properties.NatGatewayId.Ref as string
    const attachment = one(template, "AWS::EC2::VPCGatewayAttachment", "").id

    expect(capacity.resource.DependsOn).toEqual(
      expect.arrayContaining([associationId, routeId, natId, attachment]),
    )
    expect(cleanup.resource.DependsOn).toContain(capacity.id)
  })

  it("keeps the network that isolates the tasks until they have stopped", () => {
    const cleanup = one(
      template,
      "AWS::CloudFormation::CustomResource",
      "CtxPipeAgentTasksStopTasksOnDelete",
    )
    const network = "CtxPipeAgentSandboxNetwork"
    const isolation = [
      "AWS::EC2::Subnet",
      "AWS::EC2::SubnetRouteTableAssociation",
      "AWS::EC2::SubnetNetworkAclAssociation",
      "AWS::EC2::NetworkAclEntry",
      "AWS::EC2::VPCEndpoint",
      "AWS::EC2::SecurityGroup",
    ].map((type) => {
      const ids = Object.keys(template.findResources(type)).filter(
        (id) => id.startsWith(network) && !id.includes("VaultSubnet"),
      )
      expect(ids, type).not.toHaveLength(0)
      return ids
    })
    expect(cleanup.resource.DependsOn).toEqual(
      expect.arrayContaining(isolation.flat()),
    )
  })
})

describe("the agent settings of CtxPipe", () => {
  it("takes a pool of 0", () => {
    const t = synth(() => ({ agentPoolSize: 0 }))
    const { ContainerDefinitions } = one(
      t,
      "AWS::ECS::TaskDefinition",
      "CtxPipeTaskDefinitionsWorkerTask",
    ).properties
    expect(ContainerDefinitions[0].Environment).toContainEqual({
      Name: "AGENT_SANDBOX_POOL_SIZE",
      Value: "0",
    })
  })

  it.each([-1, 1.5, 11])("refuses a pool of %d", (agentPoolSize) => {
    expect(() => synth(() => ({ agentPoolSize }))).toThrow(/agentPoolSize/)
  })

  it.each([
    ["a cloud metadata address", "169.254.169.254"],
    ["a range with the metadata address", "169.254.0.0/16"],
    ["every address", "0.0.0.0/0"],
    ["a loopback address", "127.0.0.1"],
    ["the loopback range", "127.0.0.0/8"],
    ["a range with the loopback range", "126.0.0.0/7"],
    ["the IPv4 unspecified address", "0.0.0.0"],
    ["an IPv6 address", "fd00:1::9"],
    ["an IPv6 range", "2001:db8::/64"],
    ["a range that covers part of the link-local range", "169.254.170.0/24"],
    ["a host name", "git.internal"],
    ["a shell quote", "10.0.0.1' && curl x '"],
    // The proxy must not dial the management API of Agent Vault.
    ["a range with the subnet of Agent Vault", "10.0.0.0/8"],
    ["an address in the subnet of Agent Vault", "10.0.81.7"],
  ])("refuses %s in the Agent Vault allowlist", (_kind, entry) => {
    expect(() =>
      synth(() => ({ agentVaultNetworkAllowlist: [entry] })),
    ).toThrow(/agentVaultNetworkAllowlist/)
  })

  it.each([
    ["no range", undefined],
    ["a range with no length", "10.1.80.0"],
    ["a range that is too small for two subnets", "10.1.80.0/27"],
    ["an address inside a range", "10.1.80.1/23"],
    ["a range with two lengths", "10.1.80.0/23/24"],
    ["a public range", "203.0.113.0/24"],
    ["an IPv6 range", "2001:db8::/64"],
  ])("refuses %s as agentSubnetCidr of a VPC of the customer", (_, cidr) => {
    expect(() =>
      synth((stack) => ({
        network: {
          vpc: existingVpc(stack),
          privateSubnets: {
            subnetType: cdk.aws_ec2.SubnetType.PRIVATE_WITH_EGRESS,
          },
          agentSubnetCidr: cidr as string,
        },
      })),
    ).toThrow(/network\.agentSubnetCidr/)
  })
})

// The handler runs as Lambda runs it, with the real `@aws-sdk/client-ecs`.
// msw answers the ECS API with the recordings of run-task-provider.test.ts.
describe("the cleanup at a delete of the stack", () => {
  const region = "us-west-2"
  const [endedTask] = describedExit0.tasks as [Properties]
  const stoppingTask = stopping.task
  const { taskArn } = stoppingTask
  // A changed copy of the recording: 100 tasks that ended before the delete,
  // so that the list has a second page.
  const endedArns = Array.from(
    { length: 100 },
    (_, index) => `${endedTask.taskArn as string}${index}`,
  )
  const [runningTask] = describedRunning.tasks as [Properties]
  /** The answers of ECS: the task runs, then it stops, then it has stopped. */
  let state: "starting" | "running" | "stopping" | "stopped" | "gone"
  /**
   * By hand: DescribeTasks once gives no answer for the task that stops. After
   * MISSING, ECS lists the task once more and then knows it no longer.
   */
  let failure: "InternalFailure" | "MISSING" | undefined
  const sent: Array<{ action: string; body: Properties }> = []
  /** How many looks a task that starts has no subnet. */
  let starting: number
  /** ECS ends a drained instance. */
  let drained: boolean
  const answerOf = (action: string, body: Properties): Properties => {
    if (action === "ListContainerInstances")
      return drained ? { containerInstanceArns: [] } : listedInstances
    if (action === "UpdateContainerInstancesState") {
      drained = true
      // By hand: the handler does not read this answer.
      return { containerInstances: [], failures: [] }
    }
    if (action === "ListTasks" && body.desiredStatus === "RUNNING")
      return state === "running" || state === "starting"
        ? listedStoppingStopped
        : listedStoppingRunning
    if (action === "ListTasks") {
      if (!body.nextToken) return { taskArns: endedArns, nextToken: "page-2" }
      return state === "stopping" || state === "stopped"
        ? listedStoppingStopped
        : { taskArns: [] }
    }
    if (action === "StopTask") {
      state = "stopping"
      return stopping
    }
    const failures: Properties[] = []
    const tasks = (body.tasks as string[]).flatMap((arn) => {
      // Changed copies: a recorded task, with this ARN.
      if (arn !== taskArn || state === "stopped")
        return [{ ...endedTask, taskArn: arn }]
      if (state === "running") return [{ ...runningTask, taskArn: arn }]
      if (state === "starting") {
        if (!--starting) state = "running"
        // By hand: a task that starts has no interface yet, or one with no
        // subnet.
        const details = [{ name: "subnetId" }]
        const attachments = starting % 2 ? [] : [{ details }]
        return [{ ...runningTask, taskArn: arn, attachments }]
      }
      if (state === "gone") {
        failures.push({ arn, reason: "MISSING" })
        return []
      }
      if (failure) {
        failures.push({ arn, reason: failure })
        if (failure === "MISSING") state = "gone"
        failure = undefined
        return []
      }
      state = "stopped"
      return [stoppingTask]
    })
    return { tasks, failures }
  }
  const server = setupServer(
    http.post(`https://ecs.${region}.amazonaws.com/`, async ({ request }) => {
      const action = request.headers.get("x-amz-target")?.split(".")[1] ?? ""
      const body = (await request.json()) as Properties
      sent.push({ action, body })
      // The recordings have ISO times. The ECS API sends epoch seconds.
      const wire = JSON.parse(
        JSON.stringify(answerOf(action, body)),
        (key, value) =>
          key.endsWith("At") && typeof value === "string"
            ? Date.parse(value) / 1000
            : value,
      )
      return HttpResponse.json(wire, {
        headers: { "content-type": "application/x-amz-json-1.1" },
      })
    }),
  )
  beforeAll(() => {
    vi.stubEnv("AWS_REGION", region)
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIATEST")
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-secret")
    server.listen({ onUnhandledRequest: "error" })
  })
  afterAll(() => {
    server.close()
    vi.unstubAllEnvs()
  })
  beforeEach(() => {
    state = "running"
    failure = undefined
    drained = false
    starting = 2
    sent.length = 0
  })

  const run = (
    RequestType: string,
    SubnetId = "subnet-00000001",
    event: Properties = {},
  ) => {
    const exports: {
      handler?: (event: unknown) => Promise<{ PhysicalResourceId: string }>
    } = {}
    runInNewContext(STOP_TASKS_SOURCE, {
      exports,
      require: () => awsEcs,
      // No wait between two looks at the tasks.
      setTimeout: (resolve: () => void) => setTimeout(resolve, 0),
    })
    return exports.handler?.({
      RequestType,
      ResourceProperties: { Cluster: "agents", SubnetId },
      ...event,
    })
  }

  const looksAtTheTask = () =>
    sent.filter(
      ({ action, body }) =>
        action === "DescribeTasks" && body.tasks.includes(taskArn),
    ).length

  it("stops each agent task and waits until it has stopped", async () => {
    await run("Delete")
    expect(sent.filter(({ action }) => action === "StopTask")).toEqual([
      {
        action: "StopTask",
        body: expect.objectContaining({ cluster: "agents", task: taskArn }),
      },
    ])
    // Running, stopping, stopped.
    expect(looksAtTheTask()).toBe(3)
    // ECS takes 100 tasks at most.
    for (const { action, body } of sent)
      if (action === "DescribeTasks")
        expect(body.tasks.length).toBeLessThanOrEqual(100)
  })

  it("ends the idle instances after the tasks, so that the capacity provider can go", async () => {
    await run("Delete")
    const actions = sent.map(({ action }) => action)
    const drains = sent.filter(
      ({ action }) => action === "UpdateContainerInstancesState",
    )
    expect(drains.map(({ body }) => body)).toEqual([
      {
        cluster: "agents",
        containerInstances: listedInstances.containerInstanceArns,
        status: "DRAINING",
      },
    ])
    expect(actions.indexOf("UpdateContainerInstancesState")).toBeGreaterThan(
      actions.lastIndexOf("StopTask"),
    )
    // It returns only when ECS lists no instance any more.
    expect(actions.at(-1)).toBe("ListContainerInstances")
  })

  it("does not take a task without an answer for a stopped one", async () => {
    failure = "InternalFailure"
    await run("Delete")
    expect(looksAtTheTask()).toBe(4)
  })

  it("does not wait for a task that ECS no longer knows", async () => {
    failure = "MISSING"
    await run("Delete")
    // Running, missing but listed, missing.
    expect(looksAtTheTask()).toBe(3)
  })

  it("leaves the tasks in the new subnet and the instances when an update replaced the subnet", async () => {
    state = "starting"
    await run("Delete", "subnet-old")
    expect(looksAtTheTask()).toBe(3)
    const actions = sent.map(({ action }) => action)
    expect(actions).not.toContain("StopTask")
    expect(actions).not.toContain("UpdateContainerInstancesState")
  })

  it("stops a task that never gets an interface, because no instance takes it", async () => {
    state = "starting"
    starting = Infinity
    await run("Delete")
    expect(sent.map(({ action }) => action)).toContain("StopTask")
  })

  // A new id makes CloudFormation delete the old one, which stops all agent
  // tasks in its subnet. So a release must not change the id by accident: a
  // stack of 4.0.0 has the subnet as its id.
  it("has the subnet as its id, and nothing else", async () => {
    for (const type of ["Create", "Update"])
      for (const cluster of ["agents", "agents-2"])
        expect(
          await run(type, "subnet-a", {
            PhysicalResourceId: "an-earlier-id",
            LogicalResourceId: "Renamed",
            ResourceProperties: {
              Cluster: cluster,
              SubnetId: "subnet-a",
              Another: "property",
            },
          }),
        ).toEqual({ PhysicalResourceId: "subnet-a" })
  })

  it("does nothing at a create or an update", async () => {
    await run("Create")
    await run("Update")
    expect(sent).toEqual([])
  })
})
