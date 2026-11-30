import {
  type CloudFormationClient,
  paginateListStackResources,
} from "@aws-sdk/client-cloudformation"
import {
  type CloudWatchLogsClient,
  DescribeLogStreamsCommand,
  paginateFilterLogEvents,
} from "@aws-sdk/client-cloudwatch-logs"

/*
 * How long each backend task took from the start of its process to the
 * listen of its server. ECS registers the task in the target group before
 * the listen, so a slow start fails the ALB health check (CTX-1774). The
 * teardown deletes the logs, so the run reads them first.
 */

export type BackendStart = {
  /** The first log line of the task's process. */
  processStart: string
  /** The `Started server` line, if the task logged one. */
  listen: string | undefined
  seconds: number | undefined
}

export async function backendStarts(
  clients: { cfn: CloudFormationClient; logs: CloudWatchLogsClient },
  stackName: string,
  since: Date,
): Promise<BackendStart[]> {
  let logGroupName: string | undefined
  for await (const page of paginateListStackResources(
    { client: clients.cfn },
    { StackName: stackName },
  ))
    for (const r of page.StackResourceSummaries ?? [])
      if (
        r.ResourceType === "AWS::Logs::LogGroup" &&
        r.LogicalResourceId?.includes("BackendTaskbackendLogGroup")
      )
        logGroupName = r.PhysicalResourceId
  if (!logGroupName) return []

  const listens = new Map<string, number>()
  for await (const page of paginateFilterLogEvents(
    { client: clients.logs },
    {
      logGroupName,
      startTime: since.getTime(),
      filterPattern: '"Started server"',
    },
  ))
    for (const e of page.events ?? [])
      if (e.logStreamName && e.timestamp && !listens.has(e.logStreamName))
        listens.set(e.logStreamName, e.timestamp)

  // Each task writes one stream. A task that never listened has no
  // `Started server` line, so it shows with no listen.
  const { logStreams = [] } = await clients.logs.send(
    new DescribeLogStreamsCommand({
      logGroupName,
      orderBy: "LastEventTime",
      descending: true,
      limit: 20,
    }),
  )
  const starts: BackendStart[] = []
  for (const stream of logStreams) {
    const first = stream.firstEventTimestamp
    if (first === undefined || first < since.getTime()) continue
    const listen = listens.get(stream.logStreamName ?? "")
    starts.push({
      processStart: new Date(first).toISOString(),
      listen: listen === undefined ? undefined : new Date(listen).toISOString(),
      seconds:
        listen === undefined ? undefined : Math.round((listen - first) / 1000),
    })
  }
  return starts.sort((a, b) => a.processStart.localeCompare(b.processStart))
}
