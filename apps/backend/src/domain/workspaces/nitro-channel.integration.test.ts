import { type ChildProcess, spawn } from "node:child_process"
import { createHash, createHmac, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import {
  createServer,
  type IncomingMessage,
  request as httpRequest,
  type Server,
} from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { closeDb, getSystemDb, initDb } from "../../db/client.js"
import { sandboxChannels } from "../../db/schema/sandbox-channels.js"
import { OPENCODE_STEP_FINISH } from "../ingestion/ingest-opencode-usage.js"
import {
  nitroRootExec,
  ROOT_STDOUT_MAX_BYTES,
} from "../ingestion/ingest-root.js"
import type { RunVaultRule } from "./agent-vault.js"
import { nitroChannel } from "./nitro-channel.js"

/*
 * The channel route, the internal hop and the rendezvous, with the real
 * session agent (`session-agent.mjs`, a process on this host) and a real
 * Postgres. Two channels of this test stand for two backend processes: the
 * holder of a session, and a driver that runs a turn. The stand-in for the
 * proxy of the run vault takes requests in absolute form, refuses each URL
 * that no rule names (as `unmatchedHosts: deny`), and adds the bearer token
 * of a rule, as Agent Vault does. The native contract test runs the same
 * path through a real Agent Vault.
 */

vi.hoisted(() => vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key"))

const AGENT = fileURLToPath(
  new URL(
    "../../../../../scripts/chat-sandbox/session-agent.mjs",
    import.meta.url,
  ),
)
const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"
// Fresh for each run: no other user of the test database can make a hop
// credential for a session of this test.
const AUTH_SECRET = randomBytes(32).toString("hex")

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port),
    ),
  )

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString()
}

/** A run vault: its rules, and a proxy that applies them. */
async function fakeRunVault() {
  const rules: RunVaultRule[] = []
  const session = randomBytes(8).toString("hex")
  const server = createServer((request, response) => {
    if (
      request.headers["proxy-authorization"] !==
      `Basic ${Buffer.from(`${session}:`).toString("base64")}`
    ) {
      response.writeHead(407).end()
      return
    }
    const target = new URL(request.url ?? "")
    const rule = rules.find(
      (each) => each.host === target.host && each.path === target.pathname,
    )
    if (!rule) {
      response.writeHead(403).end()
      return
    }
    const headers = { ...request.headers }
    delete headers["proxy-authorization"]
    if (rule.authorization) headers.authorization = rule.authorization
    const upstream = httpRequest(
      target,
      { method: request.method, headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(response)
      },
    )
    upstream.on("error", () => response.destroy())
    request.pipe(upstream)
  })
  const port = await listen(server)
  return {
    vault: {
      addRules: async (added: RunVaultRule[]) => void rules.push(...added),
    },
    rules,
    proxyUrl: `http://${session}@127.0.0.1:${port}`,
    close: () => server.close(),
  }
}

/** The bucket of one pool task, with its config, and the agent process. */
async function startAgent(config: Record<string, unknown>) {
  const s3 = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200).end(JSON.stringify(config))
      return
    }
    void readBody(request).then(() => response.writeHead(200).end())
  })
  const port = await listen(s3)
  const date = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "")
  const query = `X-Amz-Date=${date}&X-Amz-Expires=600`
  const agent = spawn(process.execPath, [AGENT], {
    env: {
      PATH: process.env.PATH,
      AGENT_CONFIG_URL: `http://127.0.0.1:${port}/k/config.json?${query}`,
      AGENT_START_MARKER_URL: `http://127.0.0.1:${port}/k/start?${query}`,
    },
    stdio: "ignore",
  })
  const exited = new Promise<number | null>((resolve) =>
    agent.on("exit", (code) => resolve(code)),
  )
  return { agent, exited, close: () => s3.close() }
}

