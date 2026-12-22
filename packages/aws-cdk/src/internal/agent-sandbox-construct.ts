import { createHash } from "node:crypto"

import * as cdk from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as iam from "aws-cdk-lib/aws-iam"
import * as lambda from "aws-cdk-lib/aws-lambda"
import * as cr from "aws-cdk-lib/custom-resources"
import { Construct, type IDependable } from "constructs"

import type {
  AgentBrokerTarget,
  AgentTasksConstructProps,
  AgentTasksResources,
  AgentVaultResources,
} from "./contracts"

/**
 * The instance type of the agent tasks. It is the smallest one that ECS
 * takes for Nitro sandboxes (it refuses `m8g.medium`), and it holds two agent
 * tasks.
 */
export const AGENT_INSTANCE_TYPE = "m8g.large"

/** The most agent tasks that the backend runs at once (its AGENT_TASK_LIMIT). */
export const AGENT_TASK_LIMIT = 10

/**
 * The agent tasks (ADR-082): each chat or ingest session in an ECS task of
 * its own, isolated in a Nitro sandbox on ECS Managed Instances. The brokers
 * in the backend and the worker start and stop the tasks.
 */
export class AgentTasksConstruct extends Construct {
  public readonly resources: AgentTasksResources

  public constructor(
    scope: Construct,
    id: string,
    props: AgentTasksConstructProps,
  ) {
    super(scope, id)
    const { vpc } = props.networking
    const { instanceSubnet } = props.sandboxNetwork

    // Only agent tasks run here, so the rights of the brokers on the cluster
    // reach no service of the stack.
    const cluster = new ecs.Cluster(this, "Cluster", { vpc })

    // Out to ECS and to the image registry. The agent tasks have interfaces
    // and a group of their own.
    const instanceSecurityGroup = new ec2.SecurityGroup(
      this,
      "InstanceSecurityGroup",
      {
        vpc,
        description: "ctxpipe agent instances: nothing in",
        allowAllOutbound: true,
      },
    )
    const instanceRole = new iam.Role(this, "InstanceRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "AmazonECSInstanceRolePolicyForManagedInstances",
        ),
      ],
    })
    const instanceProfile = new iam.InstanceProfile(this, "InstanceProfile", {
      role: instanceRole,
    })
    const infrastructureRole = new iam.Role(this, "InfrastructureRole", {
      assumedBy: new iam.ServicePrincipal("ecs.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "AmazonECSInfrastructureRolePolicyForManagedInstances",
        ),
      ],
    })
    const passInstanceRole = instanceRole.grantPassRole(infrastructureRole)

    const managedInstancesProvider: ecs.CfnCapacityProvider.ManagedInstancesProviderProperty =
      {
        infrastructureRoleArn: infrastructureRole.roleArn,
        instanceLaunchTemplate: {
          ec2InstanceProfileArn: instanceProfile.instanceProfileArn,
          networkConfiguration: {
            subnets: [instanceSubnet.subnetId],
            securityGroups: [instanceSecurityGroup.securityGroupId],
          },
          nitroEnclavesEnabled: true,
          instanceRequirements: {
            vCpuCount: { min: 1 },
            memoryMiB: { min: 1 },
            allowedInstanceTypes: [AGENT_INSTANCE_TYPE],
          },
        },
        propagateTags: "CAPACITY_PROVIDER",
        infrastructureOptimization: { scaleInAfter: 900 },
      }
    // An update in place turns Nitro off: UpdateCapacityProvider has no
    // `nitroEnclavesEnabled`. The name holds a hash of the settings and the
    // tags, so each change makes a new provider. A role, group or subnet is a
    // logical id in the hash: a change that replaces one needs a new id for it.
    // CloudFormation deletes the
    // old one after the update. When a session still runs on it, that delete
    // fails and the deploy still succeeds: the sessions end after 8 hours at
    // most, ECS then stops the idle instances, and an empty provider stays,
    // which costs nothing.
    const capacityProvider: ecs.CfnCapacityProvider =
      new ecs.CfnCapacityProvider(this, "CapacityProvider", {
        name: cdk.Lazy.string({
          produce: (): string =>
            `ctxpipe-agents-${createHash("sha256")
              .update(this.node.addr)
              .update(
                JSON.stringify(
                  cdk.Stack.of(this).resolve([
                    managedInstancesProvider,
                    capacityProvider.tags.renderTags(),
                  ]),
                ),
              )
              .digest("hex")
              .slice(0, 12)}`,
        }),
        clusterName: cluster.clusterName,
        managedInstancesProvider,
      })
    // The routes too, not only the subnet: without its way to ECS, an instance
    // does not learn at a delete of the stack that its tasks must stop.
    capacityProvider.node.addDependency(passInstanceRole, vpc, instanceSubnet)

    // No right at all: the image is public, and the task has no secret and no
    // log driver.
    const executionRole = new iam.Role(this, "ExecutionRole", {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
    })
    const taskFamily = cdk.Names.uniqueResourceName(this, {
      maxLength: 200,
      separator: "-",
    })
    // No task role, no secret, no env, no volume and no log driver: nothing in
    // a session has AWS rights. The image runs its own user and entry point
    // (the session agent), which gets its config from the two presigned URLs
    // of the broker.
    const taskDefinition = new ecs.CfnTaskDefinition(this, "TaskDefinition", {
      family: taskFamily,
      requiresCompatibilities: ["MANAGED_INSTANCES"],
      networkMode: "awsvpc",
      cpu: "1024",
      memory: "2048",
      runtimePlatform: {
        cpuArchitecture: "ARM64",
        operatingSystemFamily: "LINUX",
      },
      trustedExecutionConfiguration: { isolationMode: "ISOLATED_SANDBOX" },
      executionRoleArn: executionRole.roleArn,
      containerDefinitions: [
        {
          // AGENT_SANDBOX_CONTAINER_NAME of the backend (nitro-contract.ts).
          name: "agent",
          image: `ghcr.io/ctxpipe-ai/chat-sandbox-nitro:${props.defaultImageTag}`,
          essential: true,
          linuxParameters: {
            capabilities: {
              drop: ["ALL"],
              // For the root session agent: it runs each command as another
              // user, stops its processes, and manages its folders.
              add: ["CHOWN", "DAC_OVERRIDE", "KILL", "SETGID", "SETUID"],
            },
          },
        },
      ],
    })
    // A service that still runs, or that rolled back, starts the revision of
    // its own deploy, and ECS runs no deregistered revision.
    taskDefinition.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN

    this.resources = {
      cluster,
      capacityProviderName: capacityProvider.ref,
      taskFamily,
      taskDefinitionArn: taskDefinition.ref,
      executionRole,
      // The network of the tasks stays until they have stopped: their
      // interfaces hold it, and it isolates them.
      cleanup: this.stopTasksOnDelete(
        cluster,
        capacityProvider,
        props.sandboxNetwork.ready,
      ),
    }
  }

  /**
   * The brokers start the agent tasks, so CloudFormation does not know them.
   * While one runs, the delete of the stack fails at the capacity provider,
   * the cluster and the task subnet. This resource stops them all at its
   * delete, after the services of the brokers and before `deletedAfter`.
   */
  private stopTasksOnDelete(
    cluster: ecs.Cluster,
    ...deletedAfter: IDependable[]
  ): cdk.CustomResource {
    const stopTasks = new lambda.Function(this, "StopTasks", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.handler",
      timeout: cdk.Duration.minutes(15),
      code: lambda.Code.fromInline(STOP_TASKS_SOURCE),
    })
    const { partition, region, account } = cdk.Stack.of(this)
    stopTasks.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:ListTasks"],
        resources: ["*"],
        conditions: { ArnEquals: { "ecs:cluster": cluster.clusterArn } },
      }),
    )
    stopTasks.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:StopTask", "ecs:DescribeTasks"],
        resources: [
          `arn:${partition}:ecs:${region}:${account}:task/${cluster.clusterName}/*`,
        ],
      }),
    )
    const provider = new cr.Provider(this, "StopTasksProvider", {
      onEventHandler: stopTasks,
    })
    const resource = new cdk.CustomResource(this, "StopTasksOnDelete", {
      serviceToken: provider.serviceToken,
      properties: { Cluster: cluster.clusterName },
    })
    resource.node.addDependency(...deletedAfter)
    return resource
  }
}

