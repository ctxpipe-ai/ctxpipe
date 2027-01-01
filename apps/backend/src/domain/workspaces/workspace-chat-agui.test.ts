import type { StreamChunk } from "@tanstack/ai"
import { expect, it } from "vitest"

import { SandboxCapacityError } from "./conversation-sandbox-lifecycle.js"
import {
  ChatRefusedError,
  withUserRunErrors,
  workspaceChatHttpResponse,
} from "./workspace-chat-agui.js"

const FAILED = "The chat turn failed. Send the message again."

/** What the client reads of a stream that ends with `end`. */
async function clientText(end: StreamChunk | Error): Promise<string> {
  const stream = async function* () {
    yield {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: "m1",
      delta: "Hi",
    } as StreamChunk
    if (end instanceof Error) throw end
    yield end
  }
  return workspaceChatHttpResponse(
    withUserRunErrors(stream(), "conv_test"),
  ).text()
}

const runError = (fields: object) =>
  ({
    type: "RUN_ERROR",
    runId: "run-1",
    message: "internal-detail",
    ...fields,
  }) as StreamChunk

it.each([
  ["a thrown error", new Error("internal-detail")],
  [
    "a thrown error with the code of another service",
    Object.assign(new Error("internal-detail"), { code: "ECONNREFUSED" }),
  ],
  [
    "a run error of the engine",
    runError({
      code: "500",
      error: { message: "internal-detail" },
      rawEvent: { body: "internal-detail" },
    }),
  ],
])("replaces the text of %s", async (_name, end) => {
  const text = await clientText(end)
  expect(text).toContain('"delta":"Hi"')
  expect(text).toContain(FAILED)
  expect(text).not.toContain("internal-detail")
})

it.each([
  ["sandbox limit", new SandboxCapacityError("deploy")],
  ["turn that cannot start", new ChatRefusedError("workspace_required")],
])(
  "keeps the text of a thrown error for the user: %s",
  async (_name, error) => {
    expect(await clientText(error)).toContain(error.message)
  },
)

it("keeps the text of a run error for the user", async () => {
  const message = "The model ended its turn without an answer."
  expect(
    await clientText(runError({ message, code: "empty-answer" })),
  ).toContain(message)
})

it("tells a stopped turn from a failed turn", async () => {
  const text = await clientText(runError({ code: "aborted" }))
  expect(text).toContain("Request aborted")
  expect(text).not.toContain("internal-detail")
})
