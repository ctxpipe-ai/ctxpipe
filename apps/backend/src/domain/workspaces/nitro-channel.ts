import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto"
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"

import type { SandboxHandle } from "@tanstack/ai-sandbox"
import { eq } from "drizzle-orm"
import { z } from "zod"

import { getSystemDb } from "../../db/client.js"
import { sandboxChannels } from "../../db/schema/sandbox-channels.js"
import { log } from "../../observability/logger.js"
import type { RunVault } from "./agent-vault.js"
import { nitroSessionHandle, trackOutput } from "./nitro-session-handle.js"
import { bearerUrlRule } from "./sandbox-credential-rules.js"
import { localCallbackBindAddress } from "./workspace-chat-callback.js"

/**
 * The command channel of the Nitro agent sessions (ADR-082, decision 3).
 * The session agent in the task (`scripts/chat-sandbox/session-agent.mjs`)
 * opens it: it long-polls the channel route of the process that claimed its
 * task, through the proxy of its channel vault. Nothing opens a connection into
 * the task.
 *
 * - **The channel route** (`POST /sandbox-channel/v1`) is a callback rule of
 *   the channel vault: a bearer rule on that exact path. Agent Vault adds the
 *   bearer token of the session, and the sandbox never sees it. The route
 *   binds a poll to its session only by that token. A request with no valid
 *   token gets 401 and nothing else.
 * - **Delivery.** The poll is the only path of the commands. Each command
 *   has a seq; the holder sends it again until a poll acknowledges it, and
 *   the agent runs each seq once. The agent numbers its event batches, and
 *   the holder delivers each batch once.
 * - **The rendezvous.** The process that opens a channel holds it: it gets
 *   the polls, and it keeps the session state in memory. `sandbox_channels`
 *   names the holder of each session, with an HMAC. A command from another
 *   backend or worker process goes to the holder with one live internal hop
 *   (`POST /internal/sandbox-channel/v1/<session>`), and the events of the
 *   command stream back on the answer.
 * - **The internal hop** needs a credential of the session that only the
 *   backend can make (an HMAC of `AUTH_SECRET`). No vault rule names its
 *   path, and the public API does not serve it: it is on this server only.
 *
 * Each event from the sandbox is untrusted data: the route parses it
 * strictly, with limits, it drops an event of a command that it did not
 * send, and it ends a command whose events come in a wrong order.
 */

const CHANNEL_PATH = "/sandbox-channel/v1"
const HOP_PATH = "/internal/sandbox-channel/v1/"
/** The largest command, and the most command bytes in one poll answer. */
const COMMAND_MAX_BYTES = 32 * 1024 * 1024

const commandId = z.string().regex(/^[0-9a-f]{32}$/)
const base64 = z
  .string()
  .max(2 * 1024 * 1024)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/)

/**
 * Whether `value` holds at most 100 headers, with text names and values and
 * 64 KiB of them in all, as a server sends. The check stops at the first
 * entry that fails, so a large wrong value costs little.
 */
function smallHeaders(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  let count = 0
  let bytes = 0
  for (const name in value) {
    const header: unknown = (value as Record<string, unknown>)[name]
    count += 1
    if (typeof header !== "string" || count > 100) return false
    bytes += name.length + header.length
    if (bytes > 64 * 1024) return false
  }
  return true
}

/** One event of the session agent. */
const channelEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    id: commandId,
    type: z.literal("started"),
    pid: z.number().int().positive(),
  }),
  z.strictObject({ id: commandId, type: z.literal("stdout"), data: base64 }),
  z.strictObject({ id: commandId, type: z.literal("stderr"), data: base64 }),
  z.strictObject({
    id: commandId,
    type: z.literal("exit"),
    code: z.number().int().min(0).max(255),
  }),
  z.strictObject({
    id: commandId,
    type: z.literal("head"),
    status: z.number().int().min(100).max(599),
    headers: z.custom<Record<string, string>>(
      smallHeaders,
      "Not valid headers",
    ),
  }),
  z.strictObject({ id: commandId, type: z.literal("body"), data: base64 }),
  z.strictObject({ id: commandId, type: z.literal("end") }),
  z.strictObject({
    id: commandId,
    type: z.literal("error"),
    message: z.string().max(4096),
  }),
])

