// The AWS checks of `ctxpipe aws verify`: the caller, the stack, the ECS
// services, the two EC2 hosts and the SES identity of the admin address.
// Each makes read calls only.

import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
} from "@aws-sdk/client-auto-scaling"
import {
  CloudFormationClient,
  DescribeStacksCommand,
  type Stack,
} from "@aws-sdk/client-cloudformation"
import { DescribeServicesCommand, ECSClient } from "@aws-sdk/client-ecs"
import {
  GetAccountCommand,
  GetEmailIdentityCommand,
  SESv2Client,
} from "@aws-sdk/client-sesv2"
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"
import { loadSharedConfigFiles } from "@smithy/shared-ini-file-loader"

import {
  awsCommand,
  type DoctorContext,
  errorMessage,
  errorName,
  shellCommand,
  stackIsMissing,
} from "../doctor/context.js"
import type { CheckResult } from "../result.js"

/** `sts:GetCallerIdentity`: the credentials work. */
export async function checkCaller(
  context: DoctorContext,
): Promise<CheckResult> {
  const { profile } = context.settings
  try {
    const identity = await new STSClient(context.aws()).send(
      new GetCallerIdentityCommand({}),
    )
    return {
      id: "aws.credentials",
      status: "pass",
      detail: `Account ${identity.Account}, as ${identity.Arn}.`,
    }
  } catch (error) {
    const { configFile } = await loadSharedConfigFiles()
    const section = configFile[profile ?? "default"]
    const sso = !!(section?.sso_session ?? section?.sso_start_url)
    return {
      id: "aws.credentials",
      status: "needs_person",
      detail: `No valid AWS credentials${profile ? ` for the profile ${profile}` : ""}: ${errorMessage(error)}`,
      fix: {
        ...(sso
          ? {
              command: shellCommand(
                "aws",
                "sso",
                "login",
                "--profile",
                profile ?? "default",
              ),
            }
          : {}),
        say: "Sign in to the AWS account of the deploy, then tell me when you are done.",
        wait: "minutes",
      },
    }
  }
}

/** The outputs of the stack that verify reads. */
export interface StackOutputs {
  appUrl?: string
  sandboxHostGroup?: string
  knowledgeStoreGroup?: string
}

/** The stack is `CREATE_COMPLETE` or `UPDATE_COMPLETE`. Gives its outputs when it is. */
export async function checkStack(
  context: DoctorContext,
): Promise<{ result: CheckResult; outputs?: StackOutputs }> {
  const { stackName, region } = context.settings
  let stack: Stack | undefined
  try {
    const found = await new CloudFormationClient(context.aws()).send(
      new DescribeStacksCommand({ StackName: stackName }),
    )
    stack = found.Stacks?.[0]
  } catch (error) {
    if (!stackIsMissing(error)) throw error
  }
  const status = stack?.StackStatus
  if (!stack || !status)
    return {
      result: {
        id: "stack.status",
        status: "fail",
        detail: `No stack ${stackName} in ${region}.`,
        fix: {
          command: "npx ctxpipe@latest aws deploy --yes",
          say: `There is no ctxpipe stack ${stackName} in ${region}. Deploy it, or give the --stack-name and --region of the deploy.`,
        },
      },
    }
  if (status !== "CREATE_COMPLETE" && status !== "UPDATE_COMPLETE")
    return {
      result: {
        id: "stack.status",
        status: "fail",
        detail: `The stack ${stackName} is ${status}${stack.StackStatusReason ? `: ${stack.StackStatusReason}` : ""}.`,
        fix: status.endsWith("_IN_PROGRESS")
          ? {
              say: "A change of the stack runs now. Wait until it ends, then run verify again.",
              wait: "up to an hour",
            }
          : {
              command: "npx ctxpipe@latest aws doctor",
              say: "The last change of the stack did not complete. Run doctor for the fix of the stack state, then deploy again.",
            },
      },
    }
  const output = (key: string) =>
    stack.Outputs?.find((o) => o.OutputKey === key)?.OutputValue
  return {
    result: {
      id: "stack.status",
      status: "pass",
      detail: `The stack ${stackName} in ${region} is ${status}.`,
    },
    outputs: {
      appUrl: output("AppUrl"),
      sandboxHostGroup: output("SandboxHostAutoScalingGroupName"),
      knowledgeStoreGroup: output("KnowledgeStoreAutoScalingGroupName"),
    },
  }
}

