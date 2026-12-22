// The session agent: the entry point of the `nitro` target of the chat
// sandbox image (ADR-082, decisions 2, 3 and 6). It replaces the AgentCore
// shim in a Nitro isolated task. The contract with the broker is in
// `apps/backend/src/domain/workspaces/nitro-contract.ts`.
//
// 1. Before its claim, the agent polls `AGENT_CONFIG_URL` once a second. A
//    404 means no claim yet. At the expiry of that URL (`X-Amz-Date` +
//    `X-Amz-Expires`) with no claim, it exits with code 4.
// 2. It reads the config strictly (code 4 on a config that fails), and it
//    puts the single-use start marker with `If-None-Match: *`, once. A 412
//    means that another party read the config first: it exits with code 3.
//    Each other failure of the PUT gives code 4, never 3: a PUT whose answer
//    was lost can have stored the marker, and a second PUT would then get a
//    412 for the agent's own marker.
// 3. It opens the command channel: an HTTP long-poll of the channel route
//    through the proxy of the channel vault (`channelProxyUrl`). Agent Vault
//    adds the bearer token of the session; the agent never sees it. Only the
//    agent holds the channel credential, in memory only: the commands get
//    the proxy of the session vault (`proxyUrl`), which has no channel rule.
//    Only the agent opens connections.
//    It runs each command that it gets, sends each result with a POST, and
//    forwards each HTTP request to a loopback port (the OpenCode server).
// 4. It exits with code 0 when the channel answers 410 (closed), 401 (no
//    session), 400 or 413 (a request that the backend never takes, so a
//    retry cannot help), or the proxy answers 407 (the vault is gone), and
//    8 hours after its claim. On a network error or another status, it tries
//    again each second.
//
// The channel (one exact path, so one callback rule of the vault). Each
// command and each batch of events arrives once and in order:
//   POST <channelUrl>  { "wait": true, "ack": n, "seq": 0, "events": [] }
//   200                { "commands": [{ "seq": n, "command": {...} }, ...] }
//   POST <channelUrl>  { "wait": false, "ack": n, "seq": m, "events": [...] }
//   200                { "commands": [] }
// The poll (`wait`) is the only path of the commands: the backend holds it
// until it has a command, or until its hold time ends. `ack` is the highest
// command seq that the agent has; the backend sends each later command again
// until a poll acknowledges it, and the agent runs each seq once. The agent
// numbers its event batches (`seq` from 1) and sends a batch again until it
// gets an answer; the backend delivers each batch seq once.
// Commands:
//   { id, type: "exec", script, user?, env?, stdin? }  sh -c script
//   { id, type: "signal", target, signal }   to the process group of an exec
//   { id, type: "http", port, method, path, headers, body? }
//   { id, type: "cancel", target }           stops an http command
// Events, each with the id of its command:
//   exec: started { pid }, stdout { data }, stderr { data }, exit { code }
//   http: head { status, headers }, body { data }, end
//   both: error { message }, instead of the last event
// `data`, `stdin` and `body` are base64.
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { Agent, request as httpRequest } from "node:http"
import { constants } from "node:os"
import { pathToFileURL } from "node:url"

// The values of nitro-contract.ts (`nitro-contract.test.ts` compares them).
export const EXIT = { ok: 0, startMarkerTaken: 3, configMissing: 4 }
export const SESSION_MAX_MS = 8 * 3600_000
export const CONFIG_MAX_BYTES = 16 * 1024
export const CONFIG_URL_ENV = "AGENT_CONFIG_URL"
export const START_MARKER_URL_ENV = "AGENT_START_MARKER_URL"
/** Where each command finds the CA of the proxy (`SANDBOX_PROXY_CA_PATH`). */
export const PROXY_CA_PATH = "/tmp/ctxpipe-proxy-ca.pem"
/** The queued event bytes above which a source pauses. */
const QUEUE_MAX_BYTES = 8 * 1024 * 1024

const delay = (ms) =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * The end of a presigned URL in ms (`X-Amz-Date` + `X-Amz-Expires`), or
 * undefined when the URL holds no valid pair.
 */
export function presignedExpiry(url) {
  const query = new URL(url).searchParams
  const date = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(
    query.get("X-Amz-Date") ?? "",
  )
  const expires = query.get("X-Amz-Expires") ?? ""
  if (!date || !/^\d{1,6}$/.test(expires)) return undefined
  const [, y, mo, d, h, mi, s] = date.map(Number)
  return Date.UTC(y, mo - 1, d, h, mi, s) + Number(expires) * 1000
}

function plainUrl(value, protocols, credentials) {
  if (typeof value !== "string") return false
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    protocols.includes(url.protocol) &&
    url.search === "" &&
    url.hash === "" &&
    (credentials
      ? url.username !== ""
      : url.username === "" && url.password === "")
  )
}

