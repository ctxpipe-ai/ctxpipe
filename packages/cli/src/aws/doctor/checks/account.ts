// The checks of the machine and the AWS account: `node`,
// `aws.credentials` and `aws.region`.

import { spawnSync } from "node:child_process"

import { GetParametersCommand, SSMClient } from "@aws-sdk/client-ssm"
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"
import {
  getSSOTokenFromFile,
  loadSharedConfigFiles,
} from "@smithy/shared-ini-file-loader"

import type { CheckResult } from "../../result.js"
import { type DoctorContext, errorMessage, shellCommand } from "../context.js"

/** The time that a deploy can take; a session must last this long. */
const DEPLOY_MINUTES = 45

export function checkNode(
  { nodeVersion, npmVersion }: { nodeVersion: string; npmVersion?: string } = {
    nodeVersion: process.versions.node,
    npmVersion: installedNpmVersion(),
  },
): CheckResult {
  const major = Number(nodeVersion.split(".")[0])
  const fix = {
    command: "nvm install 22",
    url: "https://nodejs.org/en/download",
    say: "ctxpipe needs Node.js 22 or later, with npm. Install it from nodejs.org, or with nvm.",
    wait: "minutes",
  }
  if (major < 22)
    return {
      id: "node",
      status: "fail",
      detail: `Node.js ${nodeVersion} is too old: ctxpipe needs 22 or later.`,
      fix,
    }
  if (!npmVersion)
    return {
      id: "node",
      status: "fail",
      detail: "npm is not on the PATH.",
      fix,
    }
  return {
    id: "node",
    status: "pass",
    detail: `Node.js ${nodeVersion}, npm ${npmVersion}.`,
  }
}

function installedNpmVersion(): string | undefined {
  const npm = spawnSync("npm", ["--version"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  })
  return npm.status === 0 ? npm.stdout.trim() : undefined
}

/**
 * `sts:GetCallerIdentity`, and the time that is left of the session. A
 * session must last a deploy (about 45 minutes). It also gives the account,
 * for the commands of the other checks.
 */
export async function checkCredentials(
  context: DoctorContext,
): Promise<{ result: CheckResult; account?: string }> {
  const { profile } = context.settings
  const sso = await ssoOf(profile)
  const signIn = signInCommand(profile, !!sso)
  try {
    const { expiration } = await context.credentials()
    const identity = await new STSClient(context.aws()).send(
      new GetCallerIdentityCommand({}),
    )
    // Keys in the environment cannot renew, so their expiration is the end.
    // The SDK uses them only when no profile is set. With SSO, the SDK
    // renews the role credentials from the SSO token, so the token sets the
    // end. The SDK renews the credentials of each other source (a role of
    // the profile, a credential process, the instance role).
    const fromEnv = !!process.env.AWS_ACCESS_KEY_ID && !profile
    const token = fromEnv ? undefined : sso?.token
    const end = token
      ? new Date(token.expiresAt)
      : fromEnv
        ? expiration
        : undefined
    return {
      result: sessionResult(
        `Account ${identity.Account}, as ${identity.Arn}.`,
        end,
        !!token?.refreshToken,
        signIn,
      ),
      account: identity.Account,
    }
  } catch (error) {
    return { result: await noCredentials(profile, error) }
  }
}

/**
 * The `needs_person` result of AWS credentials that do not work, with the
 * sign-in command of the profile. `ctxpipe aws verify` uses it too.
 */
export async function noCredentials(
  profile: string | undefined,
  error: unknown,
): Promise<CheckResult> {
  const sso = !!(await ssoOf(profile))
  return {
    id: "aws.credentials",
    status: "needs_person",
    detail: `No valid AWS credentials${profile ? ` for the profile ${profile}` : ""}: ${errorMessage(error)}`,
    fix: {
      command: signInCommand(profile, sso),
      say: sso
        ? "Sign in to AWS with the command in a terminal of your own, then tell me when you are done."
        : "Set AWS credentials for the account where ctxpipe goes with the command in a terminal of your own, then tell me when you are done. Do not type a key in a command that I run.",
      wait: "minutes",
    },
  }
}

/** `aws sso login` for an SSO profile, else `aws configure`. */
function signInCommand(profile: string | undefined, sso: boolean): string {
  return sso
    ? shellCommand("aws", "sso", "login", "--profile", profile ?? "default")
    : shellCommand(
        "aws",
        "configure",
        ...(profile ? ["--profile", profile] : []),
      )
}

/** The result for a session that ends at `end` (undefined: it does not end). */
function sessionResult(
  who: string,
  end: Date | undefined,
  renewable: boolean,
  signIn: string,
): CheckResult {
  if (!end) return { id: "aws.credentials", status: "pass", detail: who }
  const minutes = Math.floor((end.getTime() - Date.now()) / 60_000)
  if (minutes >= DEPLOY_MINUTES)
    return {
      id: "aws.credentials",
      status: "pass",
      detail: `${who} The session ends in ${minutes} minutes.`,
    }
  const fix = {
    command: signIn,
    say: `Your AWS sign-in ends in ${Math.max(minutes, 0)} minutes, and a deploy takes about ${DEPLOY_MINUTES}. Sign in again with the command in a terminal of your own, then tell me when you are done.`,
    wait: "minutes",
  }
  // A refresh token lets the SDK renew the SSO token until the SSO session
  // ends, and the CLI cannot see that time.
  if (renewable)
    return {
      id: "aws.credentials",
      status: "warn",
      detail: `${who} The SSO token ends in ${minutes} minutes; the SDK renews it until the SSO session ends, which is not known here. Sign in again before a deploy to be sure.`,
      fix,
    }
  return {
    id: "aws.credentials",
    status: "needs_person",
    detail: `${who} The session ends in ${minutes} minutes, before a deploy can end.`,
    fix,
  }
}

/** The SSO settings of the profile and its cached token, when it uses SSO. */
async function ssoOf(profile: string | undefined) {
  const { configFile } = await loadSharedConfigFiles()
  const section = configFile[profile ?? "default"]
  const id = section?.sso_session ?? section?.sso_start_url
  if (!id) return undefined
  const token = await getSSOTokenFromFile(id).catch(() => undefined)
  return { token }
}

/** The services of the stack that a region must have. Bedrock models: `bedrock.models`. */
const REGION_SERVICES = ["ses", "bedrock"]

/** The region has SES and Bedrock (the public SSM parameters of AWS). */
export async function checkRegion(
  context: DoctorContext,
): Promise<CheckResult> {
  const { region } = context.settings
  const names = REGION_SERVICES.map(
    (service) =>
      `/aws/service/global-infrastructure/regions/${region}/services/${service}`,
  )
  const found = await new SSMClient(context.aws()).send(
    new GetParametersCommand({ Names: names }),
  )
  const missing = REGION_SERVICES.filter((_, index) =>
    found.InvalidParameters?.includes(names[index] ?? ""),
  )
  if (missing.length === 0)
    return {
      id: "aws.region",
      status: "pass",
      detail: `${region} has SES and Bedrock.`,
    }
  return {
    id: "aws.region",
    status: "fail",
    detail: `${region} has no ${missing.join(" and no ")}.`,
    fix: {
      say: `ctxpipe needs SES and Bedrock, and ${region} does not have them. Use a region that has them, for example us-east-1 (--region us-east-1).`,
    },
  }
}
