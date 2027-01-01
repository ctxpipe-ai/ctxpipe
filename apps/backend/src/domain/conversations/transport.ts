import {
  chatParamsFromRequestBody,
  modelMessagesToUIMessages,
} from "@tanstack/ai"

import { loadConversationTurns } from "../../models/conversation-messages.js"
import { log } from "../../observability/logger.js"
import { stoppingSandboxWhenDone } from "../workspaces/conversation-sandbox-lifecycle.js"
import {
  streamTanstackWorkspaceChat,
  type TanstackWorkspaceChatInput,
} from "../workspaces/tanstack-workspace-chat.js"
import {
  type WorkspaceChatWireFormat,
  withUserRunErrors,
  workspaceChatHttpResponse,
  workspaceChatWireFormat,
} from "../workspaces/workspace-chat-agui.js"
import { workspaceChatPersistence } from "../workspaces/workspace-chat-persistence.js"
import { reviveChatMessages } from "./chat-message-created-at.js"

export type ConversationChatRequest = {
  prompt: string
  workspaceId: string
  source?: string
  conversationId?: string
  /** The base branch that the user picked for a new conversation (ADR-071). */
  baseBranch?: string
  messages?: TanstackWorkspaceChatInput["messages"]
  threadId?: string
  runId?: string
}

type StreamInput = {
  conversationId: string
  checkpointNamespace: string
  prompt: string
  messages?: TanstackWorkspaceChatInput["messages"]
  threadId?: string
  runId?: string
  source?: string | null
  userId?: string
  writeStatus?: string | null
  lastBranch?: string | null
  workspaceId?: string | null
  orgId?: string | null
  orgSlug?: string | null
  desiredUrl?: string | null
  desiredSha?: string | null
  desiredGeneration?: number
  defaultBranch?: string
  resolveRuntime?: TanstackWorkspaceChatInput["resolveRuntime"]
  onFinish?: () => Promise<void> | void
  onError?: () => Promise<void> | void
  onUserPersist?: () => Promise<void> | void
  wireFormat?: WorkspaceChatWireFormat
  abortSignal?: AbortSignal
}

export type ConversationChatMessage = {
  id: string
  role: string
  parts: Array<{
    type: string
    content?: string
    text?: string
    name?: string
    id?: string
  }>
}

export function workspaceChatStreamReady(input: {
  workspaceId?: string | null
  orgId?: string | null
  desiredUrl?: string | null
}): boolean {
  return Boolean(
    input.workspaceId?.trim() &&
    input.orgId?.trim() &&
    input.desiredUrl?.trim(),
  )
}

function toChatInput(input: StreamInput): TanstackWorkspaceChatInput | null {
  const workspaceId = input.workspaceId?.trim() ?? ""
  const orgId = input.orgId?.trim() ?? ""
  const desiredUrl = input.desiredUrl?.trim() ?? ""
  if (!workspaceId) return null
  if (
    !input.resolveRuntime &&
    !workspaceChatStreamReady({ workspaceId, orgId, desiredUrl })
  ) {
    return null
  }
  return {
    conversationId: input.conversationId,
    prompt: input.prompt,
    messages: input.messages,
    threadId: input.threadId,
    runId: input.runId,
    orgId,
    orgSlug: input.orgSlug?.trim() || undefined,
    userId: input.userId,
    source: input.source,
    workspaceId,
    desiredUrl,
    desiredSha: input.desiredSha ?? null,
    desiredGeneration: input.desiredGeneration,
    defaultBranch: input.defaultBranch,
    ref: input.lastBranch || input.desiredSha || "HEAD",
    writeStatus: input.writeStatus ?? "read_only",
    abortSignal: input.abortSignal,
    resolveRuntime: input.resolveRuntime,
    onFinish: input.onFinish,
    onError: input.onError,
    onUserPersist: input.onUserPersist,
    wireFormat: input.wireFormat,
  }
}

export function workspaceChatStreamResponse(
  input: StreamInput,
  request?: Request,
): Response {
  const chatInput = toChatInput(input)
  if (!chatInput) {
    return Response.json({ error: "workspace_required" }, { status: 409 })
  }
  const format =
    input.wireFormat ?? (request ? workspaceChatWireFormat(request) : "sse")
  const stream = streamTanstackWorkspaceChat(chatInput)
  return workspaceChatHttpResponse(
    withUserRunErrors(
      // Only the UI is a person watching; any other caller frees its slot.
      input.source === "ui"
        ? stream
        : stoppingSandboxWhenDone(
            {
              orgId: chatInput.orgId,
              conversationId: chatInput.conversationId,
            },
            stream,
          ),
      {
        conversationId: chatInput.conversationId,
        signal: chatInput.abortSignal ?? request?.signal,
      },
    ),
    format,
    request,
  )
}

