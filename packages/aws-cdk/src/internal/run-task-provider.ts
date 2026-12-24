import * as cdk from "aws-cdk-lib"
import type * as ecs from "aws-cdk-lib/aws-ecs"
import * as iam from "aws-cdk-lib/aws-iam"
import * as lambda from "aws-cdk-lib/aws-lambda"
import * as cr from "aws-cdk-lib/custom-resources"
import type { Construct } from "constructs"

/**
 * A custom resource provider that runs one ECS task at each create and
 * update, and waits until it stops. A task that cannot start, or a
 * container that exits with a code other than 0, fails the deploy. The
 * resource gives `ClusterArn`, `TaskDefinitionArn`, `SubnetIds` and
 * `SecurityGroupIds`. `name` names the task in the physical id and the
 * errors.
 *
 * Options of the provider: `createOnly` runs the task at create only;
 * `stopWaitingAfter` ends the wait with success while the task still runs
 * (a log line says so), and the task then runs to its end alone;
 * `stopOnDelete` stops the task at a delete of the resource (a rollback),
 * waits until it has stopped, and gives the handlers the rights for it. Each option sets the handler
 * source and its rights in one place.
 */
export function runTaskProvider(
  scope: Construct,
  idPrefix: string,
  props: {
    name: string
    taskDefinition: ecs.TaskDefinition
    timeout: cdk.Duration
    /** Run the task at create only: an update does not run it again. */
    createOnly?: boolean
    /** End the wait with success after this time while the task runs. */
    stopWaitingAfter?: cdk.Duration
    /** The cluster in which a delete stops the task. */
    stopOnDelete?: { clusterArn: string }
  },
): cr.Provider {
  const onEventHandler = new lambda.Function(scope, `${idPrefix}OnEvent`, {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.onEvent",
    timeout: cdk.Duration.seconds(900),
    code: lambda.Code.fromInline(
      onEventSource(props.name, {
        createOnly: props.createOnly ?? false,
        stopOnDelete: props.stopOnDelete !== undefined,
      }),
    ),
  })

  const isCompleteHandler = new lambda.Function(
    scope,
    `${idPrefix}IsComplete`,
    {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.isComplete",
      timeout: cdk.Duration.seconds(900),
      code: lambda.Code.fromInline(
        isCompleteSource(props.name, {
          stopWaitingAfterSeconds: props.stopWaitingAfter?.toSeconds() ?? 0,
        }),
      ),
    },
  )

  onEventHandler.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["ecs:RunTask"],
      resources: [props.taskDefinition.taskDefinitionArn],
    }),
  )
  onEventHandler.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["ecs:TagResource"],
      resources: ["*"],
      conditions: { StringEquals: { "ecs:CreateAction": "RunTask" } },
    }),
  )
  onEventHandler.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["iam:PassRole"],
      resources: [
        props.taskDefinition.taskRole.roleArn,
        ...(props.taskDefinition.executionRole
          ? [props.taskDefinition.executionRole.roleArn]
          : []),
      ],
    }),
  )
  if (props.stopOnDelete) {
    onEventHandler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:ListTasks"],
        resources: ["*"],
        conditions: {
          ArnEquals: { "ecs:cluster": props.stopOnDelete.clusterArn },
        },
      }),
    )
    onEventHandler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:StopTask"],
        resources: ["*"],
        // Only the task that this provider started, not the other tasks of
        // the cluster.
        conditions: {
          ArnEquals: { "ecs:cluster": props.stopOnDelete.clusterArn },
          StringEquals: { "aws:ResourceTag/ctxpipe-run": props.name },
        },
      }),
    )
  }
  isCompleteHandler.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["ecs:DescribeTasks"],
      resources: ["*"],
    }),
  )

  return new cr.Provider(scope, `${idPrefix}Provider`, {
    onEventHandler,
    isCompleteHandler,
    queryInterval: cdk.Duration.seconds(10),
    totalTimeout: props.timeout,
  })
}

