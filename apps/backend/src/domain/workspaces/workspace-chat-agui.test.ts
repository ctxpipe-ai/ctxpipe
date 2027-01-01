import type { StreamChunk } from "@tanstack/ai"
import { initLogger } from "evlog"
import { expect, it } from "vitest"

import { PublicError } from "../../lib/public-error.js"
import { EMPTY_ANSWER_TEXT } from "./chat-user-texts.js"
import { SandboxCapacityError } from "./conversation-sandbox-lifecycle.js"
import {
  withUserRunErrors,
  workspaceChatHttpResponse,
} from "./workspace-chat-agui.js"

const FAILED = "The chat turn failed. Send the message again."
const INTERNAL = "internal-detail"

/** What the client reads of a stream that ends with `end`. */
async function clientText(
  end: StreamChunk | Error,
  signal?: AbortSignal,
): Promise<string> {
  const stream = async function* () {
    yield {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: "m1",
      delta: "Hi",
    } as StreamChunk
    if (end instanceof Error) throw end
    yield end
  }
  const text = await workspaceChatHttpResponse(
    withUserRunErrors(stream(), { conversationId: "conv_test", signal }),
  ).text()
  expect(text).toContain('"delta":"Hi"')
  expect(text).not.toContain(INTERNAL)
  return text
}

const runError = (fields: object) =>
  ({
    type: "RUN_ERROR",
    runId: "run-1",
    message: INTERNAL,
    ...fields,
  }) as StreamChunk

const withCode = (code: string) => Object.assign(new Error(INTERNAL), { code })

it.each([
  ["a thrown error", new Error(INTERNAL)],
  ["a thrown error with a code of ours", withCode("sandbox_capacity")],
  [
    "a run error of the model provider",
    runError({ code: "500", error: { message: INTERNAL } }),
  ],
  [
    "a run error of the model provider with a code of ours",
    runError({ code: "empty-answer", rawEvent: { body: INTERNAL } }),
  ],
  [
    "an abort that the user did not ask for",
    new DOMException(INTERNAL, "AbortError"),
  ],
  [
    "a run that stopped with no stop of the user",
    runError({ message: "Request aborted", code: "aborted" }),
  ],
])("replaces the text of %s", async (_name, end) => {
  expect(await clientText(end)).toContain(FAILED)
})

it.each([
  ["thrown sandbox limit", new SandboxCapacityError("deploy")],
  ["thrown refusal", new PublicError("workspace_required")],
  [
    "sandbox limit that the chat engine sends",
    runError({
      message: new SandboxCapacityError("organization").message,
      code: "sandbox_capacity",
    }),
  ],
  [
    "model with no answer",
    runError({
      message: EMPTY_ANSWER_TEXT,
      code: "empty-answer",
      rawEvent: { body: INTERNAL },
    }),
  ],
])("keeps the text for the user: %s", async (_name, end) => {
  const text = await clientText(end)
  expect(text).toContain((end as { message: string }).message)
  expect(text).not.toContain(FAILED)
})

it("masks a credential in a text for the user", async () => {
  const token = `ghs_${"a".repeat(36)}`
  const text = await clientText(new PublicError(`No access with ${token}`))
  expect(text).toContain("No access with")
  expect(text).not.toContain(token)
})

it("tells a turn that the user stopped from a failed turn", async () => {
  const stopped = AbortSignal.abort()
  for (const end of [
    new DOMException(INTERNAL, "AbortError"),
    runError({ message: "Request aborted", code: "aborted" }),
  ]) {
    const text = await clientText(end, stopped)
    expect(text).toContain("Request aborted")
    expect(text).not.toContain(FAILED)
  }
})

it("logs what the chat engine knows of a failed run, with no value and no raw answer", async () => {
  const events: unknown[] = []
  initLogger({
    pretty: false,
    silent: true,
    drain: (ctx) => {
      events.push(ctx.event)
    },
  })
  try {
    await clientText(
      runError({
        message: `Failed query: select $1\nparams: ${INTERNAL}`,
        code: "429",
        errorType: "rate_limit",
        requestId: "req-1",
        rawEvent: { body: INTERNAL },
      }),
    )
  } finally {
    initLogger({ enabled: false })
  }
  expect(events).toContainEqual(
    expect.objectContaining({
      step: "workspace-chat-run-error",
      conversationId: "conv_test",
      message: "Failed query: select $1",
      code: "429",
      errorType: "rate_limit",
      providerRequestId: "req-1",
    }),
  )
  expect(JSON.stringify(events)).not.toContain(INTERNAL)
})