describe("the Nitro session channel (Postgres, the real session agent)", () => {
  const holder = nitroChannel({
    callbackHost: "127.0.0.1",
    authSecret: AUTH_SECRET,
    port: 0,
    bindAddress: "127.0.0.1",
    holdMs: 2_000,
  })
  const driver = nitroChannel({
    callbackHost: "127.0.0.1",
    authSecret: AUTH_SECRET,
    port: 0,
    bindAddress: "127.0.0.1",
  })
  const agents: ChildProcess[] = []
  const closers: (() => void)[] = []
  const workdir = mkdtempSync(join(tmpdir(), "ctxpipe-nitro-channel-"))

  async function session() {
    const sessionId = randomBytes(16).toString("hex")
    const vault = await fakeRunVault()
    closers.push(vault.close)
    const { channelUrl } = await holder.open({ vault: vault.vault, sessionId })
    const started = await startAgent({
      version: 1,
      proxyUrl: vault.proxyUrl,
      proxyCaPem: CA,
      channelUrl,
      channelProxyUrl: vault.proxyUrl,
    })
    agents.push(started.agent)
    closers.push(started.close)
    const token = vault.rules[0]?.authorization ?? ""
    return { sessionId, channelUrl, token, vault, exited: started.exited }
  }

  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    initDb(process.env.DATABASE_URL)
  })

  afterAll(async () => {
    for (const agent of agents) agent.kill("SIGKILL")
    for (const close of closers) close()
    await holder.stop()
    await driver.stop()
    rmSync(workdir, { recursive: true, force: true })
    await closeDb()
  })

  it("adds one bearer rule on the exact channel path, and records the holder", async () => {
    const { sessionId, channelUrl, vault } = await session()
    const url = new URL(channelUrl)
    expect(url.pathname).toBe("/sandbox-channel/v1")
    expect(vault.rules).toEqual([
      {
        name: "sandbox-channel",
        host: url.host,
        path: "/sandbox-channel/v1",
        authorization: expect.stringMatching(/^Bearer [0-9a-f]{64}$/),
      },
    ])
    const [row] = await getSystemDb()
      .select()
      .from(sandboxChannels)
      .where(eq(sandboxChannels.sessionId, sessionId))
    expect(row?.holder).toBe(url.host)
  })

  it("runs a command, a file write and read, and an OpenCode request from another process, through the holder", async () => {
    const { sessionId } = await session()
    const handle = driver.handle(sessionId)
    const timings: Record<string, number> = {}
    const timed = async <T>(name: string, step: () => Promise<T>) => {
      const start = performance.now()
      const result = await step()
      timings[name] = Math.round(performance.now() - start)
      return result
    }
    const echo = await timed("command", () =>
      handle.process.exec('echo "out $HTTPS_PROXY"; echo err >&2; exit 3', {
        cwd: workdir,
        env: { TURN: "1" },
      }),
    )
    expect(echo.stdout).toMatch(/^out http:\/\/[0-9a-f]+@127\.0\.0\.1:\d+\n$/)
    expect(echo).toMatchObject({ stderr: "err\n", exitCode: 3 })
    const file = join(workdir, "a", "b.txt")
    const large = `${"x".repeat(1024 * 1024)}\n`
    await timed("write 1 MiB", () => handle.fs.write(file, large))
    expect(await timed("read 1 MiB", () => handle.fs.read(file))).toBe(large)
    const server = await handle.process.spawn(
      `exec node -e "require('http').createServer((q, s) => { let b = ''; q.on('data', (c) => b += c); q.on('end', () => s.end('pong ' + q.method + ' ' + q.url + ' ' + b)) }).listen(0, '127.0.0.1', function () { console.log(this.address().port) })"`,
      { cwd: workdir },
    )
    const port = Number(
      (await server.stdout[Symbol.asyncIterator]().next()).value,
    )
    const { url } = await handle.ports.connect(port)
    const answer = await timed("OpenCode request", () =>
      fetch(`${url}/session/x?y=1`, { method: "POST", body: "hello" }),
    )
    expect(await answer.text()).toBe("pong POST /session/x?y=1 hello")
    await server.kill("SIGKILL")
    expect(await server.wait()).toBe(137)
    expect((await driver.firstPoll(sessionId))?.getTime()).toBeLessThanOrEqual(
      Date.now(),
    )
    expect(await driver.firstPoll("no-such-session")).toBeUndefined()
    // The round trips, for the record of the channel (ADR-082, decision 13).
    process.stdout.write(
      `nitro channel round trips (ms): ${JSON.stringify(timings)}\n`,
    )
  })

  it("streams more than 64 MiB of stdout and stderr from another process, all of it and in order", async () => {
    const { sessionId } = await session()
    // 9,000,000 numbered lines (about 67.6 MiB) on stdout, 1,000,000 on
    // stderr: each stream must arrive whole and in order.
    const job = await driver
      .handle(sessionId)
      .process.spawn(
        "awk 'BEGIN { for (n = 1; n <= 9000000; n++) print n; for (n = 1; n <= 1000000; n++) print n > \"/dev/stderr\" }'",
        { cwd: workdir },
      )
    const digest = async (stream: AsyncIterable<string>) => {
      const hash = createHash("sha256")
      let bytes = 0
      for await (const chunk of stream) {
        hash.update(chunk)
        bytes += Buffer.byteLength(chunk)
      }
      return { bytes, sha256: hash.digest("hex") }
    }
    const expected = (count: number) => {
      const hash = createHash("sha256")
      let bytes = 0
      for (let start = 1; start <= count; start += 10_000) {
        let lines = ""
        for (let n = start; n < start + 10_000 && n <= count; n += 1)
          lines += `${n}\n`
        hash.update(lines)
        bytes += lines.length
      }
      return { bytes, sha256: hash.digest("hex") }
    }
    const [stdout, stderr, code] = await Promise.all([
      digest(job.stdout),
      digest(job.stderr),
      job.wait(),
    ])
    expect(code).toBe(0)
    expect(stdout.bytes).toBeGreaterThan(64 * 1024 * 1024)
    expect(stdout).toEqual(expected(9_000_000))
    expect(stderr).toEqual(expected(1_000_000))
  }, 120_000)

  it("keeps the first 8 MiB and the usage line of an ingest root command that writes more than 64 MiB, and does not fail it", async () => {
    const { sessionId } = await session()
    const { process } = holder.handle(sessionId)
    // This host has no `/workspace`, the default folder of a command. `exec`
    // gets the folder too: a root command that goes back to `exec` must fail
    // here at the output limit, not at its `cd`.
    const inWorkdir = {
      ...process,
      exec: (command: string) => process.exec(command, { cwd: workdir }),
      spawn: (command: string) => process.spawn(command, { cwd: workdir }),
    }
    // 9,000,000 numbered lines (about 67.6 MiB), then a usage line.
    const result = await nitroRootExec({ process: inWorkdir })(
      `awk 'BEGIN { for (n = 1; n <= 9000000; n++) print n; print "{\\"type\\":\\"step_finish\\",\\"tokens\\":7}" }'`,
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdoutTruncated).toBe(true)
    expect(result.stdout.startsWith("1\n2\n3\n")).toBe(true)
    expect(
      result.stdout.endsWith(`${OPENCODE_STEP_FINISH},"tokens":7}\n`),
    ).toBe(true)
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(
      ROOT_STDOUT_MAX_BYTES + 64,
    )
  }, 120_000)

  it("keeps the channel across held polls that end with no command", async () => {
    const { sessionId } = await session()
    const handle = holder.handle(sessionId)
    expect((await handle.process.exec("echo 1", { cwd: workdir })).stdout).toBe(
      "1\n",
    )
    // The holder holds each poll 2 s here: three of them end idle.
    await new Promise((resolve) => setTimeout(resolve, 6_500))
    expect((await handle.process.exec("echo 2", { cwd: workdir })).stdout).toBe(
      "2\n",
    )
  }, 20_000)

  it("refuses a poll with no bearer token, with an unknown token, and keeps each session to its own token", async () => {
    const first = await session()
    const second = await session()
    const poll = (authorization?: string) =>
      fetch(first.channelUrl, {
        method: "POST",
        headers: authorization ? { authorization } : {},
        body: JSON.stringify({ wait: true, ack: 0, seq: 0, events: [] }),
      })
    expect((await poll()).status).toBe(401)
    expect((await poll(`Bearer ${"0".repeat(64)}`)).status).toBe(401)
    expect((await poll(first.token.replace(/^Bearer /, "Basic "))).status).toBe(
      401,
    )
    // A command of the first session never reaches a poll with the token of
    // the second: the token alone picks the session.
    const pending = driver.handle(first.sessionId).process.exec("echo first", {
      cwd: workdir,
    })
    const answer = await poll(second.token)
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ commands: [] })
    expect((await pending).stdout).toBe("first\n")
  })

  it("refuses the internal hop with no credential, with a session token, and on the public API", async () => {
    const { sessionId, channelUrl, token } = await session()
    const hop = new URL(`/internal/sandbox-channel/v1/${sessionId}`, channelUrl)
    const trap = join(workdir, `hop-trap-${sessionId}`)
    const command = JSON.stringify({
      id: randomBytes(16).toString("hex"),
      type: "exec",
      script: `touch ${trap}`,
    })
    const refusals: Record<string, string>[] = [
      {},
      { authorization: token },
      { authorization: `Bearer ${"0".repeat(64)}` },
    ]
    for (const headers of refusals) {
      const answer = await fetch(hop, {
        method: "POST",
        headers,
        body: command,
      })
      expect(answer.status).toBe(401)
    }
    const { createApp } = await import("../../app/app.js")
    const app = createApp()
    // The public API has no such route: the request falls to the UI proxy.
    for (const headers of refusals.slice(0, 2)) {
      const answer = await app.request(
        `http://localhost/internal/sandbox-channel/v1/${sessionId}`,
        { method: "POST", headers, body: command },
      )
      expect(answer.ok).toBe(false)
    }
    // The session works, and no refused request ran its command.
    const handle = holder.handle(sessionId)
    expect(
      (await handle.process.exec("echo up", { cwd: workdir })).stdout,
    ).toBe("up\n")
    expect(await handle.fs.exists(trap)).toBe(false)
  })

  /** A session with no agent: the test is the sandbox. */
  async function bareSession() {
    const sessionId = randomBytes(16).toString("hex")
    const vault = await fakeRunVault()
    closers.push(vault.close)
    const { channelUrl } = await holder.open({ vault: vault.vault, sessionId })
    const token = vault.rules[0]?.authorization ?? ""
    const post = async (body: Record<string, unknown>) => {
      const response = await fetch(channelUrl, {
        method: "POST",
        headers: { authorization: token },
        body: JSON.stringify(body),
      })
      return {
        status: response.status,
        commands: response.ok
          ? (
              (await response.json()) as {
                commands: {
                  seq: number
                  command: { id: string; type: string; target?: string }
                }[]
              }
            ).commands
          : [],
      }
    }
    return { sessionId, channelUrl, token, post, vault }
  }

  it("gives each command until a poll acknowledges it, delivers each event batch once, and ends a command whose events come in a wrong order", async () => {
    const { sessionId, post } = await bareSession()
    const handle = holder.handle(sessionId)
    const output = handle.process.exec("echo hi", { cwd: workdir })
    const first = await post({ wait: true, ack: 0, seq: 0, events: [] })
    expect(
      first.commands.map(({ seq, command }) => [seq, command.type]),
    ).toEqual([[1, "exec"]])
    // The answer was lost: the next poll gets the command again.
    const again = await post({ wait: true, ack: 0, seq: 0, events: [] })
    expect(again.commands.map(({ seq }) => seq)).toEqual([1])
    const id = first.commands[0]?.command.id ?? ""
    const out = Buffer.from("hi\n").toString("base64")
    await post({
      wait: false,
      ack: 1,
      seq: 1,
      events: [{ id, type: "started", pid: 7 }],
    })
    await post({
      wait: false,
      ack: 1,
      seq: 2,
      events: [{ id, type: "stdout", data: out }],
    })
    // The same batch again (its answer was lost): not delivered twice.
    await post({
      wait: false,
      ack: 1,
      seq: 2,
      events: [{ id, type: "stdout", data: out }],
    })
    await post({
      wait: false,
      ack: 1,
      seq: 3,
      events: [{ id, type: "exit", code: 0 }],
    })
    expect(await output).toEqual({ stdout: "hi\n", stderr: "", exitCode: 0 })

    // An exit before `started`: the command fails, and the agent gets a kill.
    const early = expect(
      handle.process.spawn("sleep 30", { cwd: workdir }),
    ).rejects.toThrow("in a wrong order")
    const queued = await post({ wait: true, ack: 1, seq: 0, events: [] })
    const target = queued.commands[0]?.command.id ?? ""
    await post({
      wait: false,
      ack: 2,
      seq: 4,
      events: [{ id: target, type: "exit", code: 0 }],
    })
    await early
    const kill = await post({ wait: true, ack: 2, seq: 0, events: [] })
    expect(
      kill.commands.map(({ command }) => [command.type, command.target]),
    ).toEqual([["signal", target]])
  })

  it("answers 429 to a session with too many requests at the same time", async () => {
    const { channelUrl, token, post } = await bareSession()
    const url = new URL(channelUrl)
    const open = Array.from({ length: 4 }, () => {
      const request = httpRequest(url, {
        method: "POST",
        headers: { authorization: token, "content-length": "1000" },
      })
      request.on("error", () => undefined)
      request.write("{")
      return request
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(
      (await post({ wait: false, ack: 0, seq: 0, events: [] })).status,
    ).toBe(429)
    // A body that does not arrive within its deadline (the hold time here,
    // 2 s) ends its request, and frees its slot.
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(
      (await post({ wait: false, ack: 0, seq: 0, events: [] })).status,
    ).toBe(200)
    for (const request of open) request.destroy()
  })

  /** A command on the internal hop of the holder, as another process sends it. */
  const hopRequest = (
    sessionId: string,
    channelUrl: string,
    command: Record<string, unknown>,
  ) =>
    fetch(new URL(`/internal/sandbox-channel/v1/${sessionId}`, channelUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${createHmac("sha256", AUTH_SECRET)
          .update(`ctxpipe-sandbox-channel-hop-v1\n${sessionId}`)
          .digest("hex")}`,
      },
      body: JSON.stringify(command),
    })

  it("sends an empty line on a quiet internal hop at each hold time, so no client idle timeout ends it", async () => {
    const { sessionId, channelUrl } = await session()
    const answer = await hopRequest(sessionId, channelUrl, {
      id: randomBytes(16).toString("hex"),
      type: "exec",
      script: "sleep 5",
    })
    expect(answer.status).toBe(200)
    const lines = (await answer.text()).split("\n").slice(0, -1)
    const exit = lines.findIndex((line) => line.includes('"exit"'))
    expect(exit).toBeGreaterThan(0)
    // The holder holds a poll 2 s here: the 5 s command gets two keepalives.
    expect(
      lines.slice(0, exit).filter((line) => line === "").length,
    ).toBeGreaterThanOrEqual(2)
  }, 20_000)

  it("answers 410 to a poll whose session closed while its body arrived, with no command", async () => {
    const { sessionId, channelUrl, token } = await bareSession()
    const pending = holder
      .handle(sessionId)
      .process.exec("echo queued", { cwd: workdir })
      .catch(() => undefined)
    const body = JSON.stringify({ wait: true, ack: 0, seq: 0, events: [] })
    const status = new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        new URL(channelUrl),
        {
          method: "POST",
          headers: {
            authorization: token,
            "content-length": String(body.length),
          },
        },
        (answer) => {
          answer.resume()
          resolve(answer.statusCode)
        },
      )
      request.on("error", reject)
      request.write(body.slice(0, 5))
      setTimeout(() => {
        void holder.close(sessionId).then(() => request.end(body.slice(5)))
      }, 200)
    })
    expect(await status).toBe(410)
    await pending
  })

  it("refuses a batch with an answer head of more than 100 headers", async () => {
    const { post } = await bareSession()
    const headers = Object.fromEntries(
      Array.from({ length: 101 }, (_value, n) => [`x-h${n}`, "v"]),
    )
    const answer = await post({
      wait: false,
      ack: 0,
      seq: 1,
      events: [{ id: "0".repeat(32), type: "head", status: 200, headers }],
    })
    expect(answer.status).toBe(400)
  })

  it("refuses a second open of a session and keeps the first", async () => {
    const { sessionId, vault, post } = await bareSession()
    await expect(
      holder.open({ vault: vault.vault, sessionId }),
    ).rejects.toThrow()
    expect(vault.rules).toHaveLength(1)
    expect(
      (await post({ wait: false, ack: 0, seq: 0, events: [] })).status,
    ).toBe(200)
  })

  it("sends no command to a holder that the row names without a valid HMAC", async () => {
    const { sessionId } = await bareSession()
    let reached = false
    const elsewhere = createServer((_request, response) => {
      reached = true
      response.writeHead(200).end()
    })
    const port = await listen(elsewhere)
    closers.push(() => elsewhere.close())
    await getSystemDb()
      .update(sandboxChannels)
      .set({ holder: `127.0.0.1:${port}` })
      .where(eq(sandboxChannels.sessionId, sessionId))
    await expect(
      driver.handle(sessionId).process.exec("echo x", { cwd: workdir }),
    ).rejects.toThrow("no valid HMAC")
    expect(reached).toBe(false)
  })

  it("gives the broker no first poll that another writer of the row made, nor one at infinity, and the true first poll", async () => {
    const polled = await bareSession()
    await polled.post({ wait: false, ack: 0, seq: 0, events: [] })
    const faked = await bareSession()
    await getSystemDb()
      .update(sandboxChannels)
      .set({ firstPollAt: new Date() })
      .where(eq(sandboxChannels.sessionId, faked.sessionId))
    const infinite = await bareSession()
    await getSystemDb()
      .update(sandboxChannels)
      .set({ firstPollAt: sql`'infinity'` })
      .where(eq(sandboxChannels.sessionId, infinite.sessionId))
    expect(await driver.firstPoll(polled.sessionId)).toBeInstanceOf(Date)
    expect(await driver.firstPoll(faked.sessionId)).toBeUndefined()
    expect(await driver.firstPoll(infinite.sessionId)).toBeUndefined()
  })

  it("refuses a command to a session above 32 MiB of commands that the sandbox did not take", async () => {
    const { sessionId } = await bareSession()
    const handle = holder.handle(sessionId)
    const data = Buffer.alloc(20 * 1024 * 1024, "x")
    // The sandbox takes no command: the first write waits.
    const first = handle.fs.write("/tmp/a", data).catch(() => undefined)
    await expect(handle.fs.write("/tmp/b", data)).rejects.toThrow(
      "too many command bytes",
    )
    await holder.close(sessionId)
    await first
  })

  it("refuses a command to a session with 256 open commands", async () => {
    const { sessionId } = await bareSession()
    const handle = holder.handle(sessionId)
    // The sandbox takes no command and ends none.
    const open = Array.from({ length: 256 }, () =>
      handle.process.spawn("sleep 30", { cwd: workdir }).catch(() => undefined),
    )
    await expect(
      handle.process.spawn("echo late", { cwd: workdir }),
    ).rejects.toThrow("too many open commands")
    await holder.close(sessionId)
    await Promise.all(open)
  })

  /**
   * The next commands after `ack`. As the agent, it polls again when a poll
   * ends with none: a command can come later than the hold time.
   */
  async function nextCommands(
    post: Awaited<ReturnType<typeof bareSession>>["post"],
    ack: number,
  ) {
    for (;;) {
      const { status, commands } = await post({
        wait: true,
        ack,
        seq: 0,
        events: [],
      })
      expect(status).toBe(200)
      if (commands.length > 0) return commands
    }
  }

  /**
   * Events of `type` for the command `id` with `mib` MiB of data in all:
   * 0.75 MiB in each POST, in 12 events of 64 KiB, as the agent reads a
   * stream.
   */
  async function flood(
    post: (body: Record<string, unknown>) => Promise<{ status: number }>,
    input: { id: string; type: string; mib: number; seq: number; ack: number },
  ) {
    // Blank lines in the data: an event stream would end an event there.
    const chunk = Buffer.from(`${"x".repeat(1022)}\n\n`.repeat(64)).toString(
      "base64",
    )
    let { seq } = input
    for (let sent = 0; sent < input.mib; sent += 0.75) {
      const events = Array.from({ length: 12 }, () => ({
        id: input.id,
        type: input.type,
        data: chunk,
      }))
      const answer = await post({ wait: false, ack: input.ack, seq, events })
      expect(answer.status).toBe(200)
      seq += 1
    }
    return seq
  }

  /** A session with no agent and `count` commands that started. */
  async function startedCommands(count: number) {
    const { sessionId, channelUrl, post } = await bareSession()
    const handle = holder.handle(sessionId)
    const spawned = Array.from({ length: count }, () =>
      handle.process.spawn("yes", { cwd: workdir }),
    )
    const polled = await post({ wait: true, ack: 0, seq: 0, events: [] })
    const ids = polled.commands.map(({ command }) => command.id)
    expect(ids).toHaveLength(count)
    await post({
      wait: false,
      ack: count,
      seq: 1,
      events: ids.map((id, n) => ({ id, type: "started", pid: n + 7 })),
    })
    const jobs = await Promise.all(spawned)
    const waits = jobs.map((job) => job.wait().catch(String))
    return { sessionId, channelUrl, post, ids, jobs, waits }
  }

  it("stops a command whose caller does not read 64 MiB of its output, when the sandbox ignores the kill", async () => {
    const { post, ids, waits } = await startedCommands(1)
    const id = ids[0] ?? ""
    // No reader takes the output; the sandbox sends 72 MiB and no exit
    // event: the limit is on the output that the caller did not read.
    await flood(post, { id, type: "stdout", mib: 72, seq: 2, ack: 1 })
    expect(await waits[0]).toContain("more output than the backend keeps")
    const kill = await post({ wait: true, ack: 1, seq: 0, events: [] })
    expect(
      kill.commands.map(({ command }) => [command.type, command.target]),
    ).toEqual([["signal", id]])
  }, 60_000)

  it("stops a command when the open commands of its session hold 128 MiB of unread output, each below 64 MiB", async () => {
    const { sessionId, post, ids, waits } = await startedCommands(3)
    // No reader takes the output of the commands.
    let seq = 2
    for (const id of ids)
      seq = await flood(post, { id, type: "stdout", mib: 45, seq, ack: 3 })
    expect(await waits[2]).toContain("128 MiB for a session")
    await holder.close(sessionId)
    expect(await waits[0]).toContain("channel closed")
    expect(await waits[1]).toContain("channel closed")
  }, 60_000)

  it("holds at most 256 MiB of unread output for all sessions: the session that holds the most fails, and the others go on", async () => {
    // Four sessions flood at the same time. Each stays below its own limit
    // (two commands of 60 MiB), and together they send 480 MiB.
    const flooded = await Promise.all(
      Array.from({ length: 4 }, () => startedCommands(2)),
    )
    const other = await session()
    const [seqs, echoed] = await Promise.all([
      Promise.all(
        flooded.map(async ({ post, ids }) => {
          let seq = 2
          for (const id of ids)
            seq = await flood(post, {
              id,
              type: "stdout",
              mib: 60,
              seq,
              ack: 2,
            })
          return seq
        }),
      ),
      holder
        .handle(other.sessionId)
        .process.exec("sleep 0.2; echo up", { cwd: workdir }),
    ])
    expect(echoed).toEqual({ stdout: "up\n", stderr: "", exitCode: 0 })
    // An exit releases the output of its command, so the exits come last.
    for (const [n, { post, ids }] of flooded.entries())
      await post({
        wait: false,
        ack: 2,
        seq: seqs[n],
        events: ids.map((id) => ({ id, type: "exit", code: 0 })),
      })
    let completed = 0
    for (const { jobs, waits } of flooded) {
      const results = await Promise.all(waits)
      if (results[0] === 0) {
        completed += 1
        expect(results).toEqual([0, 0])
        for (const job of jobs) {
          let bytes = 0
          for await (const chunk of job.stdout) bytes += chunk.length
          expect(bytes).toBe(60 * 1024 * 1024)
        }
      } else
        for (const result of results)
          expect(result).toContain("This session held the most")
    }
    // Two sessions hold 240 MiB, and a third does not fit.
    expect(completed).toBe(2)
  }, 60_000)

  it("names the output limits to a caller in another process whose output is cut", async () => {
    const { sessionId, post, ids } = await startedCommands(2)
    let seq = 2
    // 127.5 MiB of the 128 MiB of the session.
    for (const id of ids)
      seq = await flood(post, { id, type: "stdout", mib: 63.75, seq, ack: 2 })
    const remote = driver
      .handle(sessionId)
      .process.spawn("yes", { cwd: workdir })
    const polled = await post({ wait: true, ack: 2, seq: 0, events: [] })
    const id = polled.commands[0]?.command.id
    // The holder writes the whole batch before the caller can read it.
    const data = Buffer.alloc(64 * 1024, "x").toString("base64")
    const output = Array.from({ length: 20 }, () => ({
      id,
      type: "stdout",
      data,
    }))
    await post({
      wait: false,
      ack: 3,
      seq: seq++,
      events: [{ id, type: "started", pid: 9 }],
    })
    const end = (await remote).wait().catch(String)
    await post({ wait: false, ack: 3, seq, events: output })
    expect(await end).toContain("above its output limits")
    await holder.close(sessionId)
  }, 60_000)

  it("counts the output that waits for callers in another process in the 256 MiB, and gives a caller there the reason of a stop", async () => {
    // One session holds 100 MiB and one 96 MiB. The first also runs two
    // commands of another process.
    const [largest, second] = await Promise.all([
      startedCommands(2),
      startedCommands(2),
    ])
    const fill = async ({ post, ids }: typeof largest, mib: number) => {
      let seq = 2
      for (const id of ids)
        seq = await flood(post, { id, type: "stdout", mib, seq, ack: 2 })
      return seq
    }
    const [filled] = await Promise.all([fill(largest, 50), fill(second, 48)])
    const remote = driver
      .handle(largest.sessionId)
      .process.spawn("sleep 60", { cwd: workdir })
    const [sleep] = await nextCommands(largest.post, 2)
    await largest.post({
      wait: false,
      ack: 3,
      seq: filled,
      events: [{ id: sleep?.command.id, type: "started", pid: 9 }],
    })
    const remoteEnd = (await remote).wait().catch(String)
    // This command exits, and its last 13 MiB still wait for its caller when
    // the session is stopped. A write to its ended answer would be an
    // unhandled error, which fails the run.
    const exited = await startedHop(largest, { ack: 3, seq: filled })
    const seq = await flood(largest.post, {
      id: exited.id,
      type: "stdout",
      mib: 10,
      seq: filled + 2,
      ack: 4,
    })
    await largest.post({
      wait: false,
      ack: 4,
      seq,
      events: [{ id: exited.id, type: "exit", code: 0 }],
    })
    // The callers of four hops do not read: about 27 MiB for each. With the
    // rest, that is about 60 MiB above the limit: the sockets of a caller
    // take up to about 10 MiB, which this process does not hold.
    const hops = [
      await startedHop(await bareSession()),
      await startedHop(await bareSession()),
      await startedHop(await bareSession()),
      await startedHop(await bareSession()),
    ]
    for (const { post, id } of hops)
      await flood(post, { id, type: "stdout", mib: 20, seq: 2, ack: 1 })
    for (const end of [...largest.waits, remoteEnd])
      expect(await end).toContain("This session held the most")
    exited.request.destroy()
    await holder.close(second.sessionId)
    for (const end of second.waits)
      expect(await end).toContain("channel closed")
    for (const { sessionId, request } of hops) {
      request.destroy()
      await holder.close(sessionId)
    }
  }, 60_000)

  it("refuses a poll body above 2 MiB, and one with more than 1,000 events", async () => {
    const { post } = await bareSession()
    const event = { id: "0".repeat(32), type: "end" }
    const poll = { wait: false, ack: 0, seq: 1 }
    const events = (count: number) => Array.from({ length: count }, () => event)
    expect((await post({ ...poll, events: events(1_001) })).status).toBe(400)
    expect(
      (await post({ ...poll, events: [], pad: "x".repeat(2 * 1024 * 1024) }))
        .status,
    ).toBe(413)
    expect((await post({ ...poll, events: events(1_000) })).status).toBe(200)
  })

  /**
   * A command that started, and whose caller on the internal hop never reads.
   * `sent` is the number of the commands and of the batches before it.
   */
  async function startedHop(
    session: Pick<
      Awaited<ReturnType<typeof bareSession>>,
      "sessionId" | "channelUrl" | "post"
    >,
    sent = { ack: 0, seq: 0 },
  ) {
    const { sessionId, channelUrl, post } = session
    const id = randomBytes(16).toString("hex")
    const hopToken = createHmac("sha256", AUTH_SECRET)
      .update(`ctxpipe-sandbox-channel-hop-v1\n${sessionId}`)
      .digest("hex")
    const request = httpRequest(
      new URL(`/internal/sandbox-channel/v1/${sessionId}`, channelUrl),
      { method: "POST", headers: { authorization: `Bearer ${hopToken}` } },
      (answer) => answer.pause(),
    )
    request.on("error", () => undefined)
    request.end(JSON.stringify({ id, type: "exec", script: "yes" }))
    await nextCommands(post, sent.ack)
    await post({
      wait: false,
      ack: sent.ack + 1,
      seq: sent.seq + 1,
      events: [{ id, type: "started", pid: 7 }],
    })
    return { sessionId, post, id, request }
  }

  it("kills a command when its caller on the internal hop does not read 32 MiB", async () => {
    const { post, id, request } = await startedHop(await bareSession())
    // 30 MiB of output is about 40 MiB of events.
    await flood(post, { id, type: "stdout", mib: 30, seq: 2, ack: 1 })
    const kill = await post({ wait: true, ack: 1, seq: 0, events: [] })
    expect(
      kill.commands.map(({ command }) => [command.type, command.target]),
    ).toEqual([["signal", id]])
    request.destroy()
  }, 60_000)

  it("refuses a poll that acknowledges a command that it did not get, or that skips a batch", async () => {
    const { sessionId, post } = await bareSession()
    // A command that waits in the holder, and no poll answer gave it.
    const pending = holder
      .handle(sessionId)
      .process.exec("echo queued", { cwd: workdir })
      .catch(() => undefined)
    expect(
      (await post({ wait: false, ack: 1, seq: 0, events: [] })).status,
    ).toBe(400)
    expect(
      (await post({ wait: false, ack: 0, seq: 2, events: [] })).status,
    ).toBe(400)
    expect(
      (await post({ wait: false, ack: 0, seq: 1, events: [] })).status,
    ).toBe(200)
    await holder.close(sessionId)
    await pending
  })

  it("refuses a large request to a sandbox port, a compressed answer, an answer above 64 MiB, and a subscription above the 128 MiB of a session", async () => {
    const { sessionId, post } = await bareSession()
    const { url } = await holder.handle(sessionId).ports.connect(4096)
    const large = await fetch(`${url}/x`, {
      method: "POST",
      body: Buffer.alloc(17 * 1024 * 1024),
    })
    expect(large.status).toBe(413)

    let ack = 0
    let seq = 1
    /** One request through the bridge, and the http command of the sandbox. */
    const request = async () => {
      const answer = fetch(`${url}/session`)
      const polled = await post({ wait: true, ack, seq: 0, events: [] })
      const command = polled.commands.at(-1)
      ack = command?.seq ?? ack
      expect(command?.command.type).toBe("http")
      return { answer, id: command?.command.id ?? "" }
    }

    const compressed = await request()
    await post({
      wait: false,
      ack,
      seq: seq++,
      events: [
        {
          id: compressed.id,
          type: "head",
          status: 200,
          headers: { "content-encoding": "gzip" },
        },
      ],
    })
    const refused = await compressed.answer
    expect(refused.status).toBe(502)
    expect(await refused.text()).toContain("compressed")

    // A name in two cases: one value of each name passes, or none.
    const twice = await request()
    await post({
      wait: false,
      ack,
      seq: seq++,
      events: [
        {
          id: twice.id,
          type: "head",
          status: 200,
          headers: {
            "Content-Encoding": "identity",
            "content-encoding": "gzip",
          },
        },
      ],
    })
    const doubled = await twice.answer
    expect(doubled.status).toBe(502)
    expect(await doubled.text()).toContain("two times")

    const huge = await request()
    await post({
      wait: false,
      ack,
      seq: seq++,
      events: [
        {
          // An event stream to a request that is no subscription: the
          // answer still has the limit in all.
          id: huge.id,
          type: "head",
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      ],
    })
    const cut = expect(
      huge.answer.then((answer) => answer.arrayBuffer()),
    ).rejects.toThrow()
    seq = await flood(post, { id: huge.id, type: "body", mib: 72, seq, ack })
    await cut

    // An event subscription of the OpenCode client passes 64 MiB, and ends
    // above the 128 MiB of the open answers of the session.
    const subscriptionAnswer = fetch(`${url}/event`)
    const polled = await post({ wait: true, ack, seq: 0, events: [] })
    const subscription = polled.commands.at(-1)
    ack = subscription?.seq ?? ack
    const id = subscription?.command.id ?? ""
    await post({
      wait: false,
      ack,
      seq: seq++,
      events: [
        {
          id,
          type: "head",
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      ],
    })
    const reader = (await subscriptionAnswer).body?.getReader()
    let read = 0
    const drained = (async () => {
      for (;;) {
        const next = await reader?.read()
        if (!next || next.done) return read
        read += next.value.byteLength
      }
    })().catch(() => read)
    seq = await flood(post, { id, type: "body", mib: 135, seq, ack })
    const total = await drained
    expect(total).toBeGreaterThan(64 * 1024 * 1024)
    expect(total).toBeLessThanOrEqual(128 * 1024 * 1024)
  }, 120_000)

  it("kills an exec above 64 MiB of output and a spawn whose caller does not read 64 MiB of it, ends an aborted command at once, and passes no redirect of a sandbox port", async () => {
    const { sessionId } = await session()
    const handle = driver.handle(sessionId)
    // The holder runs the two commands above the limit: from another process,
    // the 32 MiB limit of a slow hop could stop them first.
    const { process: held } = holder.handle(sessionId)
    await expect(
      held.exec("head -c 70000000 /dev/zero | tr '\\0' x", {
        cwd: workdir,
      }),
    ).rejects.toThrow("more output than the backend keeps")
    const unread = await held.spawn("head -c 70000000 /dev/zero | tr '\\0' x", {
      cwd: workdir,
    })
    await expect(unread.wait()).rejects.toThrow(
      "more output than the backend keeps",
    )
    const abort = new AbortController()
    const job = await handle.process.spawn("sleep 30", {
      cwd: workdir,
      signal: abort.signal,
    })
    const started = Date.now()
    abort.abort(new Error("turn ended"))
    await expect(job.wait()).rejects.toThrow("turn ended")
    expect(Date.now() - started).toBeLessThan(2_000)
    // A killed process counts for `kill -0` until its parent reaps it, so
    // the check waits up to 2 seconds for the group to go.
    const left = await handle.process.exec(
      `i=0; while kill -0 -${job.pid} 2>/dev/null && [ $i -lt 20 ]; do i=$((i+1)); sleep 0.1; done
kill -0 -${job.pid} 2>/dev/null && echo alive; echo checked`,
      { cwd: workdir },
    )
    expect(left.stdout).toBe("checked\n")
    const server = await handle.process.spawn(
      `exec node -e "require('http').createServer((q, s) => { s.writeHead(307, { location: 'http://example.com/' }); s.end() }).listen(0, '127.0.0.1', function () { console.log(this.address().port) })"`,
      { cwd: workdir },
    )
    const port = Number(
      (await server.stdout[Symbol.asyncIterator]().next()).value,
    )
    const { url } = await handle.ports.connect(port)
    const answer = await fetch(`${url}/x`, {
      method: "POST",
      body: "prompt",
      redirect: "manual",
    })
    expect(answer.status).toBe(502)
    expect(await answer.text()).toContain("redirect")
    await server.kill("SIGKILL")
  }, 60_000)

  it("closes the channel from another process: the open poll gets 410, the agent exits 0, and the row goes", async () => {
    const { sessionId, exited } = await session()
    const handle = holder.handle(sessionId)
    expect(
      (await handle.process.exec("echo up", { cwd: workdir })).stdout,
    ).toBe("up\n")
    const running = expect(
      handle.process.exec("sleep 30", { cwd: workdir }),
    ).rejects.toThrow("The sandbox channel closed")
    await driver.close(sessionId)
    await running
    expect(await exited).toBe(0)
    expect(
      await getSystemDb()
        .select()
        .from(sandboxChannels)
        .where(eq(sandboxChannels.sessionId, sessionId)),
    ).toEqual([])
    await expect(
      driver.handle(sessionId).process.exec("echo late", { cwd: workdir }),
    ).rejects.toThrow("The sandbox channel is closed")
  })
})