/**
 * The config, or undefined when it fails the strict parse of
 * `agentConfigSchema` (nitro-contract.ts): an extra key fails too.
 */
export function parseConfig(text) {
  if (Buffer.byteLength(text) > CONFIG_MAX_BYTES) return undefined
  let config
  try {
    config = JSON.parse(text)
  } catch {
    return undefined
  }
  if (
    typeof config !== "object" ||
    config === null ||
    Array.isArray(config) ||
    Object.keys(config).sort().join() !==
      "channelProxyUrl,channelUrl,proxyCaPem,proxyUrl,version" ||
    config.version !== 1 ||
    !plainUrl(config.proxyUrl, ["http:", "https:"], true) ||
    typeof config.proxyCaPem !== "string" ||
    config.proxyCaPem.length > 8 * 1024 ||
    !config.proxyCaPem.startsWith("-----BEGIN CERTIFICATE-----") ||
    !plainUrl(config.channelUrl, ["http:"], false) ||
    !plainUrl(config.channelProxyUrl, ["http:", "https:"], true)
  )
    return undefined
  return config
}

/**
 * The env of each command: the agent's own env without the two presigned
 * URLs, and the proxy of the session vault with the names that `openRunVault`
 * gives a Docker sandbox.
 */
function commandEnv(base, proxyUrl) {
  const {
    [CONFIG_URL_ENV]: _config,
    [START_MARKER_URL_ENV]: _marker,
    ...rest
  } = base
  const proxy = proxyUrl.replace(/\/$/, "")
  return {
    ...rest,
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NO_PROXY: "localhost,127.0.0.1",
    no_proxy: "localhost,127.0.0.1",
    NODE_USE_ENV_PROXY: "1",
    SSL_CERT_FILE: PROXY_CA_PATH,
    NODE_EXTRA_CA_CERTS: PROXY_CA_PATH,
    REQUESTS_CA_BUNDLE: PROXY_CA_PATH,
    CURL_CA_BUNDLE: PROXY_CA_PATH,
    GIT_SSL_CAINFO: PROXY_CA_PATH,
    DENO_CERT: PROXY_CA_PATH,
    GIT_HTTP_PROXY_AUTHMETHOD: "basic",
  }
}

/** The uid, gid and home of a user of /etc/passwd, or undefined. */
function passwdUser(name) {
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const [user, , uid, gid, , home] = line.split(":")
    if (user === name) return { uid: Number(uid), gid: Number(gid), home }
  }
  return undefined
}

/** Headers that belong to one connection, not to the request. */
const HOP_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

function endToEndHeaders(headers) {
  const result = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (HOP_HEADERS.has(name.toLowerCase())) continue
    if (typeof value === "string") result[name] = value
    else if (Array.isArray(value)) result[name] = value.join(", ")
  }
  return result
}

/**
 * The outgoing events, in order. A source pauses while the queue holds more
 * than `QUEUE_MAX_BYTES`, so a fast command cannot fill memory.
 */
function eventQueue() {
  const events = []
  let bytes = 0
  let wake
  const drained = new Set()
  return {
    push(event) {
      const size = JSON.stringify(event).length
      events.push({ event, size })
      bytes += size
      wake?.()
      wake = undefined
    },
    full: () => bytes > QUEUE_MAX_BYTES,
    /** Calls `resume` once, when the queue is no longer full. */
    whenDrained(resume) {
      drained.add(resume)
    },
    /**
     * The next events: at least one, up to the one that brings them to
     * 1 MiB, and at most 1,000. The channel route takes 2 MiB and 1,000.
     */
    async take() {
      while (events.length === 0)
        await new Promise((resolve) => (wake = resolve))
      const batch = []
      let size = 0
      while (
        events.length > 0 &&
        batch.length < 1_000 &&
        (batch.length === 0 || size < 1024 * 1024)
      ) {
        const next = events.shift()
        batch.push(next.event)
        size += next.size
      }
      bytes -= size
      if (bytes <= QUEUE_MAX_BYTES)
        for (const resume of drained) {
          drained.delete(resume)
          resume()
        }
      return batch
    },
  }
}

/**
 * The commands of the channel, with their events into `queue`. Each exec
 * runs as a new process group (`detached`), so a signal reaches its
 * children too. A command with no `user` runs as root, with root's home.
 */