export type ChannelEvent = z.infer<typeof channelEventSchema>

const seq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const pollSchema = z.strictObject({
  wait: z.boolean(),
  /** The highest command seq that the agent has. */
  ack: seq,
  /** The seq of this event batch; 0 for a poll with no events. */
  seq,
  events: z.array(channelEventSchema).max(1_000),
})

/** A command that a handle sends (also through the hop). */
const handleCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    id: commandId,
    type: z.literal("exec"),
    script: z.string(),
    user: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    stdin: z.string().optional(),
  }),
  z.strictObject({
    id: commandId,
    type: z.literal("signal"),
    target: commandId,
    signal: z.string().regex(/^SIG[A-Z0-9]+$/),
  }),
  z.strictObject({
    id: commandId,
    type: z.literal("http"),
    port: z.number().int().min(1).max(65_535),
    method: z.string().regex(/^[A-Z]+$/),
    path: z.string().startsWith("/"),
    headers: z.record(z.string(), z.string()),
    body: z.string().optional(),
  }),
])

type HandleCommand = z.infer<typeof handleCommandSchema>
/** The commands for the agent: a handle's, and the cancel of an http one. */
type ChannelCommand =
  | HandleCommand
  | { id: string; type: "cancel"; target: string }

const TERMINAL = new Set<ChannelEvent["type"]>(["exit", "end", "error"])

/** The seam of the `nitro` sandbox provider (CTX-2089). */
export type NitroChannel = {
  /**
   * Records this process as the holder of the channel of the session, and
   * adds the exact-path bearer rule of the channel to its channel vault. Gives
   * the `channelUrl` of the config. Call it once for each session.
   */
  open(input: {
    vault: Pick<RunVault, "addRules">
    sessionId: string
  }): Promise<{ channelUrl: string }>
  /** A handle whose commands, files and ports go through the channel. */
  handle(sessionId: string, options?: { user?: string }): SandboxHandle
  /**
   * When the holder took the first channel poll of the session (the clock
   * of the holder, never of the sandbox); undefined before it.
   */
  firstPoll(sessionId: string): Promise<Date | undefined>
  /** Ends the channel: deletes its row, and answers its open poll with 410. */
  close(sessionId: string): Promise<void>
}

/**
 * Sends one command to a session and gives each of its events to
 * `onEvent`. It ends at the last event of the command (`exit`, `end` or
 * `error`), and at once for `signal`. An abort ends it at once, and stops
 * an `http` command in the sandbox.
 */
export type ChannelSend = (
  sessionId: string,
  command: HandleCommand,
  onEvent: (event: ChannelEvent) => void,
  signal?: AbortSignal,
) => Promise<void>

/** A command that waits for its events, and where they are in their order. */
type Sink = {
  kind: "exec" | "http"
  /** exec: `new`, then `started`; http: `new`, then `head`. */
  state: "new" | "started" | "head"
  onEvent: (event: ChannelEvent) => void
  done: () => void
}

/** A channel that this process holds. */
type HeldSession = {
  /** The commands that the agent did not acknowledge, in seq order. */
  outbox: { seq: number; command: ChannelCommand; bytes: number }[]
  nextSeq: number
  /** The highest command seq that a poll answer gave the agent. */
  sentSeq: number
  /** The seq of the last event batch that the holder delivered. */
  eventSeq: number
  /** The open poll that waits for a command. */
  waiter?: (result: "commands" | "closed") => void
  sinks: Map<string, Sink>
  /** The requests of the session that the holder serves now. */
  requests: number
  polled: boolean
  /** `<callback host>:<port>` of this process, as in the row. */
  holder: string
}