/** Each ECS service of the stack runs its desired count, with no rollout in progress. */
export async function checkServices(
  context: DoctorContext,
): Promise<CheckResult> {
  const resources = await context.stackResources()
  const cluster = resources.find(
    (r) => r.ResourceType === "AWS::ECS::Cluster",
  )?.PhysicalResourceId
  const arns = resources
    .filter((r) => r.ResourceType === "AWS::ECS::Service")
    .flatMap((r) => (r.PhysicalResourceId ? [r.PhysicalResourceId] : []))
  if (!cluster || arns.length === 0)
    return {
      id: "ecs.services",
      status: "fail",
      detail: `The stack ${context.settings.stackName} has no ECS cluster or service.`,
    }
  const client = new ECSClient(context.aws())
  const lines: string[] = []
  const short: string[] = []
  // DescribeServices takes at most 10 services at a time.
  for (let start = 0; start < arns.length; start += 10) {
    const found = await client.send(
      new DescribeServicesCommand({
        cluster,
        services: arns.slice(start, start + 10),
      }),
    )
    for (const failure of found.failures ?? [])
      short.push(`${failure.arn}: ${failure.reason}`)
    for (const service of found.services ?? []) {
      const name = service.serviceName ?? "?"
      const running = service.runningCount ?? 0
      const desired = service.desiredCount ?? 0
      const rollouts = service.deployments?.length ?? 0
      lines.push(`${name} ${running}/${desired}`)
      if (running !== desired || rollouts > 1)
        short.push(
          `${name} runs ${running} of ${desired} tasks${rollouts > 1 ? ` and has ${rollouts} deployments` : ""}`,
        )
    }
  }
  if (short.length === 0)
    return {
      id: "ecs.services",
      status: "pass",
      detail: `Each ECS service runs its desired count: ${lines.join(", ")}.`,
    }
  return {
    id: "ecs.services",
    status: "fail",
    detail: `Not each ECS service runs its desired count: ${short.join("; ")}.`,
    fix: {
      command: awsCommand(
        context.settings,
        "ecs",
        "describe-services",
        "--cluster",
        cluster,
        "--services",
        ...arns,
        "--query",
        "services[].events[:5]",
      ),
      say: "ECS starts a stopped task again. Wait some minutes, then run verify again. When a service stays short, the command shows its newest events.",
      wait: "about 10 minutes",
    },
  }
}

/**
 * The EC2 host of an Auto Scaling group of the stack is ready. The host
 * signals CloudFormation only after its own readiness probe (Docker over TLS
 * for the sandbox host, the ClickHouse answer for the knowledge store), and
 * the stack cannot complete without that signal. Thus a complete stack and
 * an instance that is `InService` and `Healthy` now prove a ready host.
 */