const CONVERSATION_UI_MESSAGES_TIMEOUT_MS = 5_000

export class ConversationUiMessagesTimeoutError extends Error {
  readonly conversationId: string
  constructor(conversationId: string) {
    super("Conversation messages timed out")
    this.name = "ConversationUiMessagesTimeoutError"
    this.conversationId = conversationId
  }
}

export async function withConversationLoadDeadline<T>(
  conversationId: string,
  load: () => Promise<T>,
  timeoutMs = CONVERSATION_UI_MESSAGES_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      load(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new ConversationUiMessagesTimeoutError(conversationId))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function loadConversationUiMessages(input: {
  conversationId: string
  checkpointNamespace: string
  workspaceId?: string | null
}): Promise<ConversationChatMessage[]> {
  void input.checkpointNamespace
  if (!input.workspaceId?.trim()) return []
  const stored = await workspaceChatPersistence().stores.messages.loadThread(
    input.conversationId,
  )
  if (stored.length > 0) {
    return modelMessagesToUIMessages(stored) as ConversationChatMessage[]
  }
  const turns = await loadConversationTurns(input.conversationId)
  return turns.map((turn, index) => ({
    id: `${input.conversationId}:${index}`,
    role: turn.role,
    parts: [{ type: "text" as const, content: turn.content }],
  }))
}

export async function loadConversationUiMessagesBounded(input: {
  conversationId: string
  checkpointNamespace: string
  workspaceId?: string | null
  timeoutMs?: number
}): Promise<ConversationChatMessage[]> {
  return withConversationLoadDeadline(
    input.conversationId,
    () => loadConversationUiMessages(input),
    input.timeoutMs ?? CONVERSATION_UI_MESSAGES_TIMEOUT_MS,
  )
}

function textFromMessagePart(part: unknown): string {
  if (!part || typeof part !== "object") return ""
  const record = part as { type?: unknown; content?: unknown; text?: unknown }
  if (record.type !== "text") return ""
  if (typeof record.content === "string" && record.content.trim()) {
    return record.content
  }
  if (typeof record.text === "string" && record.text.trim()) {
    return record.text
  }
  return ""
}

function toPromptFromIncomingMessage(message: {
  content?: unknown
  parts?: unknown[]
}): string {
  if (
    typeof message.content === "string" &&
    message.content.trim().length > 0
  ) {
    return message.content
  }
  if (Array.isArray(message.content)) {
    const fromContentParts = message.content
      .map(textFromMessagePart)
      .filter(Boolean)
      .join("\n")
      .trim()
    if (fromContentParts.length > 0) return fromContentParts
  }
  if (Array.isArray(message.parts)) {
    const textParts = message.parts
      .map(textFromMessagePart)
      .filter(Boolean)
      .join("\n")
      .trim()
    if (textParts.length > 0) return textParts
  }
  return ""
}

function incomingMessageFields(value: unknown): {
  content?: unknown
  parts?: unknown[]
} {
  if (!value || typeof value !== "object") return {}
  return value as { content?: unknown; parts?: unknown[] }
}

function lastUserMessage(messages: unknown[]): unknown {
  return [...messages].reverse().find((message) => {
    return (
      !!message &&
      typeof message === "object" &&
      "role" in message &&
      message.role === "user"
    )
  })
}

function lastUserPrompt(messages: unknown[]): string {
  const last = lastUserMessage(messages)
  return last ? toPromptFromIncomingMessage(incomingMessageFields(last)) : ""
}

/**
 * A chat message with a part that is not text (a file, an image). The chat
 * sends the agent only the text of a message, so such a part would be lost
 * with no error. No file part goes to a model before our converter
 * (CTX-1454), and the chat has no attachments: the request fails.
 */
export class ChatAttachmentError extends Error {
  constructor() {
    super(
      "The chat takes only text. Add the file to the Workspace, and ask about it in the chat.",
    )
    this.name = "ChatAttachmentError"
  }
}

/** The message for the client when `parseConversationChatRequest` fails. */
export function chatRequestErrorMessage(
  error: unknown,
  fallback: string,
): string {
  return error instanceof ChatAttachmentError ? error.message : fallback
}

function hasAttachment(message: unknown): boolean {
  const { content, parts } = incomingMessageFields(message)
  return [...(Array.isArray(content) ? content : []), ...(parts ?? [])].some(
    (part) => (part as { type?: unknown } | null)?.type !== "text",
  )
}

const CLIENT_CONVERSATION_ID = /^conv_[a-z0-9]{8,64}$/

export function clientConversationId(value: unknown): string | undefined {
  return typeof value === "string" && CLIENT_CONVERSATION_ID.test(value)
    ? value
    : undefined
}

export function resolveCreatedConversationId(input: {
  conversationId?: string
  idempotencyKey: string
  userId: string
  workspaceId: string
  generateId: () => string
  idFromIdempotencyKey: (key: string, scope: string) => string
}): string {
  return (
    clientConversationId(input.conversationId) ??
    (input.idempotencyKey
      ? input.idFromIdempotencyKey(
          input.idempotencyKey,
          `${input.userId}:${input.workspaceId}`,
        )
      : input.generateId())
  )
}

function forwardedChatFields(record: Record<string, unknown>): {
  workspaceId: string
  source: string | undefined
  conversationId?: string
  baseBranch?: string
} {
  const forwarded =
    record.forwardedProps && typeof record.forwardedProps === "object"
      ? (record.forwardedProps as Record<string, unknown>)
      : {}
  const workspaceId =
    (typeof forwarded.workspaceId === "string" && forwarded.workspaceId) ||
    (typeof forwarded.workspace_id === "string" && forwarded.workspace_id) ||
    (typeof record.workspaceId === "string" && record.workspaceId) ||
    ""
  const source =
    typeof forwarded.source === "string"
      ? forwarded.source
      : typeof record.source === "string"
        ? record.source
        : undefined
  const conversationId =
    clientConversationId(forwarded.conversationId) ??
    clientConversationId(record.conversationId)
  const baseBranch =
    typeof forwarded.baseBranch === "string" ? forwarded.baseBranch : undefined
  return {
    workspaceId,
    source,
    conversationId,
    ...(baseBranch ? { baseBranch } : {}),
  }
}

/** Throws `ChatAttachmentError` for a user message with a part that is not text. */
export async function parseConversationChatRequest(
  body: unknown,
): Promise<ConversationChatRequest> {
  const record =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {}
  const raw = forwardedChatFields(record)
  const rawMessages = reviveChatMessages(
    (Array.isArray(record.messages) ? record.messages : []) as Array<{
      createdAt?: unknown
    }>,
  )
  if (
    hasAttachment(lastUserMessage(rawMessages)) ||
    hasAttachment(record.message)
  )
    throw new ChatAttachmentError()
  const rawPrompt =
    lastUserPrompt(rawMessages) ||
    toPromptFromIncomingMessage(incomingMessageFields(record.message))
  const revivedBody =
    body && typeof body === "object"
      ? { ...(body as Record<string, unknown>), messages: rawMessages }
      : body
  const rawResult: ConversationChatRequest = {
    prompt: rawPrompt,
    workspaceId: raw.workspaceId,
    source: raw.source,
    conversationId: raw.conversationId,
    baseBranch: raw.baseBranch,
    messages:
      rawMessages.length > 0
        ? (rawMessages as ConversationChatRequest["messages"])
        : undefined,
    threadId: typeof record.threadId === "string" ? record.threadId : undefined,
    runId: typeof record.runId === "string" ? record.runId : undefined,
  }

  // Official AG-UI RunAgentInput requires threadId + runId. The first HTTP
  // POST creates the conversation, so those ids are not on the body yet.
  const canUseOfficial =
    typeof record.threadId === "string" && typeof record.runId === "string"

  if (canUseOfficial && rawMessages.length > 0) {
    try {
      const params = await chatParamsFromRequestBody(revivedBody)
      const prompt = lastUserPrompt(params.messages) || rawPrompt
      const forwarded = params.forwardedProps
      const workspaceId =
        (typeof forwarded.workspaceId === "string" && forwarded.workspaceId) ||
        (typeof forwarded.workspace_id === "string" &&
          forwarded.workspace_id) ||
        raw.workspaceId
      const source =
        typeof forwarded.source === "string" ? forwarded.source : raw.source
      return {
        prompt,
        workspaceId,
        source,
        conversationId:
          clientConversationId(forwarded.conversationId) ?? raw.conversationId,
        baseBranch: raw.baseBranch,
        messages: params.messages,
        threadId: params.threadId,
        runId: params.runId,
      }
    } catch (error) {
      log.info({
        step: "parse-conversation-chat-fallback",
        message: error instanceof Error ? error.message : String(error),
      })
      return rawResult
    }
  }

  return rawResult
}
