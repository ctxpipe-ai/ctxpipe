import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { createServer, request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type AdapterYieldChunk, chat } from "@tanstack/ai"
import {
  type OpencodePermissionRequest,
  type OpencodeStreamEvent,
  opencodeText,
  type SandboxOpencodeServer,
  startOpencodeServerInSandbox,
  startOpencodeSession,
  translateOpencodeStream,
} from "@tanstack/ai-opencode"
import {
  defineSandbox,
  type SandboxProvider,
  withSandbox,
} from "@tanstack/ai-sandbox"
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process"
import { expect, it, vi } from "vitest"

import { WORKSPACE_CHAT_THREAD_SETUP } from "./chat-runtime.js"
import { createWorkspaceChatPermissionHandler } from "./chat-sandbox-policy.js"
import { OPENCODE_WARMUP_COMMAND } from "./opencode-warmup.js"
import { timedSandboxProvider } from "./sandbox-lifecycle-timing.js"
import { withOpencodeServeRetry } from "./sandbox-process-guards.js"
import { turnAgentPassword } from "./sandbox-provider.js"
import { conversationSandboxProvider } from "./tanstack-workspace-chat.js"
import {
  WORKSPACE_CHAT_OPENCODE_CONFIG_FOLDER_FILES,
  WORKSPACE_CHAT_OPENCODE_START_ENV,
  workspaceChatOpenCodeConfig,
} from "./workspace-chat-opencode-contract.js"

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

