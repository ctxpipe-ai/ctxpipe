import { randomBytes } from "node:crypto"
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"
import { constants } from "node:os"

import {
  createExecBackedGit,
  type ExecResult,
  type ProcessOptions,
  type SandboxCapabilities,
  type SandboxHandle,
  type SpawnHandle,
} from "@tanstack/ai-sandbox"

import { log } from "../../observability/logger.js"
import type { ChannelEvent, ChannelSend } from "./nitro-channel.js"

/**
 * A sandbox handle of a Nitro agent session: each command, file operation
 * and port request goes through the command channel of the session
 * (`nitro-channel.ts`). Each command is `sh -c` in the task, as the root of
 * the image or as `user`. The session agent gives each command the proxy
 * env of the run vault; the handle adds its own env.
 */

const NITRO_CAPS: SandboxCapabilities = {
  fs: true,
  exec: true,
  env: true,
  ports: true,
  backgroundProcesses: true,
  writableStdin: false,
  killableProcesses: true,
  snapshots: false,
  networkPolicy: false,
  // The files go with the task; a new task starts empty.
  durableFilesystem: false,
  fork: false,
}

const WORKDIR = "/workspace"
/**
 * The most output of one command that the backend holds and the caller did
 * not read yet (its stdout and stderr), and the most output of one answer of
 * a sandbox port. All the open commands and answers of a session hold twice
 * this together. A `spawn` caller gets all the output if its unread output
 * never goes above this limit: the channel has no flow control. `exec`
 * keeps all the output, so all of it counts. The sandbox decides how much
 * it writes, so the backend stops a command above a limit, with no help
 * from the sandbox.
 */
const OUTPUT_MAX_BYTES = 64 * 1024 * 1024
/**
 * The most output that this process holds for all its sessions together. It
 * fits in the free memory of a backend task (2 GiB, about 900 MiB free) and
 * of a worker task, also when the text takes two bytes for each character.
 */
const PROCESS_OUTPUT_MAX_BYTES = 256 * 1024 * 1024

/**
 * The output that this process holds for one session: the output of its open
 * commands that their callers keep or did not read yet, and all the output
 * of its open answers. `stops` ends each of these commands and answers.
 */
type SessionOutput = { bytes: number; stops: Set<(error: Error) => void> }
const sessionOutputs = new Map<string, SessionOutput>()

/** Counts the output of one command or answer until its `end`. */
function outputCount(sessionId: string, stop: (error: Error) => void) {
  const session = sessionOutputs.get(sessionId) ?? {
    bytes: 0,
    stops: new Set(),
  }
  sessionOutputs.set(sessionId, session)
  session.stops.add(stop)
  let held = 0
  return {
    /** The bytes that are held now. */
    held: () => held,
    /**
     * Adds `bytes`; false when the session is above its limit. Above the
     * limit of the process, the session that holds the most is stopped, and
     * the other sessions go on.
     */
    add(bytes: number): boolean {
      held += bytes
      session.bytes += bytes
      let total = 0
      let largest = session
      for (const each of sessionOutputs.values()) {
        total += each.bytes
        if (each.bytes > largest.bytes) largest = each
      }
      if (total > PROCESS_OUTPUT_MAX_BYTES)
        for (const stopOne of largest.stops)
          stopOne(
            new Error(
              "The sandbox sessions of this process wrote more output than it keeps for their callers (256 MiB). This session held the most, so its commands were stopped",
            ),
          )
      return session.bytes <= 2 * OUTPUT_MAX_BYTES
    },
    release(bytes: number) {
      held -= bytes
      session.bytes -= bytes
    },
    end() {
      session.bytes -= held
      held = 0
      session.stops.delete(stop)
      if (session.stops.size === 0) sessionOutputs.delete(sessionId)
    },
  }
}

const newCommandId = () => randomBytes(16).toString("hex")

/** POSIX single-quote escape for `sh -c`. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * An async iterable that a producer pushes text into. It gives the byte
 * count of each text that the reader takes to `onRead`.
 */
function textChannel(onRead: (bytes: number) => void) {
  const queued: string[] = []
  let ended = false
  let wake: (() => void) | undefined
  const notify = () => {
    wake?.()
    wake = undefined
  }
  return {
    push(text: string) {
      // Small chunks join the last one: many tiny events make few entries.
      const last = queued.length - 1
      if (last >= 0 && (queued[last]?.length ?? 0) < 64 * 1024)
        queued[last] += text
      else queued.push(text)
      notify()
    },
    end() {
      ended = true
      notify()
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queued.shift()
        if (next !== undefined) {
          onRead(Buffer.byteLength(next))
          yield next
        } else if (ended) return
        else await new Promise<void>((resolve) => (wake = resolve))
      }
    },
  }
}

