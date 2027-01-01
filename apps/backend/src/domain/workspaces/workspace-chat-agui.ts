import {
  type StreamChunk,
  toHttpResponse,
  toServerSentEventsResponse,
} from "@tanstack/ai"

import { callerError } from "../../lib/caller-error.js"
import { log } from "../../observability/logger.js"
import { maskCredentials } from "./mask-credentials.js"

const CHAT_TURN_FAILED = "The chat turn failed. Send the message again."

/**
 * The codes of the run errors that our code made for the user. The chat
 * engine makes a run error from a thrown error and keeps only its message and
 * its code, so the code tells that the message is ours.
 */
const USER_RUN_ERROR_CODES: ReadonlySet<string> = new Set([
  "chat_refused",
  "conversation_changed",
  "empty-answer",
  "sandbox_capacity",
])

/** A chat turn that cannot start. Its message is for the user. */
export class ChatRefusedError extends Error {
  readonly code = "chat_refused"
}

/**
 * The stream that a client gets. An error that our code made for the user
 * keeps its text, and so does a stop. Each other error (of the database, the
 * model, the sandbox) gives a general text: its own text goes to the log.
 */
export async function* withUserRunErrors(
  stream: AsyncIterable<StreamChunk>,
  conversationId: string,
): AsyncGenerator<StreamChunk> {
  const logError = (message: string, error?: string) =>
    log.error({
      step: "workspace-chat-run-error",
      conversationId,
      message: maskCredentials(message),
      ...(error ? { error: maskCredentials(error) } : {}),
    })
  try {
    for await (const chunk of stream) {
      if (
        chunk.type !== "RUN_ERROR" ||
        (chunk.code && USER_RUN_ERROR_CODES.has(chunk.code))
      ) {
        yield chunk
        continue
      }
      const run = { threadId: chunk.threadId, runId: chunk.runId }
      if (chunk.code === "aborted") {
        yield workspaceChatRunError("Request aborted", "aborted", run)
        continue
      }
      logError(chunk.message)
      yield workspaceChatRunError(CHAT_TURN_FAILED, undefined, run)
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error
    const code = (error as { code?: unknown } | null)?.code
    if (typeof code === "string" && USER_RUN_ERROR_CODES.has(code)) throw error
    const forUser = callerError(error)
    if (forUser) throw new ChatRefusedError(forUser.message)
    logError(
      error instanceof Error ? error.message : String(error),
      error instanceof Error ? error.stack : undefined,
    )
    throw new Error(CHAT_TURN_FAILED)
  }
}

const WORKSPACE_CHAT_RENAME_EVENT = "rename-conversation"

export type WorkspaceChatWireFormat = "sse" | "ndjson"

export function workspaceChatWireFormat(
  request: Request,
): WorkspaceChatWireFormat {
  const accept = request.headers.get("accept") ?? ""
  if (
    accept.includes("application/x-ndjson") ||
    accept.includes("application/jsonl")
  ) {
    return "ndjson"
  }
  return "sse"
}

export function conversationRenameChunk(name: string): StreamChunk {
  return {
    type: "CUSTOM",
    name: WORKSPACE_CHAT_RENAME_EVENT,
    value: { name },
    timestamp: Date.now(),
  } as StreamChunk
}

export function workspaceChatRunStartedChunk(input: {
  threadId: string
  runId: string
}): StreamChunk {
  return {
    type: "RUN_STARTED",
    threadId: input.threadId,
    runId: input.runId,
    timestamp: Date.now(),
  } as StreamChunk
}

export function workspaceChatSandboxSetupChunk(
  phase: "starting" | "ready",
): StreamChunk {
  return {
    type: "CUSTOM",
    name: "sandbox-setup",
    value: { phase },
    timestamp: Date.now(),
  } as StreamChunk
}

export function workspaceChatRunError(
  message: string,
  code?: string,
  run?: { threadId?: string; runId?: string },
): StreamChunk {
  return {
    ...run,
    type: "RUN_ERROR",
    message,
    ...(code ? { code } : {}),
    timestamp: Date.now(),
  } as StreamChunk
}

/**
 * A model can end its turn with no answer text after its last tool call, for
 * example gpt-oss on Bedrock after hidden reasoning only (CTX-1786). The run
 * then ends with RUN_ERROR and a clear message, not with a silent
 * RUN_FINISHED. The chat engine sees the error, so the stored run fails.
 */
async function* failingRunWithoutAnswer(
  chunks: AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  let answered = false
  for await (const chunk of chunks) {
    if (chunk.type === "TOOL_CALL_START") answered = false
    if (chunk.type === "TEXT_MESSAGE_CONTENT" && chunk.delta.trim())
      answered = true
    if (chunk.type === "RUN_FINISHED" && !answered) {
      const message =
        "The model ended its turn without an answer. Send a message to continue."
      yield {
        type: "RUN_ERROR",
        model: chunk.model,
        timestamp: Date.now(),
        message,
        code: "empty-answer",
        error: { message, code: "empty-answer" },
        ...(chunk.usage ? { usage: chunk.usage } : {}),
      } as StreamChunk
      continue
    }
    yield chunk
  }
}

/** The adapter, with its stream passed through `failingRunWithoutAnswer`. */
export function withAnswerRequired<
  T extends { chatStream(options: never): AsyncIterable<StreamChunk> },
>(adapter: T): T {
  return Object.create(adapter, {
    chatStream: {
      value: (options: never) =>
        failingRunWithoutAnswer(adapter.chatStream(options)),
    },
  }) as T
}

function abortControllerForRequest(request?: Request): AbortController {
  const abortController = new AbortController()
  const signal = request?.signal
  if (!signal) return abortController
  if (signal.aborted) abortController.abort(signal.reason)
  else {
    signal.addEventListener(
      "abort",
      () => abortController.abort(signal.reason),
      {
        once: true,
      },
    )
  }
  return abortController
}

export function workspaceChatHttpResponse(
  stream: AsyncIterable<StreamChunk>,
  format: WorkspaceChatWireFormat = "sse",
  request?: Request,
): Response {
  const abortController = abortControllerForRequest(request)
  const headers = { "X-Accel-Buffering": "no" }
  return format === "ndjson"
    ? toHttpResponse(stream, { abortController, headers })
    : toServerSentEventsResponse(stream, { abortController, headers })
}
