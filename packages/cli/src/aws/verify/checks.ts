// The AWS checks of `ctxpipe aws verify`: the caller, the stack, the ECS
// services, the two EC2 hosts, the SES identity of the admin address, and
// the records of external DNS. Each makes read calls only.

import { lookup } from "node:dns/promises"

import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
} from "@aws-sdk/client-auto-scaling"
import type { Stack } from "@aws-sdk/client-cloudformation"
import { DescribeServicesCommand, ECSClient } from "@aws-sdk/client-ecs"
import {
  ListInstancesCommand,
  ServiceDiscoveryClient,
} from "@aws-sdk/client-servicediscovery"
import {
  GetAccountCommand,
  GetEmailIdentityCommand,
  SESv2Client,
} from "@aws-sdk/client-sesv2"
import {
  DescribeInstanceInformationCommand,
  SSMClient,
} from "@aws-sdk/client-ssm"
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"

import { readAppConfig } from "../app-config.js"
import { noCredentials } from "../doctor/checks/account.js"
import {
  type DnsRecord,
  parseDnsRecords,
  recordLines,
} from "../doctor/checks/dns.js"
import {
  awsCommand,
  describeStack,
  type DoctorContext,
  errorName,
  errorText,
  profileArgs,
  shellCommand,
} from "../doctor/context.js"
import type { CheckResult } from "../result.js"

/** `sts:GetCallerIdentity`: the credentials work. */
export async function checkCaller(
  context: DoctorContext,
): Promise<CheckResult> {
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
    return noCredentials(context.settings.profile, error)
  }
}

/**
 * The value of a stack output of the construct. CDK gives an output of a
 * nested construct the path and a hash as its key, for example
 * `CtxPipeOutputsAppUrlD312BE55` for the output `AppUrl`.
 */
export function stackOutput(stack: Stack, name: string): string | undefined {
  const key = new RegExp(`^[A-Za-z0-9]*Outputs${name}[0-9A-F]{8}$`)
  return stack.Outputs?.find((o) => key.test(o.OutputKey ?? ""))?.OutputValue
}

/** The stack is `CREATE_COMPLETE` or `UPDATE_COMPLETE`. Gives the stack when it is. */
export async function checkStack(
  context: DoctorContext,
): Promise<{ result: CheckResult; stack?: Stack }> {
  const { stackName, region, profile, app } = context.settings
  const stack = await describeStack(context)
  const status = stack?.StackStatus
  const file = app && readAppConfig(app.dir)
  const deploys =
    file?.stackName === stackName && file.region === region
      ? app?.dir
      : undefined
  if (!stack || !status)
    return {
      result: {
        id: "stack.status",
        status: "fail",
        detail: `No stack ${stackName} in ${region}${profile ? ` for the profile ${profile}` : ""}.`,
        fix: {
          // `aws deploy` deploys the stack of the app folder, so it fits only
          // when that is the stack and the region of this run.
          ...(deploys
            ? {
                command: shellCommand(
                  "npx",
                  "ctxpipe@latest",
                  "aws",
                  "deploy",
                  "--yes",
                  "--dir",
                  deploys,
                  ...profileArgs(context.settings),
                ),
              }
            : {}),
          say: `There is no ctxpipe stack ${stackName} in ${region}. Give the --stack-name, --region and --profile of the deploy, or deploy it with \`npx ctxpipe@latest aws deploy --yes\` in the app folder.`,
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
              // The flags of this run, so that doctor reads the same stack.
              command: shellCommand(
                "npx",
                "ctxpipe@latest",
                "aws",
                "doctor",
                ...(app ? ["--dir", app.dir] : []),
                "--stack-name",
                stackName,
                "--region",
                region,
                ...profileArgs(context.settings),
              ),
              say: "The last change of the stack did not complete. Run doctor for the fix of the stack state, then deploy again.",
            },
      },
    }
  return {
    result: {
      id: "stack.status",
      status: "pass",
      detail: `The stack ${stackName} in ${region} is ${status}.`,
    },
    stack,
  }
}

