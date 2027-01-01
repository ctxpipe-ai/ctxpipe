import { beforeAll, expect, it } from "vitest"

import { CodesearchCheckoutError } from "../../domain/codeIngestion/codesearchClient.js"
import { PublicError } from "../../lib/public-error.js"
import { createLogger, withLogger } from "../../observability/logger.js"

// Both modules import the OpenWorkflow client, which reads DATABASE_URL on import.
let files: typeof import("./workspace-files-routes.js")
let chat: typeof import("../../domain/workspaces/tanstack-workspace-chat.js")

beforeAll(async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required for this integration test")
  files = await import("./workspace-files-routes.js")
  chat = await import("../../domain/workspaces/tanstack-workspace-chat.js")
})

/** Both functions log in the logger of the request. */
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

it("keeps the text about a setting when a chat cannot start, and no other text", async () => {
  const setting = new PublicError("Nitro agent sandboxes need AUTH_SECRET")
  expect(await logged(() => chat.chatSetupFailed(setting))).toMatchObject({
    status: 503,
    error: setting.message,
  })
  expect(
    await logged(() => chat.chatSetupFailed(new Error("internal-detail"))),
  ).toMatchObject({
    status: 503,
    error: "Workspace chat is not available now. Try again later.",
  })
})
