// What the checks of one doctor run share: the settings, the AWS
// credentials, and the facts that more than one check reads.

import {
  CloudFormationClient,
  DescribeStacksCommand,
  paginateListStackResources,
  type Stack,
  type StackResourceSummary,
} from "@aws-sdk/client-cloudformation"
import { fromNodeProviderChain } from "@aws-sdk/credential-providers"

import type { CheckResult } from "../result.js"
import type { DoctorSettings } from "./settings.js"

type Credentials = ReturnType<typeof fromNodeProviderChain>

/** The public hosted zone that holds the domain (`dns.zone`). */
export interface Zone {
  id: string
  name: string
}

/** The config of an AWS SDK client: a region and the credentials. */
export interface AwsConfig {
  region: string
  credentials: Credentials
}

export interface DoctorContext {
  settings: DoctorSettings
  credentials: Credentials
  /** The config of an AWS SDK client: the region of the run, or `region`. */
  aws(region?: string): AwsConfig
  /** The resources of the stack, or [] when no stack has the name. */
  stackResources(): Promise<StackResourceSummary[]>
}

export function createContext(settings: DoctorSettings): DoctorContext {
  const credentials = fromNodeProviderChain({ profile: settings.profile })
  let resources: Promise<StackResourceSummary[]> | undefined
  const context: DoctorContext = {
    settings,
    credentials,
    aws: (region) => ({ region: region ?? settings.region, credentials }),
    stackResources: () => {
      resources ??= listStackResources(context)
      return resources
    },
  }
  return context
}

async function listStackResources(
  context: DoctorContext,
): Promise<StackResourceSummary[]> {
  const all: StackResourceSummary[] = []
  try {
    for await (const page of paginateListStackResources(
      { client: new CloudFormationClient(context.aws()) },
      { StackName: context.settings.stackName },
    ))
      all.push(...(page.StackResourceSummaries ?? []))
  } catch (error) {
    if (stackIsMissing(error)) return []
    throw error
  }
  return all
}

/** The stack of the settings, or undefined when no stack has the name. */
export async function describeStack(
  context: DoctorContext,
): Promise<Stack | undefined> {
  try {
    const found = await new CloudFormationClient(context.aws()).send(
      new DescribeStacksCommand({ StackName: context.settings.stackName }),
    )
    return found.Stacks?.[0]
  } catch (error) {
    if (stackIsMissing(error)) return undefined
    throw error
  }
}

/** True for the CloudFormation error of a stack name that no stack has. */
export function stackIsMissing(error: unknown): boolean {
  return (
    errorName(error) === "ValidationError" &&
    /does not exist/.test(errorMessage(error))
  )
}

/** True when a resource of the stack has `type` and the physical id `name`. */
export async function stackOwns(
  context: DoctorContext,
  type: string,
  name: string,
): Promise<boolean> {
  const resources = await context.stackResources()
  return resources.some(
    (resource) =>
      resource.ResourceType === type &&
      resource.PhysicalResourceId?.toLowerCase().replace(/\.$/, "") === name,
  )
}

/**
 * A command for the user, with each argument quoted for a POSIX shell. A
 * value from `ctxpipe.aws.json` or a flag cannot run as shell code.
 */
export function shellCommand(...args: string[]): string {
  return args
    .map((arg) =>
      /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`,
    )
    .join(" ")
}

/**
 * An AWS CLI command for the account and the region that doctor checked:
 * it names the profile of the run, so it cannot act on another account.
 */
export function awsCommand(
  settings: DoctorSettings,
  ...args: string[]
): string {
  return shellCommand(
    "aws",
    ...args,
    ...profileArgs(settings),
    "--region",
    settings.region,
  )
}

/** The `--profile` argument of a command for the profile of the run, if there is one. */
export function profileArgs(settings: DoctorSettings): string[] {
  return settings.profile ? ["--profile", settings.profile] : []
}

/** The name of an AWS SDK error, for example `AccessDeniedException`. */
export function errorName(error: unknown): string {
  return (error as { name?: string } | undefined)?.name ?? ""
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `<error name>: <message>`, for the detail of a failed check. */
export function errorText(error: unknown): string {
  return `${errorName(error) || "Error"}: ${errorMessage(error)}`
}

/** True when IAM or an SCP denies the call to the caller of doctor. */
export function isAccessDenied(error: unknown): boolean {
  return /AccessDenied|UnauthorizedOperation|NotAuthorized/i.test(
    errorName(error),
  )
}

/**
 * The result of a check that could not run: `warn` ("not tested") when the
 * caller may not make the read call, else `fail` with the error.
 */
export function resultOfError(id: string, error: unknown): CheckResult {
  if (isAccessDenied(error))
    return {
      id,
      status: "warn",
      detail: `Not tested: the AWS credentials may not make the read call (${errorMessage(error)}).`,
    }
  return {
    id,
    status: "fail",
    detail: `The check failed with an error: ${errorText(error)}`,
  }
}

/** A `skip` result. */
export function skip(id: string, detail: string): CheckResult {
  return { id, status: "skip", detail }
}
