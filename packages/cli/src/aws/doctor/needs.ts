// The facts of the installed release of `@ctxpipe/aws-cdk`: doctor loads
// `deploymentNeeds` from the construct of the app folder (ADR-076 decision
// 2.2), because they change with each release, not with the CLI.

import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import type { AppSize, AwsAppConfig } from "../app-config.js"
import { errorMessage } from "./context.js"
import type { AppFolder } from "./settings.js"

/** The part of `CtxPipeDeploymentNeeds` that doctor reads. */
export interface DeploymentNeeds {
  models: {
    region?: string
    embedding?: string
    knowledgeEmbedding?: string
    bedrockModelIds: readonly string[]
  }
  auroraPostgresVersion: string
  cdkBootstrapVersion: number
  quotas: readonly {
    serviceCode: string
    quotaCode: string
    name: string
    need: number
  }[]
  ses: { senderDomain: string }
  monthlyCostUsd: { total: number }
  /** Absent before `@ctxpipe/aws-cdk` 4.0.0. */
  network?: { createsVpc: boolean }
}

/**
 * The props of `CtxPipe` that `bin/app.ts` of the init app gives for a
 * config, without the secret values. `deploymentNeeds(props, …)` takes
 * them. Keep it the same as the `CtxPipe` props in the template of
 * `bin/app.ts` (app-template.ts).
 */
interface AppProps {
  size: AppSize
  customDomain: {
    domainName: string
    hostedZone?: { zoneName: string }
    certificate?: { certificateArn: string }
  }
  network?: {
    vpc: { vpcId: string }
    privateSubnets: {
      subnets: {
        subnetId: string
        availabilityZone: string
        ipv4CidrBlock: string
      }[]
    }
  }
  loadBalancer?: { allowedCidrs: string[] }
  modelProvider: { kind: "bedrock" }
  decisionModel: { provider: "openrouter" }
}

function propsOf(config: AwsAppConfig): AppProps {
  return {
    size: config.size,
    customDomain: {
      domainName: config.domain,
      ...(config.hostedZoneName
        ? { hostedZone: { zoneName: config.hostedZoneName } }
        : {}),
      ...(config.certificateArn
        ? { certificate: { certificateArn: config.certificateArn } }
        : {}),
    },
    ...(config.network
      ? {
          network: {
            vpc: { vpcId: config.network.vpcId },
            privateSubnets: {
              subnets: config.network.privateSubnets.map((subnet) => ({
                subnetId: subnet.id,
                availabilityZone: subnet.availabilityZone,
                ipv4CidrBlock: subnet.cidr,
              })),
            },
          },
        }
      : {}),
    ...(config.allowedCidrs
      ? { loadBalancer: { allowedCidrs: config.allowedCidrs } }
      : {}),
    modelProvider: { kind: "bedrock" },
    decisionModel: { provider: "openrouter" },
  }
}

type DeploymentNeedsFunction = (
  props: AppProps,
  target: { region: string },
) => DeploymentNeeds

/**
 * The needs, or why there are none: `skip` before `init`, `fail` when the
 * installed construct cannot give them.
 */
type LoadedNeeds =
  | { needs: DeploymentNeeds }
  | { needs?: undefined; status: "skip" | "fail"; reason: string }

/** Calls `deploymentNeeds` of the `@ctxpipe/aws-cdk` that the app folder installs. */
export async function loadNeeds(
  app: AppFolder | undefined,
): Promise<LoadedNeeds> {
  if (!app)
    return {
      status: "skip",
      reason: "No app folder yet: run `ctxpipe aws init` first.",
    }
  const fail = (reason: string): LoadedNeeds => ({ status: "fail", reason })
  let entry: string
  try {
    entry = createRequire(join(app.dir, "package.json")).resolve(
      "@ctxpipe/aws-cdk",
    )
  } catch {
    return fail(
      `The app folder has no @ctxpipe/aws-cdk: run \`npm install --ignore-scripts\` in ${app.dir}.`,
    )
  }
  try {
    const construct = (await import(pathToFileURL(entry).href)) as {
      deploymentNeeds?: DeploymentNeedsFunction
      default?: { deploymentNeeds?: DeploymentNeedsFunction }
    }
    const deploymentNeeds =
      construct.deploymentNeeds ?? construct.default?.deploymentNeeds
    if (!deploymentNeeds)
      return fail(
        "The installed @ctxpipe/aws-cdk has no deploymentNeeds (4.0.0 or later has it): install a newer version in the app folder.",
      )
    const { config } = app
    return {
      needs: deploymentNeeds(propsOf(config), { region: config.region }),
    }
  } catch (error) {
    return fail(
      `The installed @ctxpipe/aws-cdk could not give its deployment needs: ${errorMessage(error)}`,
    )
  }
}