export function nitroSessionHandle(input: {
  sessionId: string
  send: ChannelSend
  /** Ends the channel of the session. */
  close: () => Promise<void>
  /** Runs the commands as this user; else as the root of the image. */
  user?: string
}): SandboxHandle {
  const { sessionId, send } = input
  const handleEnv: Record<string, string> = {}
  const abs = (path: string) =>
    path.startsWith("/") ? path : `${WORKDIR}/${path}`

  const spawn = async (
    command: string,
    options: ProcessOptions & { stdin?: Uint8Array } = {},
    /** `exec`: the caller keeps all the output, so a read releases none. */
    keepsOutput = false,
  ): Promise<SpawnHandle> => {
    const id = newCommandId()
    let settled = false
    // The command ends here at once for an abort of the caller, and at an
    // output limit. The channel then forgets the command and kills it.
    const local = new AbortController()
    const output = outputCount(sessionId, (error) => local.abort(error))
    const read = (bytes: number) => {
      if (!settled && !keepsOutput) output.release(bytes)
    }
    const stdout = textChannel(read)
    const stderr = textChannel(read)
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() }
    let resolvePid: (pid: number) => void = () => undefined
    let rejectPid: (error: unknown) => void = () => undefined
    const started = new Promise<number>((resolve, reject) => {
      resolvePid = resolve
      rejectPid = reject
    })
    const stopped = options.signal
      ? AbortSignal.any([options.signal, local.signal])
      : local.signal
    const kill = async (signal: NodeJS.Signals | number = "SIGTERM") => {
      if (settled) return
      const name =
        typeof signal === "number"
          ? (Object.entries(constants.signals).find(
              ([, n]) => n === signal,
            )?.[0] ?? "SIGKILL")
          : signal
      await send(
        sessionId,
        { id: newCommandId(), type: "signal", target: id, signal: name },
        () => undefined,
      )
    }
    const exited = (async () => {
      let code: number | undefined
      let failure: string | undefined
      try {
        await send(
          sessionId,
          {
            id,
            type: "exec",
            script: `cd ${shellQuote(abs(options.cwd ?? WORKDIR))} || exit 1\n${command}`,
            env: { ...handleEnv, ...options.env },
            ...(input.user ? { user: input.user } : {}),
            ...(options.stdin
              ? { stdin: Buffer.from(options.stdin).toString("base64") }
              : {}),
          },
          (event: ChannelEvent) => {
            if (stopped.aborted) return
            if (event.type === "started") resolvePid(event.pid)
            else if (event.type === "stdout" || event.type === "stderr") {
              const text = decoders[event.type].decode(
                Buffer.from(event.data, "base64"),
                { stream: true },
              )
              if (
                !output.add(Buffer.byteLength(text)) ||
                output.held() > OUTPUT_MAX_BYTES
              )
                local.abort(
                  new Error(
                    "The sandbox command wrote more output than the backend keeps for its caller (64 MiB for a command, 128 MiB for a session), so it was stopped",
                  ),
                )
              else if (text)
                (event.type === "stdout" ? stdout : stderr).push(text)
            } else if (event.type === "exit") code = event.code
            else if (event.type === "error") failure = event.message
          },
          stopped,
        )
        if (stopped.aborted) throw stopped.reason
        if (failure !== undefined)
          throw new Error(`The sandbox command failed: ${failure}`)
        if (code === undefined)
          throw new Error("The sandbox command ended with no exit code")
        return code
      } catch (error) {
        rejectPid(stopped.aborted ? stopped.reason : error)
        throw stopped.aborted ? stopped.reason : error
      } finally {
        output.end()
        settled = true
        stdout.end()
        stderr.end()
      }
    })()
    // `wait` gives the error; this keeps an unread failure from crashing.
    void exited.catch(() => undefined)
    return {
      pid: await started,
      stdout,
      stderr,
      stdin: {
        write: () =>
          Promise.reject(new Error("Nitro sandbox processes have no stdin")),
        end: () => Promise.resolve(),
      },
      wait: () => exited,
      kill,
    }
  }

  const exec = async (
    command: string,
    options: ProcessOptions & { stdin?: Uint8Array } = {},
  ): Promise<ExecResult> => {
    // All the output stays in the text here, so all of it counts in the
    // limits until the command ends.
    const job = await spawn(command, options, true)
    const collect = async (stream: AsyncIterable<string>) => {
      let text = ""
      for await (const chunk of stream) text += chunk
      return text
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(job.stdout),
      collect(job.stderr),
      job.wait(),
    ])
    return { stdout, stderr, exitCode }
  }

  const checked = async (step: string, command: string, stdin?: Uint8Array) => {
    // A file operation names absolute paths: it runs in `/`.
    const result = await exec(command, {
      cwd: "/",
      ...(stdin ? { stdin } : {}),
    })
    if (result.exitCode !== 0)
      throw new Error(`${step} failed: ${result.stderr.trim()}`)
    return result
  }

  const readBytes = async (path: string) =>
    Buffer.from(
      (await checked("read", `base64 < ${shellQuote(abs(path))}`)).stdout,
      "base64",
    )

  const processApi = { exec, spawn }
  return {
    id: sessionId,
    provider: "nitro",
    workspaceRoot: WORKDIR,
    capabilities: NITRO_CAPS,
    process: processApi,
    git: createExecBackedGit(processApi, WORKDIR),
    fs: {
      read: async (path) => (await readBytes(path)).toString("utf8"),
      readBytes: async (path) => new Uint8Array(await readBytes(path)),
      write: async (path, data) => {
        const target = abs(path)
        await checked(
          "write",
          `mkdir -p ${shellQuote(target.replace(/\/[^/]*$/, "") || "/")} && cat > ${shellQuote(target)}`,
          typeof data === "string" ? Buffer.from(data) : data,
        )
      },
      list: async (path) =>
        (await checked("list", `ls -1Ap ${shellQuote(abs(path))}`)).stdout
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((entry) => {
            const dir = entry.endsWith("/")
            const name = dir ? entry.slice(0, -1) : entry
            return {
              name,
              path: `${path.replace(/\/$/, "")}/${name}`,
              type: dir ? ("dir" as const) : ("file" as const),
            }
          }),
      mkdir: async (path) => {
        await checked("mkdir", `mkdir -p ${shellQuote(abs(path))}`)
      },
      remove: async (path) => {
        await checked("remove", `rm -rf ${shellQuote(abs(path))}`)
      },
      rename: async (from, to) => {
        await checked(
          "rename",
          `mv ${shellQuote(abs(from))} ${shellQuote(abs(to))}`,
        )
      },
      exists: async (path) =>
        (await exec(`test -e ${shellQuote(abs(path))}`, { cwd: "/" }))
          .exitCode === 0,
    },
    env: {
      set: async (vars) => {
        Object.assign(handleEnv, vars)
      },
    },
    ports: {
      connect: async (port) => ({
        url: await portBridgeUrl({ sessionId, port, send }),
      }),
    },
    destroy: input.close,
  }
}

