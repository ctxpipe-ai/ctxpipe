import * as cdk from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as iam from "aws-cdk-lib/aws-iam"
import * as lambda from "aws-cdk-lib/aws-lambda"
import * as cr from "aws-cdk-lib/custom-resources"
import { Construct, type IDependable } from "constructs"

import type {
  AgentSandboxNetworkResources,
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

    // An update changes the provider in place, with Nitro still on (measured
    // through CloudFormation). A change of `clusterName` or `fipsEnabled` needs
    // a new provider and fails, because the name is taken: give a new name too.
    const capacityProvider = new ecs.CfnCapacityProvider(
      this,
      "CapacityProvider",
      {
        // With a prefix: ECS refuses a name that starts with "aws" or "ecs", as
        // the name of a stack can.
        name: `ctxpipe-agents-${cdk.Names.uniqueResourceName(this, { maxLength: 100, separator: "-" })}`,
        clusterName: cluster.clusterName,
        managedInstancesProvider: {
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
        },
      },
    )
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
        props.sandboxNetwork.taskSubnetId,
        [capacityProvider, props.sandboxNetwork.ready],
      ),
    }
  }

  /**
   * The brokers start the agent tasks, so CloudFormation does not know them.
   * While one runs, the delete of the stack fails at the capacity provider,
   * the cluster and the task subnet, and an idle instance blocks the capacity
   * provider too. This resource stops the tasks and ends the instances at its
   * delete, after the services of the brokers and before `deletedAfter`.
   * Its id is the task subnet: when an update replaces the subnet,
   * CloudFormation deletes this resource for the old subnet too, before the
   * isolation of that subnet and after the brokers have moved to the new one.
   */
  private stopTasksOnDelete(
    cluster: ecs.Cluster,
    taskSubnetId: string,
    deletedAfter: IDependable[],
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
    stopTasks.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:ListContainerInstances"],
        resources: [cluster.clusterArn],
      }),
    )
    stopTasks.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:UpdateContainerInstancesState"],
        resources: [
          `arn:${partition}:ecs:${region}:${account}:container-instance/${cluster.clusterName}/*`,
        ],
      }),
    )
    const provider = new cr.Provider(this, "StopTasksProvider", {
      onEventHandler: stopTasks,
    })
    const resource = new cdk.CustomResource(this, "StopTasksOnDelete", {
      serviceToken: provider.serviceToken,
      properties: { Cluster: cluster.clusterName, SubnetId: taskSubnetId },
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
  target: {
    tasks: AgentTasksResources
    network: AgentSandboxNetworkResources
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
  UpdateContainerInstancesStateCommand,
  paginateListContainerInstances,
  paginateListTasks,
} = require("@aws-sdk/client-ecs");

exports.handler = async (event) => {
  const { Cluster: cluster, SubnetId } = event.ResourceProperties;
  const answer = { PhysicalResourceId: SubnetId };
  if (event.RequestType !== "Delete") return answer;
  const ecs = new ECSClient({});
  const deadline = Date.now() + 13 * 60 * 1000;
  // Each task seen here stays in the list until ECS says that it has stopped,
  // or no longer lists or describes it.
  const open = new Set();
  const ended = new Set();
  const noSubnet = new Map();
  const instances = async (status) => {
    const arns = [];
    for await (const page of paginateListContainerInstances({ client: ecs }, { cluster, status }))
      arns.push(...(page.containerInstanceArns || []));
    return arns;
  };
  for (;;) {
    const listed = new Set();
    for (const desiredStatus of ["RUNNING", "STOPPED"])
      for await (const page of paginateListTasks({ client: ecs }, { cluster, desiredStatus }))
        for (const arn of page.taskArns || []) listed.add(arn);
    for (const arn of listed) if (!ended.has(arn)) open.add(arn);
    const arns = [...open];
    const close = (arn) => open.delete(arn) && ended.add(arn);
    let elsewhere = 0;
    // ECS describes 100 tasks at a time.
    for (let at = 0; at < arns.length; at += 100) {
      const { tasks = [], failures = [] } = await ecs.send(
        new DescribeTasksCommand({ cluster, tasks: arns.slice(at, at + 100) }),
      );
      for (const { arn, reason } of failures)
        if (reason === "MISSING" && !listed.has(arn)) close(arn);
      for (const task of tasks) {
        const subnet = (task.attachments || [])
          .flatMap((attachment) => attachment.details || [])
          .find((detail) => detail.name === "subnetId")?.value;
        // A task that starts tells its subnet a little later, and one that finds
        // no instance never does: after a minute, it counts as one of this subnet.
        if (!subnet) noSubnet.set(task.taskArn, (noSubnet.get(task.taskArn) || 0) + 1);
        const known = subnet || noSubnet.get(task.taskArn) > 12;
        // A task that stops still holds its network interface.
        if (task.lastStatus === "STOPPED") close(task.taskArn);
        else if (subnet && subnet !== SubnetId) elsewhere++;
        else if (known && task.desiredStatus !== "STOPPED")
          await ecs.send(
            new StopTaskCommand({
              cluster,
              task: task.taskArn,
              reason: "The subnet of the agent tasks is deleted",
            }),
          );
      }
    }
    if (open.size === elsewhere) {
      // Tasks in another subnet: only the subnet goes, and the instances stay.
      if (elsewhere) return answer;
      // ECS keeps an idle instance for scaleInAfter, and the delete of the
      // capacity provider fails before that. It ends a drained one at once.
      if (!(await instances()).length) return answer;
      const active = await instances("ACTIVE");
      // ECS takes 10 instances at a time.
      for (let at = 0; at < active.length; at += 10)
        await ecs.send(
          new UpdateContainerInstancesStateCommand({
            cluster,
            containerInstances: active.slice(at, at + 10),
            status: "DRAINING",
          }),
        );
    }
    if (Date.now() > deadline)
      throw new Error("The agent tasks and their instances did not stop");
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
};
`
