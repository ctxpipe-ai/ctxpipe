import "../knowledge/eval-namespace.js"
import { parseArgs } from "node:util"

import { closeDb, initDb } from "../../src/db/client.js"
import { initEvlog } from "../../src/observability/logger.js"
import { closeGraphDb } from "../../src/platform/graph/client.js"
import { allowlistProblem, buildConverter } from "../knowledge/chat.js"
import { hydrateCommand } from "../knowledge/cli.js"

/*
 * Hydrate the context repo of a twin into the bench stack (`stack.sh`,
 * CTX-1665): the org of the CTX arm (`ctxOrg` of arms.json) with one
 * Workspace (`ctxWorkspace`), through the hydrate of `../knowledge`. The
 * Workspace keeps its id when the twin changes, so a new URL or SHA projects
 * it again. It writes `hydrate.json` (the spend) to `--out`, and exits as
 * the hydrate does: 0 done, 1 a failed step, 2 bad setup, 3 the spend cap.
 *
 *   bun --no-env-file evals/bench/hydrate-twin.ts --org SLUG --workspace SLUG \
 *     --url URL --sha SHA --out DIR --cap-usd 6
 */

const { values } = parseArgs({
  options: {
    org: { type: "string" },
    workspace: { type: "string" },
    url: { type: "string" },
    sha: { type: "string" },
    out: { type: "string" },
    "cap-usd": { type: "string" },
  },
})
const { org, workspace, url, sha, out } = values
const capUsd = Number(values["cap-usd"])
const databaseUrl = process.env.DATABASE_URL
const problem =
  !org || !workspace || !url || !sha || !out || !(capUsd >= 0)
    ? "Usage: hydrate-twin.ts --org SLUG --workspace SLUG --url URL --sha SHA --out DIR --cap-usd USD"
    : !databaseUrl
      ? "DATABASE_URL is not set"
      : allowlistProblem()
if (problem || !org || !workspace || !url || !sha || !out || !databaseUrl) {
  process.stderr.write(`${problem}\n`)
  process.exit(2)
}

initEvlog()
// The projection of the plane converts each file with it.
buildConverter()
initDb(databaseUrl)
const code = await hydrateCommand({
  dataset: {
    version: "orgbench-stack",
    corpora: [
      {
        id: workspace,
        source: url,
        contextRepo: { url, sha, root: "" },
        workspace,
      },
    ],
    // The hydrate reads only the corpora.
    questions: [],
  },
  // Made-up ids, as the eval org of `../knowledge`.
  org: { id: `org_${org.replaceAll("-", "_")}`, slug: org, name: org },
  databaseUrl,
  out,
  capUsd,
})
  .catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  })
  .finally(async () => {
    await closeGraphDb()
    await closeDb()
  })
// The ClickHouse client of the plane keeps the process open.
process.exit(code)