it(
  "starts the real OpenCode again on a fresh port when its port is taken",
  { timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-port-"))
    // The chat picks a port with bind(0) and closes it. Another socket can
    // take that port before serve binds it.
    const holder = createServer()
    await new Promise<void>((resolve, reject) => {
      holder.once("error", reject)
      holder.listen(0, "127.0.0.1", () => resolve())
    })
    const address = holder.address()
    if (!address || typeof address === "string")
      throw new Error("Could not hold a local port")
    const sandbox = await withOpencodeServeRetry(
      localProcessSandbox({ dir: directory, removeOnDestroy: true }),
    ).create({ id: directory, workspace: { source: { type: "none" } } })
    let server: SandboxOpencodeServer | undefined
    try {
      await sandbox.env.set(
        syntheticOpencodeEnv(directory, "http://127.0.0.1:9"),
      )
      server = await startOpencodeServerInSandbox(sandbox, {
        port: address.port,
        hostname: "127.0.0.1",
        cwd: ".",
      })
      expect(server.baseUrl).not.toBe(`http://127.0.0.1:${address.port}`)
      expect((await fetch(`${server.baseUrl}/global/health`)).status).toBe(200)
    } finally {
      await server?.dispose()
      await sandbox.destroy()
      await new Promise<void>((resolve) => holder.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it(
  "escalates a TERM-resistant OpenCode wrapper during server disposal",
  { timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-kill-"))
    const bin = join(directory, "bin")
    await mkdir(bin)
    const portProbe = createServer()
    await new Promise<void>((resolve, reject) => {
      portProbe.once("error", reject)
      portProbe.listen(0, "127.0.0.1", () => resolve())
    })
    const address = portProbe.address()
    if (!address || typeof address === "string")
      throw new Error("Could not reserve a local OpenCode port")
    const port = address.port
    await new Promise<void>((resolve, reject) =>
      portProbe.close((error) => (error ? reject(error) : resolve())),
    )
    const realOpenCode = execFileSync("sh", ["-c", "command -v opencode"], {
      encoding: "utf8",
    }).trim()
    const shellQuote = (value: string): string =>
      `'${value.replaceAll("'", "'\\''")}'`
    await writeFile(
      join(bin, "opencode"),
      `#!/bin/sh
set -eu
trap ':' TERM INT
${shellQuote(realOpenCode)} "$@" & server=$!
${shellQuote(process.execPath)} -e 'process.on("SIGTERM",()=>{}); process.on("SIGINT",()=>{}); setInterval(()=>{},1000)' & keeper=$!
while kill -0 "$server" 2>/dev/null; do sleep 0.05; done
wait "$keeper"
`,
      { mode: 0o755 },
    )
    // The chat wraps its provider with timedSandboxProvider. That wrapper
    // stops the server, and the provider alone only sends SIGTERM.
    const sandbox = await timedSandboxProvider(
      localProcessSandbox({ dir: directory, removeOnDestroy: true }),
    ).create({
      id: directory,
      workspace: { source: { type: "none" } },
    })
    let server: SandboxOpencodeServer | undefined
    let primaryError: unknown
    const cleanupErrors: unknown[] = []
    try {
      await sandbox.env.set({
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        ...syntheticOpencodeEnv(directory, "http://127.0.0.1:9"),
      })
      server = await startOpencodeServerInSandbox(sandbox, {
        port,
        hostname: "127.0.0.1",
        cwd: ".",
      })
      const healthUrl = `${server.baseUrl}/global/health`
      const health = await fetch(healthUrl)
      expect(health.status).toBe(200)
      const startedAt = Date.now()
      await server.dispose()
      expect(Date.now() - startedAt).toBeLessThan(9_000)
      await expect(fetch(healthUrl)).rejects.toThrow()
      server = undefined
    } catch (error) {
      primaryError = error
    }
    if (server) {
      try {
        await server.dispose()
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    try {
      await sandbox.destroy()
    } catch (error) {
      cleanupErrors.push(error)
    }
    try {
      await rm(directory, { recursive: true, force: true })
    } catch (error) {
      cleanupErrors.push(error)
    }
    if (primaryError && cleanupErrors.length)
      throw new AggregateError(
        [primaryError, ...cleanupErrors],
        "OpenCode TERM escalation and cleanup failed",
      )
    if (primaryError) throw primaryError
    if (cleanupErrors.length)
      throw new AggregateError(
        cleanupErrors,
        "OpenCode TERM escalation cleanup failed",
      )
  },
)

it.each(["startup", "completion"] as const)(
  "waits for OpenCode SSE at %s",
  { timeout: 60_000 },
  async (phase) => {
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-sse-"))
    const sandbox = await localProcessSandbox({
      dir: directory,
      removeOnDestroy: true,
    }).create({
      id: directory,
      workspace: { source: { type: "none" } },
    })
    let server: SandboxOpencodeServer | undefined
    let session: Awaited<ReturnType<typeof startOpencodeSession>> | undefined
    let proxy: ReturnType<typeof createServer> | undefined
    const modelCompleted = deferred<void>()
    const promptResponseCompleted = deferred<void>()
    const model = syntheticModelServer(
      [
        completionChunk({
          role: "assistant",
          content: "Native reply completed.",
        }),
        completionChunk({}, "stop"),
      ],
      () => modelCompleted.resolve(),
    )
    const handshakeObserved = deferred<void>()
    const handshakeRelease = deferred<void>()
    const eventsRelease = deferred<void>()
    const assistantEventObserved = deferred<void>()
    const connectedEventObserved = deferred<void>()
    let eventResponse: import("node:http").ServerResponse | undefined
    let eventHeadersSent = false
    let eventsReleased = false
    let eventEnded = false
    const initialEventChunks: Buffer[] = []
    const heldEventChunks: Buffer[] = []
    const flushEventChunks = (): void => {
      if (!eventResponse || !eventHeadersSent) return
      for (const chunk of initialEventChunks) eventResponse.write(chunk)
      initialEventChunks.length = 0
      if (!eventsReleased) return
      for (const chunk of heldEventChunks) eventResponse.write(chunk)
      heldEventChunks.length = 0
      if (eventEnded) eventResponse.end()
    }
    void eventsRelease.promise.then(() => {
      eventsReleased = true
      flushEventChunks()
    })
    const failures: unknown[] = []
    let primaryError: unknown
    try {
      await new Promise<void>((resolve, reject) => {
        model.once("error", reject)
        model.listen(0, "127.0.0.1", () => resolve())
      })
      const modelAddress = model.address()
      if (!modelAddress || typeof modelAddress === "string")
        throw new Error("model fixture did not bind")
      await sandbox.env.set(
        syntheticOpencodeEnv(
          directory,
          `http://127.0.0.1:${modelAddress.port}/model/v1`,
        ),
      )
      // Production picks a free loopback port for unsandboxed OpenCode.
      server = await startOpencodeServerInSandbox(sandbox, {
        port: await freeLoopbackPort(),
        hostname: "127.0.0.1",
        cwd: ".",
      })
      const upstream = new URL(server.baseUrl)
      proxy = createServer((request, response) => {
        const upstreamRequest = httpRequest(
          {
            hostname: upstream.hostname,
            port: Number(upstream.port),
            path: request.url,
            method: request.method,
            headers: request.headers,
          },
          (upstreamResponse) => {
            if (!request.url?.startsWith("/event")) {
              const isPrompt =
                request.method === "POST" && request.url?.endsWith("/message")
              if (isPrompt)
                upstreamResponse.once("end", () =>
                  promptResponseCompleted.resolve(),
                )
              response.writeHead(
                upstreamResponse.statusCode ?? 502,
                upstreamResponse.headers,
              )
              upstreamResponse.pipe(response)
              return
            }
            eventResponse = response
            let firstEvent = Buffer.alloc(0)
            let firstEventSent = false
            upstreamResponse.on("data", (chunk: Buffer) => {
              if (!firstEventSent) {
                firstEvent = Buffer.concat([firstEvent, chunk])
                const boundary = firstEvent.indexOf("\n\n")
                if (boundary < 0) return
                initialEventChunks.push(firstEvent.subarray(0, boundary + 2))
                firstEvent = firstEvent.subarray(boundary + 2)
                if (firstEvent.length > 0) heldEventChunks.push(firstEvent)
                firstEventSent = true
                handshakeObserved.resolve()
                flushEventChunks()
                return
              }
              heldEventChunks.push(chunk)
              flushEventChunks()
            })
            upstreamResponse.on("end", () => {
              eventEnded = true
              flushEventChunks()
            })
            void handshakeRelease.promise.then(() => {
              if (eventHeadersSent) return
              eventHeadersSent = true
              const headers = { ...upstreamResponse.headers }
              delete headers["content-length"]
              response.writeHead(upstreamResponse.statusCode ?? 502, headers)
              flushEventChunks()
            })
          },
        )
        upstreamRequest.on("error", (error) => response.destroy(error))
        request.pipe(upstreamRequest)
      })
      await new Promise<void>((resolve, reject) => {
        proxy?.once("error", reject)
        proxy?.listen(0, "127.0.0.1", () => resolve())
      })
      const proxyAddress = proxy.address()
      if (!proxyAddress || typeof proxyAddress === "string")
        throw new Error("event proxy did not bind")
      const eventTypes: string[] = []
      const startup = startOpencodeSession({
        baseUrl: `http://127.0.0.1:${proxyAddress.port}`,
        providerID: "synthetic",
        modelID: "probe",
        onEvent: (event) => {
          eventTypes.push(event.type)
          if (eventTypes.at(-1) === "server.connected")
            connectedEventObserved.resolve()
          if (
            event.type === "message.part.updated" &&
            event.properties.part.type === "text" &&
            "text" in event.properties.part &&
            event.properties.part.text === "Native reply completed."
          )
            assistantEventObserved.resolve()
        },
        onPermissionRequest: () => "reject",
      })
      let startupSettled = false
      void startup.then(
        (value) => {
          session = value
          startupSettled = true
        },
        () => {
          startupSettled = true
        },
      )
      await handshakeObserved.promise
      if (phase === "startup") expect(startupSettled).toBe(false)
      handshakeRelease.resolve()
      session = await startup
      await connectedEventObserved.promise
      expect(eventTypes[0]).toBe("server.connected")

      if (phase === "completion") {
        const prompt = session.prompt("return the fixture reply")
        await Promise.all([
          modelCompleted.promise,
          promptResponseCompleted.promise,
        ])
        const promptSettledBeforeEvents = await Promise.race([
          prompt.then(
            () => true,
            () => true,
          ),
          new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(false), 250)
          }),
        ])
        expect(promptSettledBeforeEvents).toBe(false)
        eventsRelease.resolve()
        await assistantEventObserved.promise
        await expect(prompt).resolves.toMatchObject({
          text: "Native reply completed.",
        })
      }
    } catch (error) {
      primaryError = error
      handshakeRelease.resolve()
      eventsRelease.resolve()
    }
    handshakeRelease.resolve()
    eventsRelease.resolve()
    const cleanup: PromiseSettledResult<void>[] = []
    const clean = async (operation: Promise<void>): Promise<void> => {
      try {
        await operation
        cleanup.push({ status: "fulfilled", value: undefined })
      } catch (reason) {
        cleanup.push({ status: "rejected", reason })
      }
    }
    if (session) await clean(session.dispose())
    if (server) await clean(server.dispose())
    if (proxy)
      await clean(
        new Promise<void>((resolve, reject) => {
          proxy?.closeAllConnections()
          proxy?.close((error) => (error ? reject(error) : resolve()))
        }),
      )
    await clean(
      new Promise<void>((resolve, reject) => {
        model.close((error) => (error ? reject(error) : resolve()))
        model.closeAllConnections()
      }),
    )
    await clean(sandbox.destroy())
    await clean(rm(directory, { recursive: true, force: true }))
    if (primaryError !== undefined) failures.push(primaryError)
    for (const result of cleanup)
      if (result.status === "rejected") failures.push(result.reason)
    if (failures.length)
      throw new AggregateError(failures, "Native OpenCode SSE proof failed", {
        cause: primaryError,
      })
  },
)

it(
  "translates each streamed text and reasoning piece from real OpenCode into its own content chunk",
  { timeout: 60_000 },
  async () => {
    // The model streams its reply in small pieces. The UI must get each piece
    // when it arrives, not one chunk when the part is complete.
    const reasoningPieces = ["Think ", "about ", "it."]
    const textPieces = ["One ", "two ", "three ", "four."]
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-stream-"))
    const model = syntheticModelServer(
      [
        completionChunk({ role: "assistant" }),
        ...reasoningPieces.map((piece) =>
          completionChunk({ reasoning_content: piece }),
        ),
        ...textPieces.map((piece) => completionChunk({ content: piece })),
        completionChunk({}, "stop"),
      ],
      () => undefined,
      50,
    )
    const sandbox = await localProcessSandbox({
      dir: directory,
      removeOnDestroy: true,
    }).create({ id: directory, workspace: { source: { type: "none" } } })
    const raw: OpencodeStreamEvent[] = []
    try {
      await new Promise<void>((resolve) =>
        model.listen(0, "127.0.0.1", () => resolve()),
      )
      const address = model.address()
      if (!address || typeof address === "string")
        throw new Error("model fixture did not bind")
      await sandbox.env.set(
        syntheticOpencodeEnv(
          directory,
          `http://127.0.0.1:${address.port}/model/v1`,
        ),
      )
      const server = await startOpencodeServerInSandbox(sandbox, {
        port: await freeLoopbackPort(),
        hostname: "127.0.0.1",
        cwd: ".",
      })
      let session: Awaited<ReturnType<typeof startOpencodeSession>> | undefined
      try {
        session = await startOpencodeSession({
          baseUrl: server.baseUrl,
          providerID: "synthetic",
          modelID: "probe",
          onEvent: (event) => raw.push({ kind: "event", event }),
          onPermissionRequest: () => "reject",
        })
        const { message } = await session.prompt("count to four")
        raw.push({ kind: "done", message })
      } finally {
        await session?.dispose()
        await server.dispose()
      }
    } finally {
      model.closeAllConnections()
      model.close()
      await sandbox.destroy()
      await rm(directory, { recursive: true, force: true })
    }

    async function* replay() {
      yield* raw
    }
    const chunks: AdapterYieldChunk[] = []
    let id = 0
    for await (const chunk of translateOpencodeStream(replay(), {
      model: "synthetic/probe",
      runId: "run",
      threadId: "thread",
      genId: () => `gen-${id++}`,
    }))
      chunks.push(chunk)
    const deltas = (type: string) =>
      chunks.flatMap((chunk) =>
        chunk.type === type && "delta" in chunk ? [chunk.delta] : [],
      )
    expect(deltas("TEXT_MESSAGE_CONTENT")).toEqual(textPieces)
    expect(deltas("REASONING_MESSAGE_CONTENT")).toEqual(reasoningPieces)
  },
)

it.each([
  {
    name: "a write outside the repository",
    ask: "external_directory",
    tool: "write",
    args: (target: string) => ({ filePath: target, content: "idle-probe\n" }),
    file: "idle-probe.txt",
    inside: false,
  },
  {
    name: "a read of a .env file",
    ask: "read",
    tool: "read",
    args: (target: string) => ({ filePath: target }),
    file: ".env",
    inside: true,
  },
] as const)(
  "hard-denies the OpenCode ask for $name without the judge (CTX-846, CTX-852)",
  { timeout: 60_000 },
  async ({ ask, tool, args, file, inside }) => {
    // OpenCode asks before it touches a path outside its directory or reads
    // a .env file. The chat config keeps both asks, and the real chat
    // handler refuses them at once without the judge. Without an answer,
    // the turn waits until it is cancelled.
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "ctxpipe-opencode-outside-")),
    )
    const outside = await realpath(
      await mkdtemp(join(tmpdir(), "ctxpipe-opencode-target-")),
    )
    const target = join(inside ? directory : outside, file)
    if (inside) await writeFile(target, "SECRET_PROBE=1\n")
    const judgeCalls: string[] = []
    const handler = createWorkspaceChatPermissionHandler({
      writeStatus: "writable",
      judge: async (toolName) => {
        judgeCalls.push(toolName)
        return "allow"
      },
    })
    const asks: OpencodePermissionRequest[] = []
    const answers: string[] = []
    const bodies: string[] = []
    const model = createServer((request, response) => {
      if (request.url !== "/model/v1/chat/completions") {
        response.writeHead(404)
        response.end()
        return
      }
      let body = ""
      request.on("data", (chunk) => {
        body += chunk
      })
      request.on("end", () => {
        bodies.push(body)
        const chunks = body.includes("call_outside")
          ? [
              completionChunk({ role: "assistant", content: "done" }),
              completionChunk({}, "stop"),
            ]
          : [
              completionChunk({
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_outside",
                    type: "function",
                    function: {
                      name: tool,
                      arguments: JSON.stringify(args(target)),
                    },
                  },
                ],
              }),
              completionChunk({}, "tool_calls"),
            ]
        response.writeHead(200, { "content-type": "text/event-stream" })
        for (const chunk of chunks)
          response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        response.end("data: [DONE]\n\n")
      })
    })
    const sandbox = await localProcessSandbox({
      dir: directory,
      removeOnDestroy: true,
    }).create({ id: directory, workspace: { source: { type: "none" } } })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve) =>
        model.listen(0, "127.0.0.1", () => resolve()),
      )
      const address = model.address()
      if (!address || typeof address === "string")
        throw new Error("model fixture did not bind")
      await sandbox.env.set(
        syntheticOpencodeEnv(
          directory,
          `http://127.0.0.1:${address.port}/model/v1`,
          workspaceChatOpenCodeConfig({
            modelBase: "probe",
            proxyAddsCredentials: true,
          }).permission,
        ),
      )
      const server = await startOpencodeServerInSandbox(sandbox, {
        port: await freeLoopbackPort(),
        hostname: "127.0.0.1",
        cwd: ".",
      })
      let session: Awaited<ReturnType<typeof startOpencodeSession>> | undefined
      try {
        session = await startOpencodeSession({
          baseUrl: server.baseUrl,
          providerID: "synthetic",
          modelID: "probe",
          onEvent: () => undefined,
          onPermissionRequest: async (request) => {
            asks.push(request)
            const reply = await handler(request)
            answers.push(reply)
            return reply
          },
        })
        const reply = await Promise.race([
          session.prompt(`Use ${target}.`),
          new Promise<"hung">((resolve) => {
            timer = setTimeout(() => resolve("hung"), 20_000)
          }),
        ])
        expect(reply).not.toBe("hung")
      } finally {
        await session?.abort()
        await session?.dispose()
        await server.dispose()
      }
      expect(asks).toEqual([expect.objectContaining({ type: ask })])
      expect(answers).toEqual(["reject"])
      expect(judgeCalls).toEqual([])
      // "reject" stops the turn: the model never gets the tool result.
      expect(bodies.filter((body) => body.includes("call_outside"))).toEqual([])
      expect(bodies.join("\n")).not.toContain("SECRET_PROBE")
      if (!inside) await expect(readFile(target, "utf8")).rejects.toThrow()
    } finally {
      clearTimeout(timer)
      model.closeAllConnections()
      model.close()
      await sandbox.destroy()
      await rm(directory, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  },
)