export async function checkHost(
  context: DoctorContext,
  id: "sandbox.host" | "knowledge.store",
  group: string | undefined,
): Promise<CheckResult> {
  const label = id === "sandbox.host" ? "sandbox host" : "knowledge store"
  if (!group)
    return {
      id,
      status: id === "sandbox.host" ? "skip" : "fail",
      detail: `The stack has no output with the Auto Scaling group of the ${label}.`,
    }
  const found = await new AutoScalingClient(context.aws()).send(
    new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [group] }),
  )
  const instances = found.AutoScalingGroups?.[0]?.Instances ?? []
  const desired = found.AutoScalingGroups?.[0]?.DesiredCapacity ?? 1
  const ready = instances.filter(
    (i) => i.LifecycleState === "InService" && i.HealthStatus === "Healthy",
  )
  if (ready.length > 0 && ready.length >= desired)
    return {
      id,
      status: "pass",
      detail: `The ${label} ${ready.map((i) => i.InstanceId).join(", ")} is in service and healthy; it signaled ready to CloudFormation.`,
    }
  const states = instances.map(
    (i) => `${i.InstanceId} ${i.LifecycleState} ${i.HealthStatus}`,
  )
  return {
    id,
    status: "fail",
    detail: `The ${label} is not ready: ${states.length > 0 ? states.join(", ") : "the group has no instance"}.`,
    fix: {
      command: awsCommand(
        context.settings,
        "autoscaling",
        "describe-scaling-activities",
        "--auto-scaling-group-name",
        group,
        "--max-items",
        "5",
      ),
      say: `The Auto Scaling group starts a new ${label} after a failure. Wait some minutes, then run verify again. When it stays not ready, the command shows why.`,
      wait: "about 10 minutes",
    },
  }
}

/**
 * When SES is in the sandbox, it sends only to verified identities, so the
 * first user can sign up only when the admin address (or its domain) is a
 * verified SES identity. `ctxpipe aws deploy` makes the address identity.
 */
export async function checkAdminIdentity(
  context: DoctorContext,
): Promise<CheckResult> {
  const { region, adminEmail, stackName } = context.settings
  const ses = new SESv2Client(context.aws())
  const account = await ses.send(new GetAccountCommand({}))
  if (account.ProductionAccessEnabled)
    return {
      id: "ses.admin",
      status: "skip",
      detail: `SES has production access in ${region}: it sends to each address.`,
    }
  if (!adminEmail)
    return {
      id: "ses.admin",
      status: "warn",
      detail: `Not tested: SES is in the sandbox in ${region}, and the admin address is not known.`,
      fix: {
        say: "Give --admin-email, or run verify in the app folder of `ctxpipe aws init`.",
      },
    }
  const identity = async (name: string) => {
    try {
      return await ses.send(
        new GetEmailIdentityCommand({ EmailIdentity: name }),
      )
    } catch (error) {
      if (errorName(error) === "NotFoundException") return undefined
      throw error
    }
  }
  // A verified domain identity (for example the sender domain of the stack)
  // also lets SES send to each address of the domain.
  const domain = adminEmail.split("@").pop() ?? ""
  const address = await identity(adminEmail)
  const verified = address?.VerifiedForSendingStatus
    ? adminEmail
    : (await identity(domain))?.VerifiedForSendingStatus
      ? domain
      : undefined
  if (verified)
    return {
      id: "ses.admin",
      status: "pass",
      detail: `SES is in the sandbox in ${region}, and the SES identity ${verified} is verified: the admin can get the sign-up mail.`,
    }
  if (!address)
    return {
      id: "ses.admin",
      status: "fail",
      detail: `SES is in the sandbox in ${region}, and ${adminEmail} is not an SES identity: SES cannot send the sign-up mail to it.`,
      fix: {
        command: awsCommand(
          context.settings,
          "sesv2",
          "create-email-identity",
          "--email-identity",
          adminEmail,
          "--tags",
          `Key=ctxpipe:stack,Value=${stackName}`,
        ),
        say: `\`ctxpipe aws deploy\` makes ${adminEmail} an SES identity. The command makes it now; then click the link in the mail from AWS.`,
      },
    }
  return {
    id: "ses.admin",
    status: "needs_person",
    detail: `SES is in the sandbox in ${region}, and the SES identity ${adminEmail} is ${address.VerificationStatus ?? "not verified"}.`,
    fix: {
      command: awsCommand(
        context.settings,
        "ses",
        "verify-email-identity",
        "--email-address",
        adminEmail,
      ),
      say: `Open the mail from Amazon Web Services at ${adminEmail} and click the verification link. The link is valid for 24 hours; the command sends a new one. Then tell me when you are done.`,
      wait: "minutes",
    },
  }
}
