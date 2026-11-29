import {
  type CloudFormationClient,
  DescribeStackEventsCommand,
  paginateListStackResources,
} from "@aws-sdk/client-cloudformation"
import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  type ECSClient,
  ListTasksCommand,
} from "@aws-sdk/client-ecs"
import {
  DescribeTargetHealthCommand,
  type ElasticLoadBalancingV2Client,
} from "@aws-sdk/client-elastic-load-balancing-v2"

/*
 * Why a deploy failed, read before the teardown deletes the stack. After a
 * rollback, the stack events, the events and the stopped tasks of each ECS
 * service, and the health of each target are the evidence; ECS keeps a
 * stopped task for about one hour.
 */

export type DeployFailure = {
  /** The newest failed stack events: `<time> <resource> <status>: <reason>`. */
  stackEvents: string[]
  services: {
    service: string
    /** The newest events of the service. */
    events: string[]
    /** The newest stopped tasks: the reason, and each container's exit. */
    stoppedTasks: { reason: string; containers: string[] }[]
  }[]
  /** Each target of each target group: `<group> <target>:<port> <state> <reason>`. */
  targets: string[]
}

export async function deployFailure(
  clients: {
    cfn: CloudFormationClient
    ecs: ECSClient
    elb: ElasticLoadBalancingV2Client
  },
  stackName: string,
): Promise<DeployFailure> {
  const newest = 5
  const resources: { type: string; id: string }[] = []
  for await (const page of paginateListStackResources(
    { client: clients.cfn },
    { StackName: stackName },
  ))
    for (const r of page.StackResourceSummaries ?? [])
      if (r.ResourceType && r.PhysicalResourceId)
        resources.push({ type: r.ResourceType, id: r.PhysicalResourceId })
  const ids = (type: string) =>
    resources.filter((r) => r.type === type).map((r) => r.id)

  // The first page holds the newest events.
  const { StackEvents = [] } = await clients.cfn.send(
    new DescribeStackEventsCommand({ StackName: stackName }),
  )
  const stackEvents = StackEvents.filter((e) =>
    e.ResourceStatus?.endsWith("_FAILED"),
  )
    .slice(0, 10)
    .map(
      (e) =>
        `${e.Timestamp?.toISOString()} ${e.LogicalResourceId} ${e.ResourceStatus}: ${e.ResourceStatusReason ?? ""}`,
    )

  const services: DeployFailure["services"] = []
  const cluster = ids("AWS::ECS::Cluster")[0]
  const serviceArns = ids("AWS::ECS::Service")
  if (cluster && serviceArns.length > 0) {
    // DescribeServices takes at most 10 services; the stack has fewer.
    const described = await clients.ecs.send(
      new DescribeServicesCommand({ cluster, services: serviceArns }),
    )
    for (const service of described.services ?? []) {
      const { taskArns = [] } = await clients.ecs.send(
        new ListTasksCommand({
          cluster,
          serviceName: service.serviceName,
          desiredStatus: "STOPPED",
        }),
      )
      const tasks =
        taskArns.length > 0
          ? ((
              await clients.ecs.send(
                new DescribeTasksCommand({
                  cluster,
                  tasks: taskArns.slice(0, newest),
                }),
              )
            ).tasks ?? [])
          : []
      services.push({
        service: service.serviceName ?? "",
        events: (service.events ?? [])
          .slice(0, newest)
          .map((e) => `${e.createdAt?.toISOString()} ${e.message}`),
        stoppedTasks: tasks.map((task) => ({
          reason: task.stoppedReason ?? "",
          containers: (task.containers ?? []).map(
            (c) =>
              `${c.name} exit ${c.exitCode ?? "none"}${c.reason ? `: ${c.reason}` : ""}`,
          ),
        })),
      })
    }
  }

  const targets: string[] = []
  for (const group of ids("AWS::ElasticLoadBalancingV2::TargetGroup")) {
    const { TargetHealthDescriptions = [] } = await clients.elb.send(
      new DescribeTargetHealthCommand({ TargetGroupArn: group }),
    )
    const name = group.split(":").pop() ?? group
    for (const t of TargetHealthDescriptions)
      targets.push(
        `${name} ${t.Target?.Id}:${t.Target?.Port} ${t.TargetHealth?.State} ${t.TargetHealth?.Reason ?? ""} ${t.TargetHealth?.Description ?? ""}`.trim(),
      )
  }

  return { stackEvents, services, targets }
}