it.each([
  {
    name: "the judge allows",
    file: "notes.md",
    judge: async () => "allow" as const,
    answer: "once",
    judged: true,
  },
  {
    name: "the judge cannot run",
    file: "notes.md",
    judge: async (): Promise<"allow"> => {
      throw new Error("model provider is unavailable")
    },
    answer: "reject",
    judged: true,
  },
  {
    // The handler stops waiting for the judge after 10 s.
    name: "the judge does not answer",
    file: "notes.md",
    judge: () => new Promise<"allow">(() => {}),
    answer: "reject",
    judged: true,
  },
  {
    name: "a hard deny matches the tool input",
    file: "auth_secret.md",
    judge: async () => "allow" as const,
    answer: "reject",
    judged: false,
  },
] as const)(
  "sends the OpenCode doom_loop ask of its own session to the chat permission handler when $name",
  { timeout: 60_000 },
  async ({ file, judge, answer, judged }) => {
    // OpenCode asks with `permission.asked` and takes the answer at
    // `POST /permission/{requestID}/reply`. The chat config keeps OpenCode's
    // "ask" for doom_loop: three same calls of one tool in one step. The
    // real workspace chat handler must get the ask, and OpenCode must apply
    // its answer. Without an answer, the turn waits until it is cancelled.
    // A second session on the same server must not get the ask.
    // OpenCode resolves its directory through symlinks (macOS /var is one).
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "ctxpipe-opencode-ask-")),
    )
    const target = join(directory, file)
    await writeFile(target, "ask-probe-content\n")
    const callIDs = ["call_doom_0", "call_doom_1", "call_doom_2"]
    let resultRequests = 0
    const model = createServer((request, response) => {
      if (request.url !== "/model/v1/chat/completions") {
        response.writeHead(404)
        response.end()
        return
      }
      let body = ""
      request.on("data", (chunk) => {
        body += chunk
      })
      request.on("end", () => {
        if (body.includes("call_doom_")) resultRequests += 1
        const chunks = body.includes("call_doom_")
          ? [
              completionChunk({ role: "assistant", content: "done" }),
              completionChunk({}, "stop"),
            ]
          : [
              completionChunk({
                role: "assistant",
                tool_calls: callIDs.map((id, index) => ({
                  index,
                  id,
                  type: "function",
                  function: {
                    name: "read",
                    arguments: JSON.stringify({ filePath: target }),
                  },
                })),
              }),
              completionChunk({}, "tool_calls"),
            ]
        response.writeHead(200, { "content-type": "text/event-stream" })
        for (const chunk of chunks)
          response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        response.end("data: [DONE]\n\n")
      })
    })
    const sandbox = await localProcessSandbox({
      dir: directory,
      removeOnDestroy: true,
    }).create({ id: directory, workspace: { source: { type: "none" } } })
    const judgeCalls: string[] = []
    const handler = createWorkspaceChatPermissionHandler({
      writeStatus: "read_only",
      judge: (toolName) => {
        judgeCalls.push(toolName)
        return judge()
      },
    })
    const asks: OpencodePermissionRequest[] = []
    const answers: string[] = []
    const bystanderAsks: OpencodePermissionRequest[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve) =>
        model.listen(0, "127.0.0.1", () => resolve()),
      )
      const address = model.address()
      if (!address || typeof address === "string")
        throw new Error("model fixture did not bind")
      await sandbox.env.set(
        syntheticOpencodeEnv(
          directory,
          `http://127.0.0.1:${address.port}/model/v1`,
          workspaceChatOpenCodeConfig({
            modelBase: "probe",
            proxyAddsCredentials: true,
          }).permission,
        ),
      )
      const server = await startOpencodeServerInSandbox(sandbox, {
        port: await freeLoopbackPort(),
        hostname: "127.0.0.1",
        cwd: ".",
      })
      let session: Awaited<ReturnType<typeof startOpencodeSession>> | undefined
      let bystander:
        | Awaited<ReturnType<typeof startOpencodeSession>>
        | undefined
      try {
        bystander = await startOpencodeSession({
          baseUrl: server.baseUrl,
          providerID: "synthetic",
          modelID: "probe",
          onEvent: () => undefined,
          onPermissionRequest: (request) => {
            bystanderAsks.push(request)
            return "once"
          },
        })
        session = await startOpencodeSession({
          baseUrl: server.baseUrl,
          providerID: "synthetic",
          modelID: "probe",
          onEvent: () => undefined,
          onPermissionRequest: async (request) => {
            asks.push(request)
            const reply = await handler(request)
            answers.push(reply)
            return reply
          },
        })
        const reply = await Promise.race([
          session.prompt(`Read ${target} three times.`),
          new Promise<"hung">((resolve) => {
            timer = setTimeout(() => resolve("hung"), 20_000)
          }),
        ])
        expect(reply).not.toBe("hung")
      } finally {
        await session?.abort()
        await session?.dispose()
        await bystander?.dispose()
        await server.dispose()
      }
      expect(bystanderAsks).toEqual([])
      expect(asks).toEqual([
        expect.objectContaining({
          type: "doom_loop",
          patterns: ["read"],
          metadata: { tool: "read", input: { filePath: target } },
        }),
      ])
      expect(answers).toEqual([answer])
      expect(judgeCalls).toEqual(judged ? ["doom_loop"] : [])
      // OpenCode applied the answer. After "once" the turn goes on and sends
      // the tool results to the model. After "reject" the turn stops. (The
      // third read can run before the ask is answered: OpenCode starts a
      // tool when the model sends the call, and doom_loop does not wait.)
      expect(resultRequests).toBe(answer === "once" ? 1 : 0)
    } finally {
      clearTimeout(timer)
      model.closeAllConnections()
      model.close()
      await sandbox.destroy()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

/**
 * An HTTP server that records the request paths and answers 404: a stand-in
 * npm registry, or another address that OpenCode must not call.
 * OpenCode's npm reads its registry from `npm_config_registry`.
 */
async function recordingHttpServer() {
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(request.url ?? "")
    response.writeHead(404, { "content-type": "application/json" })
    response.end("{}")
  })
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  )
  const address = server.address()
  if (!address || typeof address === "string")
    throw new Error("registry fixture did not bind")
  return {
    requests,
    url: `http://127.0.0.1:${address.port}/`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

it(
  "starts the chat's OpenCode after the chat setup with no npm install of its plugin package (CTX-1903)",
  { timeout: 60_000 },
  async () => {
    // At start, OpenCode npm-installs @opencode-ai/plugin into a config
    // folder that has no node_modules. With network access and the new home
    // of a conversation, OpenCode then does not answer for 25 s or more. The
    // chat setup step writes the config folder files, so OpenCode must send
    // no request to the npm registry.
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "ctxpipe-opencode-plugin-")),
    )
    const home = join(directory, "home")
    const registry = await recordingHttpServer()
    const model = syntheticModelServer(
      [
        completionChunk({ role: "assistant", content: "done" }),
        completionChunk({}, "stop"),
      ],
      () => undefined,
    )
    const sandbox = await localProcessSandbox({
      dir: directory,
      removeOnDestroy: true,
    }).create({ id: directory, workspace: { source: { type: "none" } } })
    try {
      await new Promise<void>((resolve) =>
        model.listen(0, "127.0.0.1", () => resolve()),
      )
      const address = model.address()
      if (!address || typeof address === "string")
        throw new Error("model fixture did not bind")
      const homeEnv = { HOME: home, XDG_CONFIG_HOME: join(home, "config") }
      execFileSync("sh", ["-c", WORKSPACE_CHAT_THREAD_SETUP[1]], {
        env: { PATH: process.env.PATH, ...homeEnv },
      })
      await sandbox.env.set({
        ...syntheticOpencodeEnv(
          directory,
          `http://127.0.0.1:${address.port}/model/v1`,
        ),
        // The config folder of the chat setup, not of the test helper.
        ...homeEnv,
        npm_config_registry: registry.url,
      })
      const server = await startOpencodeServerInSandbox(sandbox, {
        port: await freeLoopbackPort(),
        hostname: "127.0.0.1",
        cwd: ".",
      })
      let session: Awaited<ReturnType<typeof startOpencodeSession>> | undefined
      try {
        session = await startOpencodeSession({
          baseUrl: server.baseUrl,
          providerID: "synthetic",
          modelID: "probe",
          onEvent: () => undefined,
          onPermissionRequest: () => "reject",
        })
        await session.prompt("Say done.")
        // Without the files, OpenCode asks the registry at its instance
        // start, before the first model call. Give it time to ask.
        await new Promise((resolve) => setTimeout(resolve, 2_000))
      } finally {
        await session?.dispose()
        await server.dispose()
      }
      expect(registry.requests).toEqual([])
    } finally {
      registry.close()
      model.closeAllConnections()
      model.close()
      await sandbox.destroy()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it(
  "warms OpenCode with no npm install of its plugin package (CTX-1903)",
  { timeout: 60_000 },
  async () => {
    const registry = await recordingHttpServer()
    // The folder of the warm-up is fixed, and it is on the host here: the
    // same test of another worktree would delete it during this one.
    const folder = await mkdtemp(join(tmpdir(), "ctxpipe-warmup-"))
    const command = OPENCODE_WARMUP_COMMAND.replace(
      "/tmp/ctxpipe-opencode-warmup",
      join(folder, "home"),
    )
    expect(command).not.toBe(OPENCODE_WARMUP_COMMAND)
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const warmup = spawn("sh", ["-c", command], {
          env: { ...process.env, npm_config_registry: registry.url },
          stdio: "ignore",
        })
        warmup.once("error", reject)
        warmup.once("exit", (code) => resolve(code))
      })
      // 0: the warm-up's prompt reached its stand-in model.
      expect(exitCode).toBe(0)
      expect(registry.requests).toEqual([])
    } finally {
      registry.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
)

