import {
  type StreamChunk,
  toHttpResponse,
  toServerSentEventsResponse,
} from "@tanstack/ai"
import { DrizzleQueryError } from "drizzle-orm"
import { DatabaseError } from "pg"

import { callerError } from "../../lib/caller-error.js"
import { PublicError } from "../../lib/public-error.js"
import { log } from "../../observability/logger.js"
import { EMPTY_ANSWER_TEXT, SANDBOX_CAPACITY_TEXTS } from "./chat-user-texts.js"
import { maskCredentials } from "./mask-credentials.js"

const CHAT_TURN_FAILED = "The chat turn failed. Send the message again."

/**
 * The texts for the user that can come as a run error. The chat engine makes
 * a run error from a thrown error and keeps only its message and its code. A
 * model provider can use any code, so the text itself decides.
 */
const USER_RUN_ERROR_TEXTS: ReadonlySet<string> = new Set([
  EMPTY_ANSWER_TEXT,
  ...Object.values(SANDBOX_CAPACITY_TEXTS),
])

/**
 * The text of one error for the log. The text of a database error repeats the
 * values of the query, so the log gets the query, the Postgres code and the
 * names of the schema.
 */
function logText(error: unknown): string {
  if (error instanceof DrizzleQueryError) return `Failed query: ${error.query}`
  if (error instanceof DatabaseError)
    return [
      `Postgres error ${error.code}`,
      error.table && `table ${error.table}`,
      error.column && `column ${error.column}`,
      error.constraint && `constraint ${error.constraint}`,
    ]
      .filter(Boolean)
      .join(", ")
  const text = error instanceof Error ? error.message : String(error)
  // A run error of the engine can hold the text of a failed query.
  return maskCredentials(text.split("\nparams:")[0] ?? "")
}

/** An error and its causes for the log. A database error has no stack: it repeats the values. */
function errorChain(error: unknown): string {
  const texts: string[] = []
  let current = error
  while (current != null && texts.length < 5) {
    const fromDatabase =
      current instanceof DrizzleQueryError || current instanceof DatabaseError
    texts.push(
      !fromDatabase && current instanceof Error && current.stack
        ? maskCredentials(current.stack)
        : logText(current),
    )
    current = current instanceof Error ? current.cause : undefined
  }
  return texts.join("\nCaused by: ")
}

/**
 * The stream that a client gets. An error that our code made for the user
 * keeps its text. Each other error (of the database, the model, the sandbox)
 * gives a general text, and its own text goes to the log.
 *
 * The turn log (`workspace-chat-turn`) has the message of a failed run too.
 * This line is there also for a turn that fails before its run starts. What
 * it has depends on how the error comes:
 * - An error that is thrown: the message, the causes and the stack. A database
 *   error has the query and the Postgres code in place of the stack.
 * - An error that the chat engine reports as an event: the message, the code,
 *   the error type and the request id of the model provider. The event holds
 *   no cause and no stack.
 */
export async function* withUserRunErrors(
  stream: AsyncIterable<StreamChunk>,
  turn: {
    conversationId: string
    /** Aborts when the user stops the turn or leaves. Any other abort is a failure. */
    signal?: AbortSignal
  },
): AsyncGenerator<StreamChunk> {
  let run: { threadId?: string; runId?: string } = {}
  const runError = (message: string, code?: string) =>
    ({
      type: "RUN_ERROR",
      ...run,
      timestamp: Date.now(),
      message,
      ...(code ? { code } : {}),
    }) as StreamChunk
  const logError = (error: unknown, facts: object = {}) =>
    log.error({
      step: "workspace-chat-run-error",
      conversationId: turn.conversationId,
      turnId: run.runId,
      message: logText(error),
      error: errorChain(error),
      ...facts,
    })
  try {
    for await (const chunk of stream) {
      if (chunk.type === "RUN_STARTED")
        run = { threadId: chunk.threadId, runId: chunk.runId }
      if (chunk.type !== "RUN_ERROR") {
        yield chunk
        continue
      }
      // The chat engine writes "Request aborted" for each abort.
      const forUser =
        USER_RUN_ERROR_TEXTS.has(chunk.message) ||
        (chunk.message === "Request aborted" && turn.signal?.aborted)
      // The engine gives no cause. Its raw answer of the model provider can
      // repeat the text of the user, so the log gets only the facts about it.
      if (!forUser)
        logError(chunk.message, {
          code: chunk.code,
          errorType: chunk.errorType,
          providerRequestId: chunk.requestId,
        })
      // A new chunk: the chunk of the engine can hold the answer of the model
      // provider in other fields.
      yield runError(
        forUser ? chunk.message : CHAT_TURN_FAILED,
        forUser ? chunk.code : undefined,
      )
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "AbortError" &&
      turn.signal?.aborted
    )
      throw error
    const forUser = error instanceof PublicError ? error : callerError(error)
    if (!forUser) logError(error)
    yield runError(
      forUser ? maskCredentials(forUser.message) : CHAT_TURN_FAILED,
      error instanceof PublicError ? error.code : undefined,
    )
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
      const message = EMPTY_ANSWER_TEXT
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
