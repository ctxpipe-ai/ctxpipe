// The failure report of a deploy (ADR-076 decisions 2.3 and 3): the
// evidence of a failed deploy, and the known causes in it. `ctxpipe aws
// deploy` and the release test of examples/aws-cdk-self-host use it.

import {
  CloudFormationClient,
  type CloudFormationClientConfig,
  DescribeStackEventsCommand,
  paginateListStackResources,
} from "@aws-sdk/client-cloudformation"
import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
} from "@aws-sdk/client-ecs"
import {
  DescribeTargetHealthCommand,
  ElasticLoadBalancingV2Client,
} from "@aws-sdk/client-elastic-load-balancing-v2"

/*
 * Why a deploy failed. After a rollback, the stack events, the events and
 * the stopped tasks of each ECS service, and the health of each target are
 * the evidence. The rollback of a new stack deletes the cluster and its
 * tasks, so read the evidence at the first failed stack event.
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

/**
 * The config of the AWS SDK clients: the region, and the credentials or the
 * request handler of the caller. The CLI makes the clients, so a caller
 * with another version of the SDK can give its config.
 */
export type AwsClientConfig = Pick<
  CloudFormationClientConfig,
  "region" | "credentials" | "requestHandler"
>

export async function deployFailure(
  config: AwsClientConfig,
  stackName: string,
): Promise<DeployFailure> {
  const cfn = new CloudFormationClient(config)
  const ecs = new ECSClient(config)
  const elb = new ElasticLoadBalancingV2Client(config)
  const newest = 5
  const resources: { type: string; id: string }[] = []
  for await (const page of paginateListStackResources(
    { client: cfn },
    { StackName: stackName },
  ))
    for (const r of page.StackResourceSummaries ?? [])
      if (r.ResourceType && r.PhysicalResourceId)
        resources.push({ type: r.ResourceType, id: r.PhysicalResourceId })
  const ids = (type: string) =>
    resources.filter((r) => r.type === type).map((r) => r.id)

  // The first page holds the newest events.
  const { StackEvents = [] } = await cfn.send(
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
    const described = await ecs.send(
      new DescribeServicesCommand({ cluster, services: serviceArns }),
    )
    for (const service of described.services ?? []) {
      const { taskArns = [] } = await ecs.send(
        new ListTasksCommand({
          cluster,
          serviceName: service.serviceName,
          desiredStatus: "STOPPED",
        }),
      )
      const tasks =
        taskArns.length > 0
          ? ((
              await ecs.send(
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
    const { TargetHealthDescriptions = [] } = await elb.send(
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

/** A known cause of a failed deploy: the doctor check that finds it, the line that shows it, and its fix. */
export interface KnownCause {
  check: string
  evidence: string
  /** The text that the agent can give to the user. */
  say: string
}

const doctorFirst =
  "Run `ctxpipe aws doctor`: the check names the fix. Then run `ctxpipe aws deploy --yes` again."

/**
 * The known causes, from the failures of the release runs. Each pattern
 * matches the text of AWS or of the CDK CLI, not our own text.
 */
const causes: { check: string; pattern: RegExp; say: string }[] = [
  {
    check: "aws.credentials",
    pattern:
      /Token is expired|ExpiredToken|security token included in the request is (expired|invalid)/i,
    say: `The AWS session ended during the deploy. Sign in again (aws sso login) with a session that lasts at least 45 minutes. ${doctorFirst}`,
  },
  {
    check: "stack.state",
    pattern:
      /is in (ROLLBACK_COMPLETE|ROLLBACK_FAILED|DELETE_FAILED|UPDATE_ROLLBACK_FAILED) state/,
    say: `CloudFormation cannot update the stack in its current state. ${doctorFirst}`,
  },
  {
    check: "cdk.bootstrap",
    pattern:
      /requires bootstrap stack version|\/cdk-bootstrap\/\w+\/version|Is account \d+ bootstrapped/i,
    say: `The CDK bootstrap stack of this account and region is missing or old. ${doctorFirst}`,
  },
  {
    check: "aurora.version",
    pattern: /Cannot find version \S+ for aurora-postgresql/i,
    say: "The region does not offer the Aurora PostgreSQL version that the installed @ctxpipe/aws-cdk pins. Install a newer @ctxpipe/aws-cdk in the app folder (npm install @ctxpipe/aws-cdk@latest), then run `ctxpipe aws doctor`.",
  },
  {
    check: "bedrock.models",
    pattern: /not available for this account/i,
    say: `A Bedrock model of the stack is not available for this account. ${doctorFirst}`,
  },
  {
    check: "dns.record",
    pattern: /Tried to create resource record set .* but it already exists/i,
    say: `A DNS record of the domain is there already, and the stack cannot make it. Choose another domain, or remove the record. ${doctorFirst}`,
  },
  {
    check: "ses.identity",
    pattern: /EmailIdentity.*already exists|identity .* already exists/i,
    say: `An SES identity of the sender domain is there already, and the stack cannot make it. ${doctorFirst}`,
  },
  {
    check: "decision.key",
    pattern: /Secrets Manager can't find the specified secret/i,
    say: `The secret of the decision-model key is not there. Make an API key at openrouter.ai. Put it in AWS Secrets Manager at ctxpipe/<stack name>/decision-model-api-key (in the AWS console), or export OPENROUTER_API_KEY in a terminal of your own before you start me. Do not paste the key into this chat, and do not type it in a command that I run. ${doctorFirst}`,
  },
  {
    check: "quotas.compute",
    pattern:
      /VcpuLimitExceeded|VpcLimitExceeded|AddressLimitExceeded|maximum number of (VPCs|addresses)|limit on the number of vCPUs|requested more vCPU capacity/i,
    say: `A service quota of the account is too low for the size. ${doctorFirst}`,
  },
]

/**
 * The known causes in the evidence of a failed deploy and in the output of
 * `cdk deploy`. One cause for each check, with the first line that shows it.
 */
export function knownCauses(
  failure: DeployFailure | undefined,
  cdkOutput: string,
): KnownCause[] {
  const lines = [
    ...(failure?.stackEvents ?? []),
    ...(failure?.services ?? []).flatMap((s) => [
      ...s.events,
      ...s.stoppedTasks.flatMap((t) => [t.reason, ...t.containers]),
    ]),
    ...(failure?.targets ?? []),
    ...cdkOutput.split("\n"),
  ]
  const found: KnownCause[] = []
  for (const { check, pattern, say } of causes) {
    const line = lines.find((l) => pattern.test(l))
    if (line) found.push({ check, evidence: line.trim(), say })
  }
  return found
}