/** The next state of a sink after `event`, or undefined for a wrong order. */
function nextState(sink: Sink, event: ChannelEvent): Sink["state"] | undefined {
  if (event.type === "error") return sink.state
  if (sink.kind === "exec") {
    if (event.type === "started")
      return sink.state === "new" ? "started" : undefined
    if (
      event.type === "stdout" ||
      event.type === "stderr" ||
      event.type === "exit"
    )
      return sink.state === "started" ? "started" : undefined
    return undefined
  }
  if (event.type === "head") return sink.state === "new" ? "head" : undefined
  if (event.type === "body" || event.type === "end")
    return sink.state === "head" ? "head" : undefined
  return undefined
}

function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest()
  const b = createHash("sha256").update(expected).digest()
  return timingSafeEqual(a, b)
}

class BodyTooLarge extends Error {}

/**
 * The body of a request, at most `maxBytes`. A body that does not arrive
 * within `deadlineMs` ends its request: a slow upload cannot hold a socket
 * and a request slot of its session.
 */
async function readBody(
  request: IncomingMessage,
  maxBytes: number,
  deadlineMs: number,
): Promise<string> {
  const timer = setTimeout(
    () => request.destroy(new Error("The request body is too slow")),
    deadlineMs,
  )
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > maxBytes) throw new BodyTooLarge()
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString("utf8")
  } finally {
    clearTimeout(timer)
  }
}

function bearer(request: IncomingMessage): string | undefined {
  return /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1]
}

function answer(
  response: ServerResponse,
  status: number,
  body?: { commands: { seq: number; command: ChannelCommand }[] },
) {
  if (body === undefined) {
    response.writeHead(status).end()
    return
  }
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(body))
}

const newCommandId = () => randomBytes(16).toString("hex")

/**
 * The chunks of a hop answer. The holder cuts an answer above an output
 * limit when bytes still wait in it. The caller cannot tell this from a
 * holder that stopped, so the error names both.
 */
async function* hopChunks(
  body: NonNullable<Response["body"]>,
  signal?: AbortSignal,
) {
  try {
    yield* body
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(
      "The connection to the process that holds the sandbox channel ended before the command did. The process stopped, or it cut an output above its output limits: 32 MiB that the caller did not read, 128 MiB for a session, 256 MiB for all sessions",
      { cause: error },
    )
  }
}

/**
 * The channel of this process: the channel route and the internal hop on
 * one server (`port`, on the interface of `callbackHost`), and the client
 * side for each handle. Make one for each process. The server starts at
 * the first `open`: only a holder needs it.
 */
