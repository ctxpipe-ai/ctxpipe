import { beforeAll, expect, it } from "vitest"

import { PublicError } from "../../lib/public-error.js"
import { createLogger, withLogger } from "../../observability/logger.js"

// The module imports the OpenWorkflow client, which reads DATABASE_URL on import.
let chat: typeof import("./tanstack-workspace-chat.js")

beforeAll(async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required for this integration test")
  chat = await import("./tanstack-workspace-chat.js")
})

const logged = <T>(run: () => T) =>
  withLogger(createLogger({ step: "test" }), async () => run())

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
