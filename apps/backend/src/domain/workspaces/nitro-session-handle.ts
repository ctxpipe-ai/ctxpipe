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
 * The most output of a command that the backend keeps: the output that a
 * reader did not take yet, all the output of an `exec`, and the body of an
 * answer of a sandbox port. The sandbox decides how much it writes, so the
 * backend stops a command above it, with no help from the sandbox.
 */
const OUTPUT_MAX_CHARS = 64 * 1024 * 1024

const outputLimitError = () =>
  new Error(
    "The sandbox command wrote more output than the backend keeps (64 MiB), so it was stopped",
  )

const newCommandId = () => randomBytes(16).toString("hex")

/** POSIX single-quote escape for `sh -c`. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * An async iterable that a producer pushes text into. `push` keeps no text
 * and gives false when the text that no reader took would be above
 * {@link OUTPUT_MAX_CHARS}.
 */
function textChannel() {
  const queued: string[] = []
  let unread = 0
  let ended = false
  let wake: (() => void) | undefined
  const notify = () => {
    wake?.()
    wake = undefined
  }
  return {
    push(text: string) {
      if (unread + text.length > OUTPUT_MAX_CHARS) return false
      queued.push(text)
      unread += text.length
      notify()
      return true
    },
    end() {
      ended = true
      notify()
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queued.shift()
        if (next !== undefined) {
          unread -= next.length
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
  ): Promise<SpawnHandle> => {
    const id = newCommandId()
    const stdout = textChannel()
    const stderr = textChannel()
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() }
    let resolvePid: (pid: number) => void = () => undefined
    let rejectPid: (error: unknown) => void = () => undefined
    const started = new Promise<number>((resolve, reject) => {
      resolvePid = resolve
      rejectPid = reject
    })
    let settled = false
    // The command ends here at once for an abort of the caller, and at the
    // output limit. The channel then forgets the command and kills it.
    const local = new AbortController()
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
                text &&
                !(event.type === "stdout" ? stdout : stderr).push(text)
              )
                local.abort(outputLimitError())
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
    const stop = new AbortController()
    const job = await spawn(command, {
      ...options,
      signal: options.signal
        ? AbortSignal.any([options.signal, stop.signal])
        : stop.signal,
    })
    let total = 0
    const collect = async (stream: AsyncIterable<string>) => {
      let text = ""
      for await (const chunk of stream) {
        total += chunk.length
        if (total > OUTPUT_MAX_CHARS) {
          const error = outputLimitError()
          stop.abort(error)
          throw error
        }
        text += chunk
      }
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
    /** An event stream: the limit is for each event, else for the answer. */
    let eventStream = false
    /** The bytes of the answer, or of its open event. */
    let answered = 0
    /** The last byte of the body before, for an event end across chunks. */
    let tail = Buffer.alloc(0)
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
          // The OpenCode client follows a redirect, and a redirect could send
          // it, and the prompt in its body, outside the vault: none passes.
          const stopWith = (reason: string) => {
            failure = reason
            ended = true
            aborted.abort()
          }
          if (event.type === "head") {
            const encoding = Object.entries(event.headers).find(
              ([name]) => name.toLowerCase() === "content-encoding",
            )?.[1]
            if (event.status >= 300 && event.status < 400)
              stopWith("The sandbox port answered with a redirect")
            else if (encoding !== undefined && encoding !== "identity")
              stopWith("The sandbox port answered with a compressed body")
            else {
              eventStream = Object.entries(event.headers).some(
                ([name, value]) =>
                  name.toLowerCase() === "content-type" &&
                  value.startsWith("text/event-stream"),
              )
              // The client gets the head at once, also of a quiet stream.
              response.writeHead(event.status, event.headers).flushHeaders()
            }
          } else if (event.type === "body") {
            const data = Buffer.from(event.data, "base64")
            // The client keeps a whole answer, or a whole event of an event
            // stream, in memory: each has the output limit.
            const joined = Buffer.concat([tail, data])
            const eventEnd = eventStream ? joined.lastIndexOf("\n\n") : -1
            answered =
              eventEnd >= 0
                ? joined.length - eventEnd - 2
                : answered + data.length
            if (data.length > 0) tail = data.subarray(-1)
            if (answered > OUTPUT_MAX_CHARS)
              stopWith("The sandbox port answer is above 64 MiB")
            else {
              response.write(data)
              // A client that does not read: the sandbox cannot fill memory.
              if (response.writableLength > OUTPUT_MAX_CHARS)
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
  }
}
