// The checks of the CloudFormation stack and its parts: `cdk.bootstrap`,
// `stack.state` and `aurora.version`.

import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation"
import { DescribeDBEngineVersionsCommand, RDSClient } from "@aws-sdk/client-rds"
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm"

import type { CheckResult } from "../../result.js"
import {
  awsCommand,
  type DoctorContext,
  errorName,
  shellCommand,
  stackIsMissing,
} from "../context.js"
import type { DeploymentNeeds } from "../needs.js"

/** The CDK bootstrap stack version is the version that the construct needs. */
export async function checkBootstrap(
  context: DoctorContext,
  needs: DeploymentNeeds,
  account: string,
): Promise<CheckResult> {
  const { region } = context.settings
  let version: number | undefined
  try {
    const parameter = await new SSMClient(context.aws()).send(
      new GetParameterCommand({ Name: "/cdk-bootstrap/hnb659fds/version" }),
    )
    version = Number(parameter.Parameter?.Value)
  } catch (error) {
    if (errorName(error) !== "ParameterNotFound") throw error
  }
  if (version !== undefined && version >= needs.cdkBootstrapVersion)
    return {
      id: "cdk.bootstrap",
      status: "pass",
      detail: `CDK bootstrap version ${version} in ${region} (the construct needs ${needs.cdkBootstrapVersion}).`,
    }
  return {
    id: "cdk.bootstrap",
    status: "warn",
    detail:
      version === undefined
        ? `${region} has no CDK bootstrap stack.`
        : `The CDK bootstrap version in ${region} is ${version}; the construct needs ${needs.cdkBootstrapVersion}.`,
    fix: {
      command: shellCommand(
        "npx",
        "cdk",
        "bootstrap",
        `aws://${account}/${region}`,
        ...(context.settings.profile
          ? ["--profile", context.settings.profile]
          : []),
      ),
      say: "`ctxpipe aws deploy` runs `cdk bootstrap` in this account and region after your approval.",
      byDeploy: true,
    },
  }
}

/**
 * The fix of each stack state from which CloudFormation cannot update or
 * create the stack.
 */
function stateFix(
  context: DoctorContext,
  status: string,
): { command?: string; say: string } | undefined {
  const stack = ["--stack-name", context.settings.stackName]
  switch (status) {
    case "ROLLBACK_COMPLETE":
    case "ROLLBACK_FAILED":
      return {
        command: awsCommand(
          context.settings,
          "cloudformation",
          "delete-stack",
          ...stack,
        ),
        say: "The first deploy of the stack failed, and CloudFormation cannot update it. Delete the stack, then deploy again.",
      }
    case "DELETE_FAILED":
      return {
        say: "A delete of the stack failed. Open the stack events in the CloudFormation console, remove the resource that blocks the delete, and delete the stack again.",
      }
    case "UPDATE_ROLLBACK_FAILED":
      return {
        command: awsCommand(
          context.settings,
          "cloudformation",
          "continue-update-rollback",
          ...stack,
        ),
        say: "The rollback of an update failed. Continue the rollback, then deploy again.",
      }
    default:
      return undefined
  }
}

/** No stack has the name, or the stack can take an update. */
export async function checkStackState(
  context: DoctorContext,
): Promise<CheckResult> {
  const { stackName, region } = context.settings
  let status: string | undefined
  try {
    const found = await new CloudFormationClient(context.aws()).send(
      new DescribeStacksCommand({ StackName: stackName }),
    )
    status = found.Stacks?.[0]?.StackStatus
  } catch (error) {
    if (!stackIsMissing(error)) throw error
  }
  if (!status)
    return {
      id: "stack.state",
      status: "pass",
      detail: `No stack ${stackName} in ${region} yet: the deploy makes it.`,
    }
  if (status.endsWith("_IN_PROGRESS"))
    return {
      id: "stack.state",
      status: "fail",
      detail: `The stack ${stackName} is ${status}.`,
      fix: {
        say: "A change of the stack runs now. Wait until it ends, then run doctor again.",
        wait: "up to an hour",
      },
    }
  const fix = stateFix(context, status)
  if (!fix)
    return {
      id: "stack.state",
      status: "pass",
      detail: `The stack ${stackName} is ${status}: a deploy updates it.`,
    }
  return {
    id: "stack.state",
    status: "fail",
    detail: `The stack ${stackName} is ${status}.`,
    fix,
  }
}

/** The region offers the Aurora PostgreSQL version that the construct pins. */
export async function checkAuroraVersion(
  context: DoctorContext,
  needs: DeploymentNeeds,
): Promise<CheckResult> {
  const version = needs.auroraPostgresVersion
  const { region } = context.settings
  const found = await new RDSClient(context.aws()).send(
    new DescribeDBEngineVersionsCommand({
      Engine: "aurora-postgresql",
      EngineVersion: version,
      IncludeAll: true,
    }),
  )
  const engine = found.DBEngineVersions?.[0]
  if (engine && engine.Status !== "deprecated")
    return {
      id: "aurora.version",
      status: "pass",
      detail: `${region} offers Aurora PostgreSQL ${version}.`,
    }
  return {
    id: "aurora.version",
    status: "fail",
    detail: engine
      ? `Aurora PostgreSQL ${version} is deprecated in ${region}: a new cluster cannot use it.`
      : `${region} does not offer Aurora PostgreSQL ${version}, the version of the installed construct.`,
    fix: {
      command:
        "npm install --ignore-scripts --save-exact @ctxpipe/aws-cdk@latest",
      say: "The installed version of the ctxpipe construct pins an Aurora version that AWS no longer offers here. Install a newer construct version in the app folder, then run doctor again.",
    },
  }
}