/** Headers of the framing of one answer, which the bridge makes itself. */
const FRAMING_HEADERS = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

/** One port of one session behind the loopback bridge. */
type BridgeRoute = {
  sessionId: string
  port: number
  send: ChannelSend
  usedAt: number
}

/** Routes that nobody used for this long are removed. */
const BRIDGE_ROUTE_IDLE_MS = 8 * 60 * 60_000

const bridgeRoutes = new Map<string, BridgeRoute>()
let bridge: Promise<Server> | undefined

/**
 * The URL of a sandbox port: `http://127.0.0.1:<bridge>/<token>`. The
 * bridge is one loopback server for this process; the random token in the
 * path picks the session and the port. The OpenCode client appends its
 * paths.
 */
async function portBridgeUrl(
  route: Omit<BridgeRoute, "usedAt">,
): Promise<string> {
  bridge ??= new Promise<Server>((resolve, reject) => {
    const server = createServer((request, response) => {
      void forward(request, response)
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.unref()
      resolve(server)
    })
  }).catch((error: unknown) => {
    bridge = undefined
    throw error
  })
  const server = await bridge
  const now = Date.now()
  for (const [token, entry] of bridgeRoutes)
    if (now - entry.usedAt > BRIDGE_ROUTE_IDLE_MS) bridgeRoutes.delete(token)
  const token = randomBytes(24).toString("hex")
  bridgeRoutes.set(token, { ...route, usedAt: now })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}`
}

/** Send one HTTP request through the channel and stream its answer back. */
async function forward(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://bridge")
  const [, token = "", ...rest] = url.pathname.split("/")
  const route = bridgeRoutes.get(token)
  if (!route) {
    response.writeHead(404).end()
    return
  }
  route.usedAt = Date.now()
  const aborted = new AbortController()
  let ended = false
  response.on("close", () => {
    if (!ended) aborted.abort()
  })
  response.on("error", (error) =>
    log.warn({
      step: "nitro-port-bridge",
      message: `The port bridge could not answer its client: ${error.message}`,
    }),
  )
  let failure: string | undefined
  const stopWith = (reason: string) => {
    if (ended) return
    failure = reason
    ended = true
    aborted.abort()
  }
  const output = outputCount(route.sessionId, (error) =>
    stopWith(error.message),
  )
  try {
    // A request body above the limit of a channel command is refused, and
    // the bridge keeps none of it. The rest is read and dropped, so the
    // client gets the 413.
    const body = await new Promise<Buffer | undefined>((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      request.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > 16 * 1024 * 1024) chunks.length = 0
        else chunks.push(chunk)
      })
      request.on("end", () =>
        resolve(size > 16 * 1024 * 1024 ? undefined : Buffer.concat(chunks)),
      )
      request.on("error", reject)
    })
    if (!body) {
      response.writeHead(413).end()
      return
    }
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers))
      if (typeof value === "string") headers[name] = value
    // A compressed answer could expand without a limit in the client.
    headers["accept-encoding"] = "identity"
    /**
     * The OpenCode client keeps an answer, and the parts of the events of
     * its subscription of a turn, in memory. So each answer has the output
     * limit, and it counts in the limit of its session. An event
     * subscription has only the limit of the session: the request decides
     * that, never a header from the sandbox.
     */
    const subscription =
      request.method === "GET" &&
      ["/event", "/global/event", "/api/event"].includes(`/${rest.join("/")}`)
    await route
      .send(
        route.sessionId,
        {
          id: newCommandId(),
          type: "http",
          port: route.port,
          method: request.method ?? "GET",
          path: `/${rest.join("/")}${url.search}`,
          headers,
          ...(body.byteLength > 0 ? { body: body.toString("base64") } : {}),
        },
        (event) => {
          if (ended) return
          if (event.type === "head") {
            // One value for each name, and none for the framing of the
            // answer: the bridge makes its own.
            const answerHeaders: Record<string, string> = {}
            let duplicate = false
            for (const [name, value] of Object.entries(event.headers)) {
              const key = name.toLowerCase()
              if (key in answerHeaders) duplicate = true
              if (!FRAMING_HEADERS.has(key)) answerHeaders[key] = value
            }
            const encoding = answerHeaders["content-encoding"]
            // The OpenCode client follows a redirect, and a redirect could
            // send it, and the prompt in its body, outside the vault: none
            // passes.
            if (event.status >= 300 && event.status < 400)
              stopWith("The sandbox port answered with a redirect")
            else if (duplicate)
              stopWith("The sandbox port answered with a header two times")
            else if (encoding !== undefined && encoding !== "identity")
              stopWith("The sandbox port answered with a compressed body")
            else
              try {
                // The client gets the head at once, also of a quiet stream.
                response.writeHead(event.status, answerHeaders).flushHeaders()
              } catch {
                stopWith(
                  "The sandbox port answered with a header that is not valid",
                )
              }
          } else if (event.type === "body") {
            const data = Buffer.from(event.data, "base64")
            if (
              !output.add(data.length) ||
              (!subscription && output.held() > OUTPUT_MAX_BYTES)
            )
              stopWith("The sandbox port answer is above its limit")
            else if (!ended) {
              response.write(data)
              // A client that does not read: the sandbox cannot fill memory.
              if (response.writableLength > OUTPUT_MAX_BYTES)
                stopWith(
                  "The client of the sandbox port does not read its answer",
                )
            }
          } else if (event.type === "error") {
            failure = event.message
            ended = true
          } else if (event.type === "end") {
            ended = true
            response.end()
          }
        },
        aborted.signal,
      )
      .catch((error: unknown) => {
        if (failure === undefined) throw error
      })
    if (failure !== undefined)
      throw new Error(`The sandbox port did not answer: ${failure}`)
  } catch (error) {
    if (aborted.signal.aborted && failure === undefined) return
    if (!response.headersSent)
      response
        .writeHead(502, { "content-type": "text/plain" })
        .end(String(error))
    else response.destroy(error instanceof Error ? error : undefined)
  } finally {
    output.end()
  }
}