export function nitroChannel(input: {
  /** The callback host of this process (`sandboxCallbackHost`). */
  callbackHost: string
  authSecret: string
  /** The port of the channel route and the internal hop on each process. */
  port?: number
  /** For tests: the address to listen on, and a shorter hold time. */
  bindAddress?: string
  holdMs?: number
}): NitroChannel & { stop: () => Promise<void> } {
  const mac = (label: string, ...parts: string[]) =>
    createHmac("sha256", input.authSecret)
      .update([`ctxpipe-sandbox-channel-${label}-v1`, ...parts].join("\n"))
      .digest("hex")
  /** The bearer token that Agent Vault adds to the polls of the session. */
  const channelToken = (sessionId: string) => mac("token", sessionId)
  const hopToken = (sessionId: string) => mac("hop", sessionId)
  /** The HMAC of a row: its holder, and the time of its first poll. */
  const holderMac = (sessionId: string, holder: string, firstPollAt?: Date) =>
    mac("holder", sessionId, holder, firstPollAt?.toISOString() ?? "")
  const tokenHash = (token: string) =>
    createHash("sha256").update(token).digest("hex")
  // A poll of 120 s passes Agent Vault and the load balancer (the probe).
  // A request body gets the same time at most, and a quiet hop gets a
  // newline at that interval, so no client idle timeout ends it.
  const holdMs = input.holdMs ?? 120_000
  const bodyDeadlineMs = Math.min(holdMs, 30_000)
  const sessions = new Map<string, HeldSession>()
  /** The session of each bearer token (by its hash). */
  const tokens = new Map<string, string>()
  let server: Promise<{ server: Server; port: number }> | undefined

  const enqueue = (session: HeldSession, command: ChannelCommand) => {
    const bytes = Buffer.byteLength(JSON.stringify(command))
    if (bytes > COMMAND_MAX_BYTES)
      throw new Error("The sandbox command is larger than 32 MiB")
    session.nextSeq += 1
    session.outbox.push({ seq: session.nextSeq, command, bytes })
    const waiter = session.waiter
    session.waiter = undefined
    waiter?.("commands")
  }

  /** End a command whose events came in a wrong order, in the sandbox too. */
  const refuse = (session: HeldSession, id: string, sink: Sink) => {
    session.sinks.delete(id)
    sink.onEvent({
      id,
      type: "error",
      message: "The sandbox sent the events of a command in a wrong order",
    })
    sink.done()
    enqueue(
      session,
      sink.kind === "http"
        ? { id: newCommandId(), type: "cancel", target: id }
        : { id: newCommandId(), type: "signal", target: id, signal: "SIGKILL" },
    )
  }

  /** Send a command to a session that this process holds. */
  const dispatchHeld = (
    session: HeldSession,
    command: HandleCommand,
    onEvent: (event: ChannelEvent) => void,
    signal?: AbortSignal,
  ) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      if (command.type === "signal") {
        enqueue(session, command)
        return resolve()
      }
      // The sandbox decides when it takes a command and when a command
      // ends, so a session has a limit of open commands and of the bytes of
      // the commands that it did not take yet. A kill or a cancel always
      // goes.
      const queued = session.outbox.reduce(
        (sum, entry) => sum + entry.bytes,
        Buffer.byteLength(JSON.stringify(command)),
      )
      if (session.sinks.size >= 256 || queued > COMMAND_MAX_BYTES)
        return reject(
          new Error(
            "The sandbox session has too many open commands, or too many command bytes that the sandbox did not take",
          ),
        )
      // An abort ends the command in the sandbox too: the caller stopped
      // it, or the internal hop of the caller closed.
      const onAbort = () => {
        if (!session.sinks.delete(command.id)) return
        enqueue(
          session,
          command.type === "http"
            ? { id: newCommandId(), type: "cancel", target: command.id }
            : {
                id: newCommandId(),
                type: "signal",
                target: command.id,
                signal: "SIGKILL",
              },
        )
        reject(signal?.reason)
      }
      session.sinks.set(command.id, {
        kind: command.type,
        state: "new",
        onEvent,
        done: () => {
          signal?.removeEventListener("abort", onAbort)
          resolve()
        },
      })
      try {
        enqueue(session, command)
      } catch (error) {
        session.sinks.delete(command.id)
        return reject(error)
      }
      signal?.addEventListener("abort", onAbort, { once: true })
    })

  const forget = (sessionId: string) => {
    const session = sessions.get(sessionId)
    sessions.delete(sessionId)
    tokens.delete(tokenHash(channelToken(sessionId)))
    if (!session) return
    session.outbox = []
    session.waiter?.("closed")
    for (const [id, sink] of session.sinks) {
      sink.onEvent({ id, type: "error", message: "The sandbox channel closed" })
      sink.done()
    }
    session.sinks.clear()
  }

  async function onPoll(request: IncomingMessage, response: ServerResponse) {
    const token = bearer(request)
    const sessionId = token ? tokens.get(tokenHash(token)) : undefined
    if (!sessionId) return answer(response, 401)
    const session = sessions.get(sessionId)
    if (!session) return answer(response, 410)
    // The agent has one poll and one POST of events at a time; a few more
    // cover a retry before the holder saw its earlier request close.
    if (session.requests >= 4) return answer(response, 429)
    session.requests += 1
    response.once("close", () => (session.requests -= 1))
    let poll: z.infer<typeof pollSchema>
    try {
      // The agent ends a batch at the event that brings it to 1 MiB, and one
      // event holds at most one 64 KiB read of a stream.
      poll = pollSchema.parse(
        JSON.parse(await readBody(request, 2 * 1024 * 1024, bodyDeadlineMs)),
      )
    } catch (error) {
      return answer(response, error instanceof BodyTooLarge ? 413 : 400)
    }
    // The channel can close while the body arrives.
    if (sessions.get(sessionId) !== session) return answer(response, 410)
    if (!session.polled) {
      session.polled = true
      const firstPollAt = new Date()
      await getSystemDb()
        .update(sandboxChannels)
        .set({
          firstPollAt,
          holderMac: holderMac(sessionId, session.holder, firstPollAt),
        })
        .where(eq(sandboxChannels.sessionId, sessionId))
        .catch((error: unknown) => {
          session.polled = false
          log.warn({
            step: "sandbox-channel-poll",
            message: `Recording the first channel poll failed: ${String(error)}`,
          })
        })
      if (sessions.get(sessionId) !== session) return answer(response, 410)
    }
    // The agent acknowledges only commands that it got, and numbers its
    // batches with no gap.
    if (poll.ack > session.sentSeq || poll.seq > session.eventSeq + 1)
      return answer(response, 400)
    session.outbox = session.outbox.filter((entry) => entry.seq > poll.ack)
    // A batch that came before (its answer was lost) is not delivered again.
    if (poll.seq > session.eventSeq) {
      session.eventSeq = poll.seq
      for (const event of poll.events) {
        const sink = session.sinks.get(event.id)
        if (!sink) continue
        const state = nextState(sink, event)
        if (state === undefined) {
          refuse(session, event.id, sink)
          continue
        }
        sink.state = state
        sink.onEvent(event)
        if (TERMINAL.has(event.type)) {
          session.sinks.delete(event.id)
          sink.done()
        }
      }
    }
    if (!poll.wait) return answer(response, 200, { commands: [] })
    const send = () => {
      const commands: { seq: number; command: ChannelCommand }[] = []
      let bytes = 0
      for (const entry of session.outbox) {
        if (commands.length > 0 && bytes + entry.bytes > COMMAND_MAX_BYTES)
          break
        commands.push({ seq: entry.seq, command: entry.command })
        bytes += entry.bytes
        session.sentSeq = Math.max(session.sentSeq, entry.seq)
      }
      answer(response, 200, { commands })
    }
    if (session.outbox.length > 0) return send()
    // One poll waits at a time: an earlier one ends with no command.
    session.waiter?.("commands")
    const timer = setTimeout(() => waiter("commands"), holdMs)
    const waiter = (result: "commands" | "closed") => {
      clearTimeout(timer)
      if (session.waiter === waiter) session.waiter = undefined
      if (response.writableEnded) return
      if (result === "closed") answer(response, 410)
      else send()
    }
    session.waiter = waiter
    response.once("close", () => {
      clearTimeout(timer)
      if (session.waiter === waiter) session.waiter = undefined
    })
  }

  async function onHop(
    request: IncomingMessage,
    response: ServerResponse,
    sessionId: string,
  ) {
    if (!sameSecret(bearer(request) ?? "", hopToken(sessionId)))
      return answer(response, 401)
    if (request.method === "DELETE") {
      forget(sessionId)
      return answer(response, 204)
    }
    const session = sessions.get(sessionId)
    if (!session) return answer(response, 404)
    let command: HandleCommand
    try {
      command = handleCommandSchema.parse(
        JSON.parse(await readBody(request, COMMAND_MAX_BYTES, bodyDeadlineMs)),
      )
    } catch (error) {
      return answer(response, error instanceof BodyTooLarge ? 413 : 400)
    }
    const left = new AbortController()
    // A caller that reads gets the reason. An answer that ended, or whose
    // caller does not read, goes at once with the bytes that wait in it.
    const stop = (error: Error) => {
      if (response.writableEnded || response.writableNeedDrain)
        response.destroy()
      else
        response.end(
          `${JSON.stringify({ id: command.id, type: "error", message: error.message })}\n`,
        )
      left.abort(error)
    }
    const output = trackOutput(sessionId, stop, COMMAND_MAX_BYTES)
    response.on("drain", () => output.set(0))
    response.once("close", () => {
      output.end()
      left.abort(new Error("The hop closed"))
    })
    response.writeHead(200, { "content-type": "application/x-ndjson" })
    // An empty line: fetch ends a body that is quiet for 5 minutes.
    const keepalive = setInterval(() => response.write("\n"), holdMs)
    await dispatchHeld(
      session,
      command,
      (event) => {
        response.write(`${JSON.stringify(event)}\n`)
        // Callers that do not read: the sandbox cannot fill memory here.
        output.set(response.writableLength)
      },
      left.signal,
    )
      .catch(() => undefined)
      .finally(() => clearInterval(keepalive))
    response.end()
  }

  const listening = () => {
    server ??= new Promise<{ server: Server; port: number }>(
      (resolve, reject) => {
        const created = createServer((request, response) => {
          const url = request.url ?? "/"
          const handled =
            request.method === "POST" && url === CHANNEL_PATH
              ? onPoll(request, response)
              : (request.method === "POST" || request.method === "DELETE") &&
                  url.startsWith(HOP_PATH)
                ? onHop(request, response, url.slice(HOP_PATH.length))
                : answer(response, 404)
          void Promise.resolve(handled).catch((error: unknown) => {
            log.warn({
              step: "sandbox-channel",
              message: `A channel request failed: ${String(error)}`,
            })
            if (!response.headersSent) answer(response, 500)
            else response.destroy()
          })
        })
        // A poll is held for up to `holdMs`; a hop lasts as long as its
        // command. `readBody` limits the time of a body.
        created.requestTimeout = 0
        created.on("error", reject)
        void (async () => {
          const address =
            input.bindAddress ??
            (await localCallbackBindAddress(input.callbackHost))
          created.listen(input.port ?? 14330, address, () => {
            created.unref()
            resolve({
              server: created,
              port: (created.address() as AddressInfo).port,
            })
          })
        })().catch(reject)
      },
    ).catch((error: unknown) => {
      server = undefined
      throw error
    })
    return server
  }

  type ChannelRow = {
    holder: string
    holderMac: string
    firstPollAt: Date | null
  }
  const rowColumns = {
    holder: sandboxChannels.holder,
    holderMac: sandboxChannels.holderMac,
    firstPollAt: sandboxChannels.firstPollAt,
  }
  /**
   * Whether the HMAC of a row matches its holder and its first poll. Another
   * writer of the row cannot send a command or a hop credential to a host of
   * its choice, and cannot make a first poll that did not come.
   */
  const validRow = (sessionId: string, row: ChannelRow) =>
    // Postgres can hold `infinity`, which gives a Date with no time.
    (row.firstPollAt === null || Number.isFinite(row.firstPollAt.getTime())) &&
    sameSecret(
      row.holderMac,
      holderMac(sessionId, row.holder, row.firstPollAt ?? undefined),
    )
  /** The holder in the row of a session; undefined when it is closed. */
  const verifiedHolder = (sessionId: string, row: ChannelRow | undefined) => {
    if (!row) return undefined
    if (!validRow(sessionId, row))
      throw new Error("The holder of the sandbox channel has no valid HMAC")
    return row.holder
  }
  const readHolder = async (sessionId: string) => {
    const [row] = await getSystemDb()
      .select(rowColumns)
      .from(sandboxChannels)
      .where(eq(sandboxChannels.sessionId, sessionId))
    return verifiedHolder(sessionId, row)
  }
  const send: ChannelSend = async (sessionId, command, onEvent, signal) => {
    const held = sessions.get(sessionId)
    if (held) return dispatchHeld(held, command, onEvent, signal)
    signal?.throwIfAborted()
    const holder = await readHolder(sessionId)
    if (!holder) throw new Error("The sandbox channel is closed")
    const response = await fetch(`http://${holder}${HOP_PATH}${sessionId}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hopToken(sessionId)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
      redirect: "error",
      signal,
    })
    if (response.status === 404)
      throw new Error("The sandbox channel is closed")
    if (!response.ok || !response.body)
      throw new Error(`The sandbox channel hop answered ${response.status}`)
    if (command.type === "signal") {
      await response.body.cancel()
      return
    }
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of hopChunks(response.body, signal)) {
      buffer += decoder.decode(chunk, { stream: true })
      for (
        let end = buffer.indexOf("\n");
        end >= 0;
        end = buffer.indexOf("\n")
      ) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (line === "") continue
        const event = channelEventSchema.parse(JSON.parse(line))
        onEvent(event)
        if (TERMINAL.has(event.type)) {
          await response.body.cancel().catch(() => undefined)
          return
        }
      }
    }
    throw new Error("The sandbox channel ended before the command did")
  }

  async function close(sessionId: string): Promise<void> {
    const held = sessions.has(sessionId)
    forget(sessionId)
    const [row] = await getSystemDb()
      .delete(sandboxChannels)
      .where(eq(sandboxChannels.sessionId, sessionId))
      .returning(rowColumns)
    const holder = held ? undefined : verifiedHolder(sessionId, row)
    if (!holder) return
    await fetch(`http://${holder}${HOP_PATH}${sessionId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${hopToken(sessionId)}` },
      redirect: "error",
    })
      .then((response) => response.body?.cancel())
      .catch((error: unknown) =>
        log.warn({
          step: "sandbox-channel-close",
          message: `The holder of a channel did not answer its close; it ends with the task: ${String(error)}`,
        }),
      )
  }

  return {
    async open({ vault, sessionId }) {
      const { port } = await listening()
      const holder = `${input.callbackHost}:${port}`
      // The insert fails for a session that is open already, before this
      // call changes any state.
      await getSystemDb()
        .insert(sandboxChannels)
        .values({ sessionId, holder, holderMac: holderMac(sessionId, holder) })
      sessions.set(sessionId, {
        outbox: [],
        nextSeq: 0,
        sentSeq: 0,
        eventSeq: 0,
        sinks: new Map(),
        requests: 0,
        polled: false,
        holder,
      })
      tokens.set(tokenHash(channelToken(sessionId)), sessionId)
      try {
        await vault.addRules([
          bearerUrlRule(
            "sandbox-channel",
            `http://${holder}${CHANNEL_PATH}`,
            channelToken(sessionId),
          ),
        ])
      } catch (error) {
        await close(sessionId).catch(() => undefined)
        throw error
      }
      return { channelUrl: `http://${holder}${CHANNEL_PATH}` }
    },
    handle: (sessionId, options) =>
      nitroSessionHandle({
        sessionId,
        send,
        close: () => close(sessionId),
        ...options,
      }),
    async firstPoll(sessionId) {
      const [row] = await getSystemDb()
        .select(rowColumns)
        .from(sandboxChannels)
        .where(eq(sandboxChannels.sessionId, sessionId))
      // A first poll whose HMAC does not match did not come: the handoff
      // then fails the session.
      return row?.firstPollAt && validRow(sessionId, row)
        ? row.firstPollAt
        : undefined
    },
    close,
    async stop() {
      const running = await server?.catch(() => undefined)
      if (running)
        await new Promise<void>((resolve) => {
          running.server.closeAllConnections()
          running.server.close(() => resolve())
        })
    },
  }
}