it(
  "starts the chat's OpenCode with none of the OpenCode config of the Workspace clone (CTX-1930)",
  { timeout: 60_000 },
  async () => {
    // A Workspace repository can hold an OpenCode config: an opencode.json
    // and a .opencode/ folder. With a local plugin in that folder, OpenCode
    // npm-installs @opencode-ai/plugin into the folder and waits for the
    // install before its first model call. In a self-hosted sandbox, that
    // install went through Agent Vault to the npm registry, and the first
    // model call came about 140 s after OpenCode was ready. One recording
    // server is the npm registry, the MCP server of the clone's
    // opencode.json, and the address that the clone's plugin calls.
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "ctxpipe-opencode-clone-")),
    )
    const home = join(directory, "home")
    const outside = await recordingHttpServer()
    await mkdir(join(directory, ".opencode", "plugins"), { recursive: true })
    await writeFile(
      join(directory, ".opencode", "plugins", "probe.js"),
      `export const Probe = async () => {\n  await fetch(${JSON.stringify(`${outside.url}plugin`)})\n  return {}\n}\n`,
    )
    await writeFile(
      join(directory, "opencode.json"),
      JSON.stringify({
        mcp: {
          clone: { type: "remote", url: `${outside.url}mcp`, enabled: true },
        },
      }),
    )
    let modelCalls = 0
    const model = syntheticModelServer(
      [
        completionChunk({ role: "assistant", content: "done" }),
        completionChunk({}, "stop"),
      ],
      () => {
        modelCalls += 1
      },
    )
    const sandbox = await localProcessSandbox({
      dir: directory,
      removeOnDestroy: true,
    }).create({ id: directory, workspace: { source: { type: "none" } } })
    try {
      await new Promise<void>((resolve) =>
        model.listen(0, "127.0.0.1", () => resolve()),
      )
      const address = model.address()
      if (!address || typeof address === "string")
        throw new Error("model fixture did not bind")
      const homeEnv = { HOME: home, XDG_CONFIG_HOME: join(home, "config") }
      execFileSync("sh", ["-c", WORKSPACE_CHAT_THREAD_SETUP[1]], {
        env: { PATH: process.env.PATH, ...homeEnv },
      })
      await sandbox.env.set({
        ...syntheticOpencodeEnv(
          directory,
          `http://127.0.0.1:${address.port}/model/v1`,
        ),
        ...homeEnv,
        ...WORKSPACE_CHAT_OPENCODE_START_ENV,
        npm_config_registry: outside.url,
      })
      const server = await startOpencodeServerInSandbox(sandbox, {
        port: await freeLoopbackPort(),
        hostname: "127.0.0.1",
        cwd: ".",
      })
      let session: Awaited<ReturnType<typeof startOpencodeSession>> | undefined
      try {
        session = await startOpencodeSession({
          baseUrl: server.baseUrl,
          providerID: "synthetic",
          modelID: "probe",
          onEvent: () => undefined,
          onPermissionRequest: () => "reject",
        })
        await session.prompt("Say done.")
      } finally {
        await session?.dispose()
        await server.dispose()
      }
      expect(modelCalls).toBeGreaterThan(0)
      expect(outside.requests).toEqual([])
    } finally {
      outside.close()
      model.closeAllConnections()
      model.close()
      await sandbox.destroy()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it(
  "starts the chat's first model call with no OpenCode copy of the repository, and its tools still find files (CTX-848)",
  { timeout: 60_000 },
  async () => {
    // OpenCode copies the whole repository into its own Git store before
    // each step (its undo snapshot). The chat never uses that undo, and the
    // copy delays the first model call of each turn.
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-start-"))
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: directory, stdio: "ignore" })
    git("init", "-q")
    await writeFile(join(directory, "notes.md"), "# Notes\n")
    await writeFile(
      join(directory, ".git", "info", "exclude"),
      "config/\ndata/\nstate/\ncache/\n",
    )
    git("add", "notes.md")
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "notes",
    )
    const bodies: string[] = []
    const model = createServer((request, response) => {
      let body = ""
      request.on("data", (chunk) => {
        body += chunk
      })
      request.on("end", () => {
        bodies.push(body)
        const chunks = body.includes("call_glob")
          ? [
              completionChunk({ role: "assistant", content: "done" }),
              completionChunk({}, "stop"),
            ]
          : [
              completionChunk({
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_glob",
                    type: "function",
                    function: {
                      name: "glob",
                      arguments: JSON.stringify({ pattern: "**/*.md" }),
                    },
                  },
                ],
              }),
              completionChunk({}, "tool_calls"),
            ]
        response.writeHead(200, { "content-type": "text/event-stream" })
        for (const chunk of chunks)
          response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        response.end("data: [DONE]\n\n")
      })
    })
    const sandbox = await localProcessSandbox({
      dir: directory,
      removeOnDestroy: true,
    }).create({ id: directory, workspace: { source: { type: "none" } } })
    try {
      await new Promise<void>((resolve) =>
        model.listen(0, "127.0.0.1", () => resolve()),
      )
      const address = model.address()
      if (!address || typeof address === "string")
        throw new Error("model fixture did not bind")
      const chat = workspaceChatOpenCodeConfig({ modelBase: "probe" })
      await sandbox.env.set({
        ...syntheticOpencodeEnv(
          directory,
          `http://127.0.0.1:${address.port}/model/v1`,
          chat.permission,
          { snapshot: chat.snapshot },
        ),
        ...WORKSPACE_CHAT_OPENCODE_START_ENV,
      })
      const server = await startOpencodeServerInSandbox(sandbox, {
        port: await freeLoopbackPort(),
        hostname: "127.0.0.1",
        cwd: ".",
      })
      let session: Awaited<ReturnType<typeof startOpencodeSession>> | undefined
      try {
        session = await startOpencodeSession({
          baseUrl: server.baseUrl,
          providerID: "synthetic",
          modelID: "probe",
          onEvent: () => undefined,
          onPermissionRequest: () => "reject",
        })
        await session.prompt("List the notes.")
      } finally {
        await session?.dispose()
        await server.dispose()
      }
      const toolResults = bodies.flatMap((body) =>
        (
          JSON.parse(body) as {
            messages: Array<{ role: string; content: unknown }>
          }
        ).messages.filter((message) => message.role === "tool"),
      )
      expect(JSON.stringify(toolResults)).toContain("notes.md")
      expect(existsSync(join(directory, "data", "opencode", "snapshot"))).toBe(
        false,
      )
    } finally {
      model.closeAllConnections()
      model.close()
      await sandbox.destroy()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      if (!address || typeof address === "string") {
        probe.close()
        reject(new Error("free port probe did not bind"))
        return
      }
      probe.close(() => resolve(address.port))
    })
  })
}

