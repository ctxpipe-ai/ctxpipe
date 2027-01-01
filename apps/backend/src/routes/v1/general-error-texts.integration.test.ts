import { beforeAll, expect, it } from "vitest"

import { CodesearchCheckoutError } from "../../domain/codeIngestion/codesearchClient.js"
import { createLogger, withLogger } from "../../observability/logger.js"

// The module imports the OpenWorkflow client, which reads DATABASE_URL on import.
let files: typeof import("./workspace-files-routes.js")

beforeAll(async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required for this integration test")
  files = await import("./workspace-files-routes.js")
})

/** The function logs in the logger of the request. */
const logged = <T>(run: () => T) =>
  withLogger(createLogger({ step: "test" }), async () => run())

it.each([
  [404, 404, "The file or folder is not in this Workspace repository."],
  [
    409,
    409,
    "This Workspace repository is not ready to read. Try again later.",
  ],
  [500, 502, "Could not read this Workspace repository."],
])(
  "gives the file explorer a text of ctxpipe for a %i",
  async (from, status, error) => {
    const failure = await logged(() =>
      files.gitExplorerReadFailure(
        new CodesearchCheckoutError("internal-detail", from),
        "workspace.git_explorer.tree",
      ),
    )
    expect(failure).toEqual({ status, error })
  },
)