/** The source of the handler that starts the task (exported for tests). */
export function onEventSource(
  name: string,
  options: { createOnly: boolean; stopOnDelete: boolean },
): string {
  return `
const {
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
} = require("@aws-sdk/client-ecs");

exports.onEvent = async (event) => {
  const properties = event.ResourceProperties;
  if (event.RequestType === "Delete" && ${options.stopOnDelete}) {
    // A rollback: the task must not go on with its work.
    const ecs = new ECSClient({});
    // Each page of ListTasks of the provider, with one desired status.
    const list = async (desiredStatus) => {
      const found = [];
      let nextToken;
      do {
        const listed = await ecs.send(
          new ListTasksCommand({
            cluster: properties.ClusterArn,
            startedBy: "ctxpipe-${name}",
            desiredStatus,
            nextToken,
          }),
        );
        found.push(...(listed.taskArns || []));
        nextToken = listed.nextToken;
      } while (nextToken);
      return found;
    };
    // No task of the provider goes on.
    const running = await list("RUNNING");
    for (const task of running) {
      await ecs.send(
        new StopTaskCommand({
          cluster: properties.ClusterArn,
          task,
          reason: "The ${name} resource was deleted",
        }),
      );
    }
    // StopTask only asks for the stop: the wait goes on until each task
    // has stopped, also a task that ECS already stops (desired STOPPED).
    const tasks = [...new Set([...running, ...(await list("STOPPED"))])];
    if (tasks.length > 0)
      return {
        PhysicalResourceId: event.PhysicalResourceId || "ctxpipe-${name}",
        Data: {
          ClusterArn: properties.ClusterArn,
          StoppedTasks: JSON.stringify(tasks),
        },
      };
  }
  if (
    event.RequestType === "Delete" ||
    (event.RequestType === "Update" && ${options.createOnly})
  ) {
    return {
      PhysicalResourceId: event.PhysicalResourceId || "ctxpipe-${name}",
      Data: { Skipped: "true" },
    };
  }

  const ecs = new ECSClient({});
  const runTaskResponse = await ecs.send(
    new RunTaskCommand({
      cluster: properties.ClusterArn,
      taskDefinition: properties.TaskDefinitionArn,
      launchType: "FARGATE",
      startedBy: "ctxpipe-${name}",
      // The stop at a delete may stop only a task with this tag.
      tags: [{ key: "ctxpipe-run", value: "${name}" }],
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: properties.SubnetIds,
          securityGroups: properties.SecurityGroupIds,
          assignPublicIp: "DISABLED",
        },
      },
    }),
  );

  if (!runTaskResponse.tasks || runTaskResponse.tasks.length === 0) {
    const failures = (runTaskResponse.failures || []).map((failure) => ({
      arn: failure.arn,
      reason: failure.reason,
      detail: failure.detail,
    }));
    throw new Error("Failed to start the ${name} task: " + JSON.stringify(failures));
  }

  const taskArn = runTaskResponse.tasks[0].taskArn;
  if (!taskArn) {
    throw new Error("The ${name} task started without task ARN");
  }

  return {
    PhysicalResourceId: "ctxpipe-${name}",
    Data: {
      ClusterArn: properties.ClusterArn,
      TaskArn: taskArn,
      StartedAt: String(Date.now()),
    },
  };
};
`
}

/** The source of the handler that waits for the task (exported for tests). */
export function isCompleteSource(
  name: string,
  options: { stopWaitingAfterSeconds: number },
): string {
  return `
const { ECSClient, DescribeTasksCommand } = require("@aws-sdk/client-ecs");

exports.isComplete = async (event) => {
  if (event.RequestType === "Delete") {
    // The tasks that a delete stopped: it ends when each has stopped.
    const stopped = JSON.parse((event.Data && event.Data.StoppedTasks) || "[]");
    const ecs = new ECSClient({});
    for (let start = 0; start < stopped.length; start += 100) {
      const described = await ecs.send(
        new DescribeTasksCommand({
          cluster: event.Data.ClusterArn,
          tasks: stopped.slice(start, start + 100),
        }),
      );
      // ECS forgets a task some time after it stopped: MISSING.
      const failures = (described.failures || []).filter((failure) => failure.reason !== "MISSING");
      if (failures.length > 0) {
        throw new Error("Failed to describe the stopped ${name} tasks: " + JSON.stringify(failures));
      }
      if ((described.tasks || []).some((task) => task.lastStatus !== "STOPPED")) {
        return { IsComplete: false };
      }
    }
    return { IsComplete: true };
  }
  if (event.Data && event.Data.Skipped) {
    return { IsComplete: true };
  }

  const clusterArn = event.Data.ClusterArn;
  const taskArn = event.Data.TaskArn;
  if (!clusterArn || !taskArn) {
    throw new Error("Missing ${name} task identifiers");
  }

  const ecs = new ECSClient({});
  const describeResponse = await ecs.send(
    new DescribeTasksCommand({
      cluster: clusterArn,
      tasks: [taskArn],
    }),
  );

  if (describeResponse.failures && describeResponse.failures.length > 0) {
    throw new Error("Failed to describe the ${name} task: " + JSON.stringify(describeResponse.failures));
  }

  const task = describeResponse.tasks && describeResponse.tasks[0];
  if (!task) {
    throw new Error("The ${name} task is not in DescribeTasks");
  }

  if (task.lastStatus !== "STOPPED") {
    const limit = ${options.stopWaitingAfterSeconds};
    const waited = (Date.now() - Number(event.Data.StartedAt || Date.now())) / 1000;
    if (limit > 0 && waited >= limit) {
      console.log(
        "The ${name} task " + taskArn + " still runs after " + Math.round(waited) +
          " s. The deploy goes on, and the task runs to its end alone.",
      );
      return { IsComplete: true, Data: { StoppedReason: "STILL_RUNNING" } };
    }
    return { IsComplete: false };
  }

  // A task that did not start, or a container with no exit code, did not
  // do its work: each container must exit with 0.
  const failedContainer = (task.containers || []).find((container) => container.exitCode !== 0);
  if (task.stopCode === "TaskFailedToStart" || !task.containers || task.containers.length === 0 || failedContainer) {
    throw new Error(
      "The ${name} task failed: " +
        JSON.stringify({
          stoppedReason: task.stoppedReason,
          stopCode: task.stopCode,
          containerName: failedContainer && failedContainer.name,
          exitCode: failedContainer && failedContainer.exitCode,
          reason: failedContainer && failedContainer.reason,
        }),
    );
  }

  return {
    IsComplete: true,
    Data: {
      StoppedReason: task.stoppedReason || "COMPLETED",
    },
  };
};
`
}
