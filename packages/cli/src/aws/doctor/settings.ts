// The settings of one `ctxpipe aws doctor` run: the flags, then
// `ctxpipe.aws.json` of the app folder, then the AWS profile.

import { resolve } from "node:path"

import { loadSharedConfigFiles } from "@smithy/shared-ini-file-loader"

import {
  type AwsAppConfig,
  profileName,
  readAppConfig,
  vpcIdPattern,
} from "../app-config.js"
import { UsageError } from "../result.js"

export interface DoctorFlags {
  dir?: string
  domain?: string
  adminEmail?: string
  region?: string
  profile?: string
  stackName?: string
  /** The VPC of the user, before init; after init, `network` of ctxpipe.aws.json. */
  vpcId?: string
}

/** The app folder of `ctxpipe aws init` and its config. */
export interface AppFolder {
  dir: string
  /** `ctxpipe.aws.json`, with the flags of the run applied to it. */
  config: AwsAppConfig
}

export interface DoctorSettings {
  /** The app folder, after `ctxpipe aws init`. */
  app?: AppFolder
  domain?: string
  adminEmail?: string
  region: string
  profile?: string
  stackName: string
  /** The VPC of the user; absent for a new VPC. */
  vpcId?: string
}

/**
 * The app folder: `--dir`, else the current folder when it holds
 * `ctxpipe.aws.json`, else `./ctxpipe-aws` (the default of `init`). There
 * is none before `init`.
 */
function findApp(dir: string | undefined): AppFolder | undefined {
  for (const candidate of dir ? [dir] : [".", "ctxpipe-aws"]) {
    const config = readAppConfig(resolve(candidate))
    if (config) return { dir: resolve(candidate), config }
  }
  return undefined
}

export async function resolveSettings(
  flags: DoctorFlags,
): Promise<DoctorSettings> {
  if (flags.profile !== undefined && !profileName.test(flags.profile))
    throw new UsageError(
      "--profile must be an AWS profile name: letters, digits and _ . + @ -",
    )
  const app = findApp(flags.dir)
  const config = app?.config
  const vpcId = flags.vpcId ?? config?.network?.vpcId
  if (vpcId !== undefined && !vpcIdPattern.test(vpcId))
    throw new UsageError("--vpc-id must be a VPC id, for example vpc-0abc123")
  const profile = flags.profile ?? config?.profile ?? process.env.AWS_PROFILE
  const settings: DoctorSettings = {
    domain: normalizeName(flags.domain ?? config?.domain),
    adminEmail: flags.adminEmail ?? config?.adminEmail,
    region:
      flags.region ??
      config?.region ??
      process.env.AWS_REGION ??
      process.env.AWS_DEFAULT_REGION ??
      (await profileRegion(profile)) ??
      "us-east-1",
    profile,
    stackName: flags.stackName ?? config?.stackName ?? "Ctxpipe",
    ...(vpcId ? { vpcId } : {}),
  }
  if (!app || !config) return settings
  // One effective config: the AWS clients and `deploymentNeeds` read the
  // same values.
  return {
    ...settings,
    app: {
      dir: app.dir,
      config: {
        ...config,
        domain: settings.domain ?? config.domain,
        adminEmail: settings.adminEmail ?? config.adminEmail,
        region: settings.region,
        stackName: settings.stackName,
        ...(profile ? { profile } : {}),
      },
    },
  }
}

async function profileRegion(
  profile: string | undefined,
): Promise<string | undefined> {
  const { configFile } = await loadSharedConfigFiles()
  return configFile[profile ?? "default"]?.region
}

/** A DNS name in lower case, with no trailing dot. */
export function normalizeName(name: string | undefined): string | undefined {
  return name?.trim().toLowerCase().replace(/\.$/, "") || undefined
}
