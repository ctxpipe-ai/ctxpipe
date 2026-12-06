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
 * Runs the index run and gives the exit code of the contract. The config
 * schema is the production one; only the test entry gives a loader of
 * another one. It is a loader because the contract module loads the paths
 * module too, which must load after the folders are set.
 */
export async function runIndexSandboxEntry(
  loadConfigSchema?: () => Promise<typeof indexRunConfigSchema>,
): Promise<number> {
  const workDir = await mkdtemp(join(tmpdir(), "index-run-"))
  process.env.REPO_CACHE_DIR = join(workDir, "repo-cache")
  process.env.ZOEKT_INDEX_DIR = join(workDir, "zoekt-index")
  const { runIndexSandbox } = await import("./runner.js")
  return runIndexSandbox({ workDir, configSchema: await loadConfigSchema?.() })
}

if (import.meta.main) process.exit(await runIndexSandboxEntry())
