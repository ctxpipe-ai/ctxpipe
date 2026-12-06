/**
 * The entry of an index run for `runner.test.ts`: `main.ts`, with the
 * config schema that also accepts plain HTTP on a loopback address, so that
 * the test serves the bucket and the OTLP intake on loopback. The test starts
 * it with Bun as a non-root uid, as the task definition does.
 */
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const workDir = await mkdtemp(join(tmpdir(), "index-run-"))
process.env.REPO_CACHE_DIR = join(workDir, "repo-cache")
process.env.ZOEKT_INDEX_DIR = join(workDir, "zoekt-index")
const { runIndexSandbox } = await import("../domain/indexSandbox/runner.js")
const { indexRunConfigSchemaWith } =
  await import("../domain/indexSandbox/contract.js")
process.exit(
  await runIndexSandbox({
    workDir,
    configSchema: indexRunConfigSchemaWith({ loopbackHttpForTests: true }),
  }),
)