/**
 * The settings of a broker (the backend and the worker): where it runs the
 * agent tasks (`nitroTarget` of the backend), Agent Vault, and the DNS suffix
 * of its own callback name.
 */
export function addAgentBrokerSettings(
  task: ecs.FargateTaskDefinition,
  target: AgentBrokerTarget & {
    vault: AgentVaultResources
    poolSize: number
  },
): void {
  const app = task.defaultContainer
  if (!app) throw new Error("The task of a broker needs its container")
  // An agent task calls the broker back by its VPC DNS name: Agent Vault rules
  // take host names. The names of us-east-1 differ from the other regions.
  const usEast1 = new cdk.CfnCondition(app, "UsEast1Callback", {
    expression: cdk.Fn.conditionEquals(cdk.Aws.REGION, "us-east-1"),
  })
  const settings = {
    SANDBOX_PROVIDER: "nitro",
    // A customer runs this ctxpipe: not the strict rules of hosted ctxpipe.
    CTXPIPE_SELF_HOST: "true",
    AGENT_SANDBOX_CLUSTER: target.tasks.cluster.clusterName,
    AGENT_SANDBOX_CAPACITY_PROVIDER: target.tasks.capacityProviderName,
    AGENT_SANDBOX_TASK_DEFINITION: target.tasks.taskDefinitionArn,
    AGENT_SANDBOX_TASK_FAMILY: target.tasks.taskFamily,
    AGENT_SANDBOX_SUBNET: target.network.taskSubnetId,
    AGENT_SANDBOX_SECURITY_GROUP:
      target.network.taskSecurityGroup.securityGroupId,
    AGENT_SANDBOX_BUCKET: target.network.configBucket.bucketName,
    AGENT_SANDBOX_POOL_SIZE: String(target.poolSize),
    AGENT_VAULT_ADDR: target.vault.apiUrl,
    AGENT_VAULT_SANDBOX_PROXY_HOST: target.vault.proxyHost,
    SANDBOX_CALLBACK_DNS_SUFFIX: cdk.Fn.conditionIf(
      usEast1.logicalId,
      "ec2.internal",
      `${cdk.Aws.REGION}.compute.internal`,
    ).toString(),
  }
  for (const [name, value] of Object.entries(settings))
    app.addEnvironment(name, value)
  app.addSecret(
    "AGENT_VAULT_OWNER_PASSWORD",
    ecs.Secret.fromSecretsManager(target.vault.ownerSecret),
  )
}