function commandRunner(env, queue) {
  const send = (event) => queue.push(event)
  const groups = new Map()
  const requests = new Map()
  const pauseWhileFull = (stream) => {
    if (!queue.full()) return
    stream.pause()
    queue.whenDrained(() => stream.resume())
  }

  function exec(command) {
    const { id } = command
    if (typeof command.script !== "string")
      return send({ id, type: "error", message: "The script must be text" })
    const childEnv = { ...env, HOME: "/root", USER: "root", LOGNAME: "root" }
    for (const [name, value] of Object.entries(command.env ?? {}))
      if (typeof value === "string") childEnv[name] = value
    let identity = {}
    if (command.user !== undefined) {
      const user = passwdUser(command.user)
      if (!user) return send({ id, type: "error", message: "No such user" })
      identity = { uid: user.uid, gid: user.gid }
      Object.assign(childEnv, {
        HOME: user.home,
        USER: command.user,
        LOGNAME: command.user,
      })
    }
    let child
    try {
      child = spawn("sh", ["-c", command.script], {
        ...identity,
        cwd: "/",
        env: childEnv,
        detached: true,
        stdio: [
          command.stdin === undefined ? "ignore" : "pipe",
          "pipe",
          "pipe",
        ],
      })
    } catch (error) {
      return send({ id, type: "error", message: String(error) })
    }
    child.on("error", (error) => {
      groups.delete(id)
      send({ id, type: "error", message: String(error) })
    })
    if (child.pid === undefined) return
    groups.set(id, child.pid)
    send({ id, type: "started", pid: child.pid })
    for (const name of ["stdout", "stderr"])
      child[name].on("data", (chunk) => {
        send({ id, type: name, data: chunk.toString("base64") })
        pauseWhileFull(child[name])
      })
    child.on("close", (code, signal) => {
      groups.delete(id)
      send({
        id,
        type: "exit",
        code: code ?? 128 + (constants.signals[signal] ?? 9),
      })
    })
    if (child.stdin) {
      child.stdin.on("error", () => undefined)
      child.stdin.end(Buffer.from(command.stdin, "base64"))
    }
  }

  function forward(command) {
    const { id, port, method, path } = command
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      return send({ id, type: "error", message: "The port is not valid" })
    if (typeof method !== "string" || !/^[A-Z]+$/.test(method))
      return send({ id, type: "error", message: "The method is not valid" })
    if (typeof path !== "string" || !path.startsWith("/"))
      return send({ id, type: "error", message: "The path must start with /" })
    let done = false
    const finish = (event) => {
      if (done) return
      done = true
      requests.delete(id)
      send(event)
    }
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: endToEndHeaders(command.headers),
      },
      (answer) => {
        send({
          id,
          type: "head",
          status: answer.statusCode,
          headers: endToEndHeaders(answer.headers),
        })
        answer.on("data", (chunk) => {
          if (done) return
          send({ id, type: "body", data: chunk.toString("base64") })
          pauseWhileFull(answer)
        })
        answer.on("end", () => finish({ id, type: "end" }))
        answer.on("error", (error) =>
          finish({ id, type: "error", message: String(error) }),
        )
      },
    )
    upstream.on("error", (error) =>
      finish({ id, type: "error", message: String(error) }),
    )
    requests.set(id, () => {
      finish({ id, type: "error", message: "Canceled" })
      upstream.destroy()
    })
    upstream.end(
      typeof command.body === "string"
        ? Buffer.from(command.body, "base64")
        : undefined,
    )
  }

  return function run(command) {
    if (typeof command !== "object" || command === null) return
    if (typeof command.id !== "string" || !/^[0-9a-f]{32}$/.test(command.id))
      return
    if (command.type === "exec") return exec(command)
    if (command.type === "http") return forward(command)
    if (command.type === "cancel") return requests.get(command.target)?.()
    if (command.type === "signal") {
      const group = groups.get(command.target)
      if (group === undefined) return
      try {
        process.kill(-group, command.signal)
      } catch {
        // The group ended, or the signal is not valid.
      }
      return
    }
    send({ id: command.id, type: "error", message: "Unknown command" })
  }
}

/** A thrown status that ends the agent. */
class ChannelEnded extends Error {}

/**
 * One POST to the channel through the proxy of the channel vault. Node
 * sends the `http:` target in absolute form to the proxy, with the channel
 * credential as its Proxy-Authorization (`proxyEnv`).
 */
