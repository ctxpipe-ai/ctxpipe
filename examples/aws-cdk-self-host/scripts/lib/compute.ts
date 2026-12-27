import {
  type EC2Client,
  type Instance,
  paginateDescribeInstances,
} from "@aws-sdk/client-ec2"
import {
  DescribeServicesCommand,
  type ECSClient,
  paginateListServices,
  paginateListTasks,
} from "@aws-sdk/client-ecs"

import { errorName } from "./aws"
import type { StackInventory } from "./stack"

/*
 * The compute that a stack delete can leave. The brokers start the agent
 * tasks and ECS starts their instances, so CloudFormation knows neither. The
 * caller gives the ids from the stack's own resources (stack.ts).
 */

/** The states of an instance that is not on its way out. */
export const LIVE_INSTANCE_STATES = [
  "pending",
  "running",
  "stopping",
  "stopped",
]

/**
 * The instances of the stack: those with an instance profile of the stack
 * (each host, and each Managed Instance of the agent tasks), and those in a
 * VPC that the stack made. An instance needs no tag for this. EC2 leaves out
 * the Managed Instances of ECS unless a call asks for them.
 */
export async function stackInstances(
  ec2: EC2Client,
  {
    instanceProfileNames,
    vpcIds,
  }: Pick<StackInventory, "instanceProfileNames" | "vpcIds">,
): Promise<Instance[]> {
  const found = new Map<string, Instance>()
  for (const filter of [
    {
      Name: "iam-instance-profile.arn",
      Values: instanceProfileNames.map((name) => `*:instance-profile/${name}`),
    },
    { Name: "vpc-id", Values: vpcIds },
  ]) {
    // At most 200 values fit in one filter of EC2.
    for (let at = 0; at < filter.Values.length; at += 200)
      for await (const page of paginateDescribeInstances(
        { client: ec2 },
        {
          IncludeManagedResources: true,
          Filters: [
            { Name: filter.Name, Values: filter.Values.slice(at, at + 200) },
            { Name: "instance-state-name", Values: LIVE_INSTANCE_STATES },
          ],
        },
      ))
        for (const { Instances = [] } of page.Reservations ?? [])
          for (const instance of Instances)
            if (instance.InstanceId) found.set(instance.InstanceId, instance)
  }
  return [...found.values()]
}

/**
 * One line for each service that still runs and each task that ECS still
 * wants to run in the clusters. A cluster that is gone has none.
 */
export async function runningInClusters(
  ecs: ECSClient,
  clusterArns: string[],
): Promise<string[]> {
  const left: string[] = []
  for (const cluster of clusterArns)
    try {
      for await (const { serviceArns = [] } of paginateListServices(
        { client: ecs },
        // DescribeServices takes at most 10.
        { cluster, maxResults: 10 },
      )) {
        if (serviceArns.length === 0) continue
        const { services = [] } = await ecs.send(
          new DescribeServicesCommand({ cluster, services: serviceArns }),
        )
        for (const service of services)
          if (
            (service.desiredCount ?? 0) > 0 ||
            (service.runningCount ?? 0) > 0
          )
            left.push(
              `ECS service: ${service.serviceName} (desired=${service.desiredCount}, running=${service.runningCount})`,
            )
      }
      for await (const { taskArns = [] } of paginateListTasks(
        { client: ecs },
        { cluster, desiredStatus: "RUNNING" },
      ))
        for (const task of taskArns) left.push(`ECS task: ${task}`)
    } catch (error) {
      if (errorName(error) !== "ClusterNotFoundException") throw error
    }
  return left
}