/** The handler of `StopTasksOnDelete` (exported for its test). */
export const STOP_TASKS_SOURCE = `
const {
  DescribeTasksCommand,
  ECSClient,
  StopTaskCommand,
  paginateListTasks,
} = require("@aws-sdk/client-ecs");

exports.handler = async (event) => {
  const PhysicalResourceId = event.PhysicalResourceId || "ctxpipe-agent-tasks";
  if (event.RequestType !== "Delete") return { PhysicalResourceId };
  const ecs = new ECSClient({});
  const cluster = event.ResourceProperties.Cluster;
  const deadline = Date.now() + 13 * 60 * 1000;
  for (;;) {
    const list = async (desiredStatus) => {
      const arns = [];
      for await (const page of paginateListTasks({ client: ecs }, { cluster, desiredStatus }))
        arns.push(...(page.taskArns || []));
      return arns;
    };
    const running = await list("RUNNING");
    for (const task of running)
      await ecs.send(
        new StopTaskCommand({ cluster, task, reason: "The ctxpipe stack was deleted" }),
      );
    // A task that stops still holds its network interface. ECS lists each task
    // for about an hour after its stop, and describes 100 at a time.
    const stopped = await list("STOPPED");
    let ended = !running.length;
    for (let at = 0; ended && at < stopped.length; at += 100) {
      const { tasks = [] } = await ecs.send(
        new DescribeTasksCommand({ cluster, tasks: stopped.slice(at, at + 100) }),
      );
      ended = tasks.every((task) => task.lastStatus === "STOPPED");
    }
    if (ended) return { PhysicalResourceId };
    if (Date.now() > deadline) throw new Error("The agent tasks did not stop");
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
};
`