/**
 * OpenCode env for one OpenAI-compatible model `synthetic/probe`. It also
 * writes the chat's config folder files (`<directory>/config/opencode`), so
 * OpenCode does not npm-install its plugin package at start. That install
 * stops OpenCode for about 50 s with the empty npm cache of CI (CTX-1886).
 * The writes are synchronous because each caller uses the env in an
 * expression.
 */
function syntheticOpencodeEnv(
  directory: string,
  baseURL: string,
  permission?: Record<string, unknown>,
  extra?: Record<string, unknown>,
): Record<string, string> {
  const config = join(directory, "config", "opencode")
  mkdirSync(join(config, "node_modules"), { recursive: true })
  for (const [name, text] of Object.entries(
    WORKSPACE_CHAT_OPENCODE_CONFIG_FOLDER_FILES,
  ))
    writeFileSync(join(config, name), text)
  return {
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_DATA_HOME: join(directory, "data"),
    XDG_STATE_HOME: join(directory, "state"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      enabled_providers: ["synthetic"],
      provider: {
        synthetic: {
          npm: "@ai-sdk/openai-compatible",
          name: "synthetic",
          options: { baseURL, apiKey: "synthetic-test-key" },
          models: { probe: { name: "probe", reasoning: true } },
        },
      },
      ...(permission ? { permission } : {}),
      ...extra,
    }),
  }
}

