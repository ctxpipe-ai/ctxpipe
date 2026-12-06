/**
 * The command of the index task definition (ADR-081, decision 2):
 * `bun apps/codesearch/src/domain/indexSandbox/main.ts`, as the non-root user
 * of the image. The data folders of codesearch are in a new work folder of
 * the run. The paths module reads them when it loads, so the runner loads
 * after they are set.
 */
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { indexRunConfigSchema } from "./contract.js"

/**
 * Runs the index run and gives the exit code of the contract. The task
 * gives no options: the config schema is the production one, and the work
 * folder is new. Only the test entry gives options: a loader of another
 * config schema, and an empty work folder, so that the test knows the path
 * of the checkout before the run. The schema comes from a loader because the
 * contract module loads the paths module too, which must load after the
 * folders are set.
 */
export async function runIndexSandboxEntry(
  options: {
    loadConfigSchema?: () => Promise<typeof indexRunConfigSchema>
    workDir?: string
  } = {},
): Promise<number> {
  const workDir =
    options.workDir ?? (await mkdtemp(join(tmpdir(), "index-run-")))
  process.env.REPO_CACHE_DIR = join(workDir, "repo-cache")
  process.env.ZOEKT_INDEX_DIR = join(workDir, "zoekt-index")
  const { runIndexSandbox } = await import("./runner.js")
  return runIndexSandbox({
    workDir,
    configSchema: await options.loadConfigSchema?.(),
  })
}

if (import.meta.main) process.exit(await runIndexSandboxEntry())
