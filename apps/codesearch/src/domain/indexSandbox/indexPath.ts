/**
 * The index path of this deploy (ADR-081, decision 9). The deploy sets the
 * six INDEX_SANDBOX_* settings for the sandbox path, or none of them for the
 * in-container path of ADR-079. The setting is committed deploy config:
 * hosted selects it with `hosted:indexSandbox.indexPath`, for all
 * organizations at once.
 */
import { ECSClient } from "@aws-sdk/client-ecs"

import { INDEX_SANDBOX_SETTINGS } from "../../config/env.js"
import type { ScipIndexerId } from "../indexing/detectLanguages.js"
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
 * True on the sandbox path. The start of codesearch (`parseEnv`) refuses a
 * part of the six settings, so each one is set here, or none is.
 */
export function onIndexSandboxPath(): boolean {
  return INDEX_SANDBOX_SETTINGS.every((name) => process.env[name])
}

/**
 * The target of the index run of a checkout. Call it only on the sandbox
 * path (`onIndexSandboxPath`). A checkout with no SCIP language needs only `zoekt-index`: it
 * goes to the small image, which starts faster, when the deploy has one.
 */
export function indexSandboxTarget(
  languages: readonly ScipIndexerId[],
): IndexSandboxTarget {
  const setting = (name: (typeof INDEX_SANDBOX_SETTINGS)[number]) =>
    process.env[name] ?? ""
  return {
    s3: s3Client(),
    bucket: setting("INDEX_SANDBOX_BUCKET"),
    ecs: new ECSClient({}),
    cluster: setting("INDEX_SANDBOX_CLUSTER"),
    taskDefinition:
      (languages.length === 0 && process.env.INDEX_SANDBOX_ZOEKT_TASK_FAMILY) ||
      setting("INDEX_SANDBOX_TASK_FAMILY"),
    capacityProvider: setting("INDEX_SANDBOX_CAPACITY_PROVIDER"),
    subnets: [setting("INDEX_SANDBOX_SUBNET")],
    securityGroups: [setting("INDEX_SANDBOX_SECURITY_GROUP")],
  }
}