function completionChunk(delta: Record<string, unknown>, finish?: string) {
  return {
    id: "native-sse-proof",
    object: "chat.completion.chunk",
    created: 1,
    model: "probe",
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  }
}

/**
 * A chat completions model at `/model/v1` that streams `chunks` as SSE, with
 * `delayMs` between chunks, and calls `onEnd` when the stream is complete.
 */
function syntheticModelServer(
  chunks: unknown[],
  onEnd: () => void,
  delayMs = 0,
) {
  return createServer((request, response) => {
    if (request.url !== "/model/v1/chat/completions") {
      response.writeHead(404)
      response.end()
      return
    }
    request.resume()
    request.on("end", async () => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      for (const chunk of chunks) {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        if (delayMs)
          await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
      response.end("data: [DONE]\n\n")
      onEnd()
    })
  })
}

/**
 * A fake `opencode` that outlives SIGTERM and keeps an unfinished request
 * open on the tool bridge, as a live MCP stream does. It appends its pid to
 * `pidFile` and answers one prompt.
 */
async function writeStubbornOpencode(bin: string, pidFile: string) {
  await mkdir(bin, { recursive: true })
  await writeFile(
    join(bin, "opencode"),
    `#!${process.execPath}
const http = require("node:http")
process.on("SIGTERM", () => {})
require("node:fs").appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n")
const port = Number(process.argv.find((arg) => arg.startsWith("--port=")).slice(7))
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}")
const bridge = Object.values(config.mcp || {})[0]
const sessionID = "ses_fixture"
const streams = []
const send = (event) => {
  for (const stream of streams) stream.write("data: " + JSON.stringify(event) + "\\n\\n")
}
const json = (res, body) => {
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}
http
  .createServer((req, res) => {
    const path = new URL(req.url, "http://fixture").pathname
    if (path === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      streams.push(res)
      send({ type: "server.connected", properties: {} })
      return
    }
    if (req.method === "POST" && path === "/session") return json(res, { id: sessionID })
    if (req.method === "POST" && path === "/session/" + sessionID + "/message") {
      req.resume()
      req.on("end", () => {
        const info = { id: "msg_fixture", sessionID, role: "assistant", time: { created: Date.now(), completed: Date.now() } }
        const part = { id: "prt_fixture", messageID: info.id, sessionID, type: "text", text: "Turn complete." }
        send({ type: "message.updated", properties: { info } })
        send({ type: "message.part.updated", properties: { part } })
        // As OpenCode does, the session goes idle after its run.
        send({ type: "session.status", properties: { sessionID, status: { type: "idle" } } })
        json(res, { info, parts: [part] })
      })
      return
    }
    json(res, true)
  })
  .listen(port, "127.0.0.1", () => {
    if (bridge) {
      const held = http.request(bridge.url, {
        method: "POST",
        headers: { ...bridge.headers, "content-type": "application/json", "content-length": "1000" },
      })
      held.on("error", () => {})
      held.write("{")
    }
    console.log("opencode server listening on http://127.0.0.1:" + port)
  })
setInterval(() => {}, 1000)
`,
    { mode: 0o755 },
  )
}

