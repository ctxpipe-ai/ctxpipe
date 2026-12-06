/**
 * The index path of this deploy (ADR-081, decision 9). The deploy sets the
 * six INDEX_SANDBOX_* settings for the sandbox path, or none of them for the
 * in-container path of ADR-079. The setting is committed deploy config:
 * hosted selects it with `hosted:indexSandbox.indexPath`, for all
 * organizations at once.
 */
import { ECSClient } from "@aws-sdk/client-ecs"

import { s3Client } from "../store/shardStore.js"
import type { IndexSandboxTarget } from "./indexRun.js"

/**
 * The time of one index run, from the upload of its checkout tarball. In
 * production, from 2026-11-29 to 2026-12-06, the SCIP jobs of one index run
 * took 62 s (p50), 648 s (p99) and 1,962 s (the longest) together. The run
 * adds its start (up to about 129 s on a new instance) and its uploads. A
 * run past this time stops, and its languages skip with `timeout`.
 */
export const INDEX_RUN_MS = 45 * 60_000

/**
 * The target of the index runs on the sandbox path, or undefined. The start
 * of codesearch (`parseEnv`) refuses a part of the six settings, so each one
 * is set here, or none is.
 */
export function indexSandboxTarget(): IndexSandboxTarget | undefined {
  const setting = (name: string) => process.env[name] || undefined
  const cluster = setting("INDEX_SANDBOX_CLUSTER")
  const capacityProvider = setting("INDEX_SANDBOX_CAPACITY_PROVIDER")
  const subnet = setting("INDEX_SANDBOX_SUBNET")
  const securityGroup = setting("INDEX_SANDBOX_SECURITY_GROUP")
  const bucket = setting("INDEX_SANDBOX_BUCKET")
  const taskDefinition = setting("INDEX_SANDBOX_TASK_FAMILY")
  if (
    !cluster ||
    !capacityProvider ||
    !subnet ||
    !securityGroup ||
    !bucket ||
    !taskDefinition
  )
    return undefined
  return {
    s3: s3Client(),
    bucket,
    ecs: new ECSClient({}),
    cluster,
    taskDefinition,
    capacityProvider,
    subnets: [subnet],
    securityGroups: [securityGroup],
  }
}