function channelPoster(config) {
  const agent = new Agent({
    proxyEnv: { HTTP_PROXY: config.channelProxyUrl },
    keepAlive: true,
  })
  return (body, timeoutMs) =>
    new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify(body))
      const request = httpRequest(
        config.channelUrl,
        {
          agent,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": payload.length,
          },
          timeout: timeoutMs,
        },
        (answer) => {
          const chunks = []
          let size = 0
          answer.on("data", (chunk) => {
            size += chunk.length
            // The backend sends at most 32 MiB of commands in one answer.
            if (size > 64 * 1024 * 1024) {
              request.destroy(new Error("The channel answer is too large"))
              return
            }
            chunks.push(chunk)
          })
          answer.on("error", reject)
          answer.on("end", () => {
            const status = answer.statusCode
            if ([400, 401, 407, 410, 413].includes(status))
              return reject(new ChannelEnded(`The channel answered ${status}`))
            if (status !== 200)
              return reject(new Error(`The channel answered ${status}`))
            try {
              const { commands } = JSON.parse(Buffer.concat(chunks).toString())
              resolve(Array.isArray(commands) ? commands : [])
            } catch (error) {
              reject(error)
            }
          })
        },
      )
      request.on("timeout", () =>
        request.destroy(new Error("The channel did not answer")),
      )
      request.on("error", reject)
      request.end(payload)
    })
}

/** Run the channel until it ends, or until `deadline`. */
async function runChannel(config, env, deadline) {
  const post = channelPoster(config)
  const queue = eventQueue()
  const run = commandRunner(env, queue)
  let received = 0
  let ended
  const stop = new Promise((resolve) => (ended = resolve))
  const loop = async (step) => {
    while (Date.now() < deadline) {
      try {
        await step()
      } catch (error) {
        if (error instanceof ChannelEnded) return ended(EXIT.ok)
        await delay(1_000)
      }
    }
    ended(EXIT.ok)
  }
  // The poll: the only path of the commands. Its timeout is longer than the
  // hold time of the backend (120 s).
  void loop(async () => {
    const answer = await post(
      { wait: true, ack: received, seq: 0, events: [] },
      150_000,
    )
    for (const { seq, command } of answer) {
      if (!Number.isInteger(seq) || seq <= received) continue
      received = seq
      run(command)
    }
  })
  // The sender: each batch, in order, until the backend answers it.
  let seq = 0
  let batch
  void loop(async () => {
    if (!batch) {
      batch = await queue.take()
      seq += 1
    }
    await post({ wait: false, ack: received, seq, events: batch }, 30_000)
    batch = undefined
  })
  const timer = setTimeout(() => ended(EXIT.ok), deadline - Date.now())
  const code = await stop
  clearTimeout(timer)
  return code
}

/**
 * GET of the config, bounded by `expiry`: its text, `null` while it does not
 * exist (or on a failure), or `false` for an object above the size limit.
 */
async function readConfig(url, expiry) {
  // One deadline for the answer and its body: a body that stalls ends at
  // the expiry too.
  const signal = AbortSignal.timeout(
    Math.max(1, Math.min(10_000, expiry - Date.now())),
  )
  const response = await fetch(url, { signal }).catch(() => undefined)
  if (response?.status !== 200) {
    await response?.body?.cancel().catch(() => undefined)
    return null
  }
  const chunks = []
  let size = 0
  try {
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > CONFIG_MAX_BYTES) {
        await response.body.cancel().catch(() => undefined)
        return false
      }
      chunks.push(chunk)
    }
  } catch {
    return null
  }
  return Buffer.concat(chunks).toString("utf8")
}

/**
 * Write the CA of the proxy for the commands. A new file, then a rename: the
 * rename replaces a link at the path, and never writes through it.
 */
function writeProxyCa(caPem) {
  const temporary = `${PROXY_CA_PATH}.${randomBytes(8).toString("hex")}`
  writeFileSync(temporary, `${caPem.trim()}\n`, { mode: 0o644, flag: "wx" })
  renameSync(temporary, PROXY_CA_PATH)
}

/** The agent from its env. It gives the exit code. */
export async function sessionAgent(env = process.env) {
  const configUrl = env[CONFIG_URL_ENV]
  const markerUrl = env[START_MARKER_URL_ENV]
  const expiry = configUrl ? presignedExpiry(configUrl) : undefined
  if (!configUrl || !markerUrl || expiry === undefined)
    return EXIT.configMissing
  let text = null
  while (text === null) {
    if (Date.now() >= expiry) return EXIT.configMissing
    text = await readConfig(configUrl, expiry)
    if (text === null) await delay(Math.min(1_000, expiry - Date.now()))
  }
  // A config that came after the expiry is not a claim.
  if (Date.now() >= expiry) return EXIT.configMissing
  const claimedAt = Date.now()
  const config = text === false ? undefined : parseConfig(text)
  if (!config) return EXIT.configMissing
  const marker = await fetch(markerUrl, {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: "",
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined)
  await marker?.body?.cancel().catch(() => undefined)
  if (marker?.status === 412) return EXIT.startMarkerTaken
  if (!marker?.ok) return EXIT.configMissing
  writeProxyCa(config.proxyCaPem)
  return runChannel(
    config,
    commandEnv(env, config.proxyUrl),
    claimedAt + SESSION_MAX_MS,
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exit(await sessionAgent())