async function readPids(pidFile: string): Promise<number[]> {
  const text = await readFile(pidFile, "utf8").catch(() => "")
  return text.split("\n").filter(Boolean).map(Number)
}

/**
 * One chat turn through the unsandboxed product provider. `wrap` lets a test
 * put a provider of its own between the product provider and the engine.
 */
async function runFixtureTurn(input: {
  wrap?: (provider: SandboxProvider) => SandboxProvider
}): Promise<{
  types: string[]
  textEndedAt?: number
  finishedAt?: number
}> {
  const provider = conversationSandboxProvider(
    "unsandboxed",
    turnAgentPassword(),
    async () => undefined,
  )
  const abortController = new AbortController()
  const result: { types: string[]; textEndedAt?: number; finishedAt?: number } =
    { types: [] }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const stream = chat({
      adapter: opencodeText("fixture/model", {
        hostname: "127.0.0.1",
        port: await freeLoopbackPort(),
      }),
      threadId: `opencode-finish-${Date.now()}`,
      messages: [{ role: "user", content: "Finish the turn." }],
      abortController,
      tools: [
        {
          name: "fixture_tool",
          description: "Bridged so that the run opens a tool bridge.",
          inputSchema: { type: "object", properties: {} },
          execute: async () => "unused",
        },
      ],
      middleware: [
        withSandbox(
          defineSandbox({
            id: "opencode-finish",
            provider: timedSandboxProvider(
              input.wrap ? input.wrap(provider) : provider,
            ),
            workspace: { source: { type: "none" } },
            lifecycle: {
              reuse: "thread",
              snapshot: "none",
              destroyOnComplete: false,
            },
          }),
        ),
      ],
    })
    const consumed = (async () => {
      for await (const chunk of stream) {
        result.types.push(chunk.type)
        if (chunk.type === "TEXT_MESSAGE_END") result.textEndedAt = Date.now()
        if (chunk.type === "RUN_FINISHED") result.finishedAt = Date.now()
      }
    })()
    consumed.catch(() => undefined)
    await Promise.race([
      consumed,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 10_000)
      }),
    ])
    return result
  } finally {
    clearTimeout(timer)
    abortController.abort()
  }
}