/** Each ECS service of the stack runs its desired count, with one deployment whose rollout is COMPLETED. */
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
  const counts: string[] = []
  const notReady: string[] = []
  // DescribeServices takes at most 10 services at a time.
  for (let start = 0; start < arns.length; start += 10) {
    const found = await client.send(
      new DescribeServicesCommand({
        cluster,
        services: arns.slice(start, start + 10),
      }),
    )
    for (const failure of found.failures ?? [])
      notReady.push(`${failure.arn}: ${failure.reason}`)
    for (const service of found.services ?? []) {
      const name = service.serviceName ?? "?"
      const running = service.runningCount ?? 0
      const desired = service.desiredCount ?? 0
      const deployments = service.deployments ?? []
      counts.push(`${name} ${running}/${desired}`)
      if (running !== desired)
        notReady.push(`${name} runs ${running} of ${desired} tasks`)
      // A ready service has exactly one deployment, and its rollout is COMPLETED.
      if (deployments.length !== 1)
        notReady.push(`${name} has ${deployments.length} deployments`)
      else if (deployments[0]?.rolloutState !== "COMPLETED")
        notReady.push(
          `${name} has a rollout ${deployments[0]?.rolloutState ?? "of no state"}`,
        )
    }
  }
  if (notReady.length === 0)
    return {
      id: "ecs.services",
      status: "pass",
      detail: `Each ECS service runs its desired count: ${counts.join(", ")}.`,
    }
  return {
    id: "ecs.services",
    status: "fail",
    detail: `Not each ECS service is ready: ${notReady.join("; ")}.`,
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
 * The two EC2 hosts of the construct. Each host registers its private IP at
 * its Cloud Map name only after its own readiness probe (Docker over TLS for
 * the sandbox host, the ClickHouse answer for the knowledge store), with a
 * fixed instance id: keep `instanceId` equal to `DISCOVERY_INSTANCE_ID` of
 * `sandbox-host-construct.ts` and `knowledge-store-construct.ts` in
 * packages/aws-cdk.
 */
const hosts = {
  "sandbox.host": {
    label: "sandbox host",
    output: "SandboxHostAutoScalingGroupName",
    discovery: "SandboxHostDiscovery",
    instanceId: "sandbox-host",
  },
  "knowledge.store": {
    label: "knowledge store",
    output: "KnowledgeStoreAutoScalingGroupName",
    discovery: "KnowledgeStoreDiscovery",
    instanceId: "clickhouse-node",
  },
}

/**
 * The host of the stack is ready now: the group has one instance, it is
 * `InService` and `Healthy`, and the Cloud Map name of the host has the IP
 * of that instance. The group of each host holds at most one instance, so
 * a second instance means that a replacement runs; and a replacement that
 * has not passed its readiness probe yet does not pass, because the name
 * still has the IP of the old host.
 */
export async function checkHost(
  context: DoctorContext,
  id: keyof typeof hosts,
  stack: Stack,
): Promise<CheckResult> {
  const host = hosts[id]
  const group = stackOutput(stack, host.output)
  if (!group)
    return {
      id,
      status: id === "sandbox.host" ? "skip" : "fail",
      detail: `The stack has no output ${host.output}: it has no ${host.label}.`,
    }
  const found = await new AutoScalingClient(context.aws()).send(
    new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [group] }),
  )
  const instances = found.AutoScalingGroups?.[0]?.Instances ?? []
  const fix = {
    command: awsCommand(
      context.settings,
      "autoscaling",
      "describe-scaling-activities",
      "--auto-scaling-group-name",
      group,
      "--max-items",
      "5",
    ),
    say: `A new ${host.label} is ready some minutes after its start. Wait, then run verify again. When it stays not ready, the command shows the starts of the group, and /var/log/cloud-init-output.log on the host (Session Manager) shows its boot.`,
    wait: "about 10 minutes",
  }
  const [instance, ...others] = instances
  if (
    !instance?.InstanceId ||
    others.length > 0 ||
    instance.LifecycleState !== "InService" ||
    instance.HealthStatus !== "Healthy"
  )
    return {
      id,
      status: "fail",
      detail: `The group of the ${host.label} does not have one instance that is in service and healthy: ${instances.map((i) => `${i.InstanceId} ${i.LifecycleState} ${i.HealthStatus}`).join(", ") || "it has no instance"}.`,
      fix,
    }

  const service = (await context.stackResources()).find(
    (r) =>
      r.ResourceType === "AWS::ServiceDiscovery::Service" &&
      new RegExp(`${host.discovery}[0-9A-F]{8}$`).test(
        r.LogicalResourceId ?? "",
      ),
  )?.PhysicalResourceId
  if (!service)
    return {
      id,
      status: "fail",
      detail: `The stack has no Cloud Map name of the ${host.label}.`,
    }
  const registered = (
    await new ServiceDiscoveryClient(context.aws()).send(
      new ListInstancesCommand({ ServiceId: service }),
    )
  ).Instances?.find((i) => i.Id === host.instanceId)?.Attributes
    ?.AWS_INSTANCE_IPV4
  // The private IP of each instance, from the SSM agent of the host: the
  // EC2 client would add 27 MB to each `npx ctxpipe`.
  const address = (
    await new SSMClient(context.aws()).send(
      new DescribeInstanceInformationCommand({
        Filters: [{ Key: "InstanceIds", Values: [instance.InstanceId] }],
      }),
    )
  ).InstanceInformationList?.[0]?.IPAddress
  if (registered && address === registered)
    return {
      id,
      status: "pass",
      detail: `The ${host.label} ${instance.InstanceId} is in service and healthy, and it registered its address ${registered} after its readiness probe.`,
    }
  return {
    id,
    status: "fail",
    detail: `The ${host.label} ${instance.InstanceId} is in service, but it has not reported ready: the Cloud Map name has ${registered ?? "no address"}, and the instance has ${address ?? "no address in Systems Manager yet"}.`,
    fix,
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
  // also lets SES send to each address of the domain and of its subdomains:
  // test the domain of the address, then each parent domain.
  const labels = (adminEmail.split("@").pop() ?? "").split(".")
  const domains = labels.slice(0, -1).map((_, i) => labels.slice(i).join("."))
  const address = await identity(adminEmail)
  let verified = address?.VerifiedForSendingStatus ? adminEmail : undefined
  for (const domain of domains) {
    if (verified) break
    if ((await identity(domain))?.VerifiedForSendingStatus) verified = domain
  }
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

/**
 * External DNS (ADR-076 decision 7.2): the stack gives the output
 * `DnsRecords` only for the records that are not in a Route 53 zone. Then
 * the domain resolves, and the DKIM records of the SES domain identity are
 * in DNS. With a zone, the stack writes the records itself: no check.
 */
export async function checkExternalDns(
  context: DoctorContext,
  stack: Stack,
  domain: string,
): Promise<CheckResult[]> {
  const value = stackOutput(stack, "DnsRecords")
  if (value === undefined) return []
  const records = parseDnsRecords(value)
  const dkim = records.filter((r) => r.name.includes("._domainkey."))
  return [
    await checkResolves(
      domain,
      records.filter((r) => r.name.replace(/\.$/, "") === domain),
    ),
    ...(dkim.length > 0 ? [await checkDkim(context, dkim)] : []),
  ]
}

/** `dns.resolve`: the resolver of this host gives an address of the domain. */
async function checkResolves(
  domain: string,
  records: DnsRecord[],
): Promise<CheckResult> {
  const id = "dns.resolve"
  try {
    const addresses = await lookup(domain, { all: true })
    return {
      id,
      status: "pass",
      detail: `${domain} resolves to ${addresses.map((a) => a.address).join(", ")}.`,
    }
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code ?? ""
    if (!["ENOTFOUND", "ENODATA"].includes(code))
      return {
        id,
        status: "fail",
        detail: `The DNS lookup of ${domain} failed: ${errorText(error)}`,
      }
    return {
      id,
      status: "needs_person",
      detail: `${domain} does not resolve.`,
      fix: {
        say: `Ask your DNS admin to add ${records.length > 0 ? `this record: ${recordLines(records)}` : `a record of ${domain} that points to the load balancer of the stack (the output AlbDnsName)`}. A proxy in front (for example Cloudflare) must admit the load balancer as its origin. Then tell me when it is done, and I run verify again.`,
        wait: "minutes, up to the TTL of the DNS provider",
      },
    }
  }
}

/** `ses.dkim`: SES finds the DKIM records of the domain identity of the sender, so it can send mail from it. */
async function checkDkim(
  context: DoctorContext,
  records: DnsRecord[],
): Promise<CheckResult> {
  const id = "ses.dkim"
  const identity = (records[0]?.name ?? "")
    .split("._domainkey.")[1]
    ?.replace(/\.$/, "")
  if (!identity)
    return { id, status: "fail", detail: "DnsRecords has no DKIM domain." }
  let status: string | undefined
  try {
    const found = await new SESv2Client(context.aws()).send(
      new GetEmailIdentityCommand({ EmailIdentity: identity }),
    )
    status = found.DkimAttributes?.Status
  } catch (error) {
    if (errorName(error) !== "NotFoundException")
      return {
        id,
        status: "fail",
        detail: `The check could not run: ${errorText(error)}`,
      }
    return {
      id,
      status: "fail",
      detail: `${identity} is not an SES identity in ${context.settings.region}, but the stack makes it.`,
      fix: {
        say: "Deploy the stack again with `npx ctxpipe@latest aws deploy --yes` in the app folder.",
      },
    }
  }
  if (status === "SUCCESS")
    return {
      id,
      status: "pass",
      detail: `SES found the DKIM records of ${identity}: the DKIM status is SUCCESS.`,
    }
  return {
    id,
    status: "needs_person",
    detail: `The DKIM status of the SES identity ${identity} is ${status ?? "not known"}: SES cannot send mail from it yet.`,
    fix: {
      say: `Ask your DNS admin to add these records (DNS only, not proxied): ${recordLines(records)}. SES finds them some minutes after they are in DNS. Then tell me when it is done, and I run verify again.`,
      wait: "minutes, up to 72 hours",
    },
  }
}
