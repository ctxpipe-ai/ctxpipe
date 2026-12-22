import * as cdk from "aws-cdk-lib"
import * as iam from "aws-cdk-lib/aws-iam"

import type { AgentBrokerTarget } from "./contracts"

/**
 * The tag of each agent task. The broker sets it at RunTask
 * (`nitro-sandboxes.ts` of the backend).
 */
const TAG_KEY = "ctxpipe:sandbox"
const TAG_VALUE = "agent"

/**
 * Gives `role` (the backend or the worker) the rights of an agent task broker
 * (ADR-082 decision 5): run only the agent task family, on its cluster and
 * capacity provider, with the agent tag; read and stop only tasks with that
 * tag; pass only the execution role; and use the objects of the config
 * bucket.
 */
export function grantAgentBroker(
  role: iam.IRole,
  { tasks, network }: AgentBrokerTarget,
): void {
  const stack = cdk.Stack.of(tasks.cluster)
  const ecsArn = (resource: string, resourceName: string) =>
    stack.formatArn({ service: "ecs", resource, resourceName })
  const cluster = { "ecs:cluster": tasks.cluster.clusterArn }
  const taskArns = ecsArn("task", `${tasks.cluster.clusterName}/*`)
  const requestTag = { [`aws:RequestTag/${TAG_KEY}`]: TAG_VALUE }

  for (const statement of [
    new iam.PolicyStatement({
      sid: "AgentRunTask",
      actions: ["ecs:RunTask"],
      resources: [ecsArn("task-definition", `${tasks.taskFamily}:*`)],
      conditions: {
        ArnEquals: cluster,
        "ForAllValues:ArnEquals": {
          "ecs:capacity-provider": ecsArn(
            "capacity-provider",
            tasks.capacityProviderName,
          ),
        },
        // ForAllValues passes a request that names no capacity provider.
        Null: { "ecs:capacity-provider": "false" },
        // ECS sends the subnet and the public address at no RunTask now. The
        // conditions hold when it does.
        "ForAllValues:StringEquals": {
          "ecs:subnet": network.taskSubnetId,
          "aws:TagKeys": TAG_KEY,
        },
        BoolIfExists: { "ecs:auto-assign-public-ip": "false" },
        StringEquals: requestTag,
      },
    }),
    // ECS needs this right for the tags of a RunTask.
    new iam.PolicyStatement({
      sid: "AgentTagAtRunTask",
      actions: ["ecs:TagResource"],
      resources: [taskArns],
      conditions: {
        StringEquals: { "ecs:CreateAction": "RunTask", ...requestTag },
        "ForAllValues:StringEquals": { "aws:TagKeys": TAG_KEY },
      },
    }),
    new iam.PolicyStatement({
      sid: "AgentTasks",
      actions: ["ecs:DescribeTasks", "ecs:StopTask"],
      resources: [taskArns],
      conditions: {
        StringEquals: { [`ecs:ResourceTag/${TAG_KEY}`]: TAG_VALUE },
      },
    }),
    // ListTasks names no task, so only the cluster limits it.
    new iam.PolicyStatement({
      sid: "AgentTaskList",
      actions: ["ecs:ListTasks"],
      resources: ["*"],
      conditions: { ArnEquals: cluster },
    }),
    new iam.PolicyStatement({
      sid: "AgentPassExecutionRole",
      actions: ["iam:PassRole"],
      resources: [tasks.executionRole.roleArn],
      conditions: {
        StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" },
      },
    }),
    new iam.PolicyStatement({
      sid: "AgentConfigObjects",
      actions: ["s3:DeleteObject", "s3:GetObject", "s3:PutObject"],
      resources: [network.configBucket.arnForObjects("*")],
    }),
    // With it, a HEAD of a missing object answers 404, not 403.
    new iam.PolicyStatement({
      sid: "AgentConfigList",
      actions: ["s3:ListBucket"],
      resources: [network.configBucket.bucketArn],
    }),
  ])
    role.addToPrincipalPolicy(statement)
}