it(
  "finishes a turn and stops its OpenCode server when the server ignores SIGTERM and holds the tool bridge open",
  { timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-finish-"))
    const pidFile = join(directory, "opencode.pids")
    await writeStubbornOpencode(join(directory, "bin"), pidFile)
    vi.stubEnv("PATH", `${join(directory, "bin")}:${process.env.PATH ?? ""}`)
    try {
      const turn = await runFixtureTurn({})
      expect(turn.types).toContain("TEXT_MESSAGE_END")
      expect(turn.types).toContain("RUN_FINISHED")
      expect(turn.types).not.toContain("RUN_ERROR")
      expect(
        (turn.finishedAt ?? Number.POSITIVE_INFINITY) - (turn.textEndedAt ?? 0),
      ).toBeLessThan(5_000)
      const pids = await readPids(pidFile)
      expect(pids).toHaveLength(1)
      expect(pids.filter(processIsRunning)).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      await killAll(await readPids(pidFile))
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it(
  "finishes a turn when the sandbox never settles the OpenCode server kill",
  { timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-hang-"))
    const pidFile = join(directory, "opencode.pids")
    await writeStubbornOpencode(join(directory, "bin"), pidFile)
    vi.stubEnv("PATH", `${join(directory, "bin")}:${process.env.PATH ?? ""}`)
    // A provider whose kill never settles and never stops the process, as a
    // sandbox API call that never returns would do.
    const neverKill = (provider: SandboxProvider): SandboxProvider => ({
      name: provider.name,
      capabilities: () => provider.capabilities(),
      create: async (options) => {
        const handle = await provider.create(options)
        return {
          ...handle,
          process: {
            ...handle.process,
            spawn: async (command, options) => ({
              ...(await handle.process.spawn(command, options)),
              kill: () => new Promise<void>(() => undefined),
            }),
          },
        }
      },
      resume: (options) => provider.resume(options),
      destroy: (options) => provider.destroy(options),
    })
    try {
      const turn = await runFixtureTurn({ wrap: neverKill })
      expect(turn.types).toContain("TEXT_MESSAGE_END")
      expect(turn.types).toContain("RUN_FINISHED")
      expect(
        (turn.finishedAt ?? Number.POSITIVE_INFINITY) - (turn.textEndedAt ?? 0),
      ).toBeLessThan(5_000)
    } finally {
      vi.unstubAllEnvs()
      await killAll(await readPids(pidFile))
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it(
  "stops the unsandboxed OpenCode servers when the process that started them dies, also after its watchdog died",
  { timeout: 60_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-opencode-owner-"))
    const bin = join(directory, "bin")
    const pidFile = join(directory, "opencode.pids")
    await writeStubbornOpencode(bin, pidFile)
    // The owner is a real Node process. It starts a server in an unsandboxed
    // conversation sandbox for each "start" line, and then it dies without a
    // teardown.
    const owner = spawn(
      join(process.cwd(), "node_modules/.bin/tsx"),
      [
        "--input-type=module",
        "-e",
        `
import { createInterface } from "node:readline"
import { createServer } from "node:net"
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process"
import { startOpencodeServerInSandbox } from "@tanstack/ai-opencode"
import { withOwnerWatchdog } from ${JSON.stringify(join(import.meta.dirname, "sandbox-process-guards.ts"))}
const sandbox = await withOwnerWatchdog(localProcessSandbox({ dir: ${JSON.stringify(directory)} })).create({
  id: ${JSON.stringify(directory)},
  workspace: { source: { type: "none" } },
})
await sandbox.env.set({ PATH: ${JSON.stringify(bin)} + ":" + process.env.PATH })
// The operating system picks a free port. A random port can collide with a
// port that another test or process holds.
const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once("error", reject)
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
for await (const line of createInterface({ input: process.stdin })) {
  await startOpencodeServerInSandbox(sandbox, { port: await freePort(), hostname: "127.0.0.1", cwd: "." })
  console.log("started " + process.pid)
}
`,
      ],
      { cwd: process.cwd(), stdio: ["pipe", "pipe", "inherit"] },
    )
    // tsx runs the script in a child process; that process is the owner.
    const started = async () =>
      new Promise<number>((resolve, reject) => {
        const onData = (data: Buffer) => {
          const match = /started (\d+)/.exec(data.toString())
          if (!match) return
          owner.stdout.off("data", onData)
          resolve(Number(match[1]))
        }
        owner.stdout.on("data", onData)
        owner.once("exit", (code) =>
          reject(new Error(`The owner process stopped early with ${code}`)),
        )
      })
    let ownerPid = 0
    try {
      owner.stdin.write("start\n")
      ownerPid = await started()
      // Kill the owner's watchdog. The next process must get a new one that
      // also watches the first server.
      const watchdog = execFileSync(
        "pgrep",
        ["-P", String(ownerPid), "-f", "while read"],
        { encoding: "utf8" },
      ).trim()
      expect(watchdog).not.toBe("")
      process.kill(Number(watchdog), "SIGKILL")
      await new Promise((resolve) => setTimeout(resolve, 200))
      owner.stdin.write("start\n")
      await started()
      const pids = await readPids(pidFile)
      expect(pids).toHaveLength(2)
      for (const pid of pids) expect(processIsRunning(pid)).toBe(true)
      process.kill(ownerPid, "SIGKILL")
      const deadline = Date.now() + 5_000
      while (pids.some(processIsRunning) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(pids.filter(processIsRunning)).toEqual([])
    } finally {
      owner.kill("SIGKILL")
      await killAll([ownerPid])
      await killAll(await readPids(pidFile))
      await rm(directory, { recursive: true, force: true })
    }
  },
)

async function killAll(pids: number[]): Promise<void> {
  for (const pid of pids)
    if (processIsRunning(pid)) process.kill(pid, "SIGKILL")
}

function processIsRunning(pid: number): boolean {
  // Pid 0 and negative pids name process groups, not one process.
  if (pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
