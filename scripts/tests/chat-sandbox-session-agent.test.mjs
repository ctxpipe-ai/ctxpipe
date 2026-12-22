import assert from "node:assert/strict"
import { createServer, request as httpRequest } from "node:http"
import { test } from "node:test"

import {
  EXIT,
  parseConfig,
  presignedExpiry,
  sessionAgent,
} from "../chat-sandbox/session-agent.mjs"

const listen = (server) =>
  new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
  )

const readBody = async (request) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks).toString()
}

const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"

/** `X-Amz-Date` and `X-Amz-Expires` that end `seconds` from now. */
function signedQuery(seconds) {
  const date = new Date(Math.floor(Date.now() / 1000) * 1000)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "")
  return `X-Amz-Date=${date}&X-Amz-Expires=${seconds}`
}

/**
 * A fake S3 bucket for one pool task: the config is there after `claim`, and
 * the start marker is put once (`If-None-Match: *`).
 */
async function fakeBucket() {
  const bucket = {
    config: undefined,
    marker: false,
    configGets: 0,
    markerPuts: [],
    /** The GET of the config never answers. */
    stall: false,
    /** The GET of the config sends its head and part of its body, then stops. */
    stallBody: false,
    /** The PUT of the marker stores it, and its answer is lost. */
    loseMarkerAnswer: false,
  }
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://s3").pathname
    if (request.method === "GET" && path === "/task/config.json") {
      bucket.configGets += 1
      if (bucket.stall) return
      if (bucket.stallBody) {
        response.writeHead(200, { "content-length": "100" })
        return response.write("{")
      }
      if (bucket.config === undefined) return response.writeHead(404).end()
      return response.writeHead(200).end(bucket.config)
    }
    if (request.method === "PUT" && path === "/task/start") {
      await readBody(request)
      bucket.markerPuts.push(request.headers["if-none-match"])
      if (bucket.marker) return response.writeHead(412).end()
      bucket.marker = true
      if (bucket.loseMarkerAnswer) return request.socket.destroy()
      return response.writeHead(200).end()
    }
    response.writeHead(400).end()
  })
  const port = await listen(server)
  return {
    bucket,
    env: (seconds = 600) => ({
      PATH: process.env.PATH,
      AGENT_CONFIG_URL: `http://127.0.0.1:${port}/task/config.json?${signedQuery(seconds)}`,
      AGENT_START_MARKER_URL: `http://127.0.0.1:${port}/task/start?${signedQuery(seconds)}`,
    }),
    close: () => server.close(),
  }
}

/**
 * A stand-in for the proxy of a run vault: it takes requests in absolute
 * form with the session credential, and it adds the bearer token on the
 * channel path, as a callback rule does. `status` makes it refuse.
 */
async function fakeProxy(session, token) {
  const proxy = { status: undefined, seen: [] }
  const server = createServer((request, response) => {
    proxy.seen.push(request.url)
    const credential = `Basic ${Buffer.from(`${session}:`).toString("base64")}`
    if (request.headers["proxy-authorization"] !== credential)
      return response.writeHead(407).end()
    if (proxy.status) return response.writeHead(proxy.status).end()
    const target = new URL(request.url)
    const headers = { ...request.headers, authorization: `Bearer ${token}` }
    delete headers["proxy-authorization"]
    const upstream = httpRequest(
      target,
      { method: request.method, headers },
      (answer) => {
        response.writeHead(answer.statusCode, answer.headers)
        answer.pipe(response)
      },
    )
    upstream.on("error", () => response.destroy())
    request.pipe(upstream)
  })
  const port = await listen(server)
  return {
    proxy,
    url: `http://${session}@127.0.0.1:${port}`,
    close: () => server.close(),
  }
}

/**
 * A fake channel route: it answers each poll with the next queued command
 * list (with a seq for each command), or `{ commands: [] }`, and it keeps
 * each event and each request body.
 */
async function fakeChannel(token) {
  const channel = {
    queued: [],
    events: [],
    bodies: [],
    polls: 0,
    seq: 0,
    status: undefined,
    waiters: [],
  }
  const server = createServer(async (request, response) => {
    const body = JSON.parse(await readBody(request))
    if (request.headers.authorization !== `Bearer ${token}`)
      return response.writeHead(401).end()
    if (channel.status) return response.writeHead(channel.status).end()
    channel.bodies.push(body)
    channel.events.push(...body.events)
    for (const waiter of channel.waiters.splice(0)) waiter()
    if (body.wait) channel.polls += 1
    const commands = body.wait
      ? (channel.queued.shift() ?? []).map((command) => ({
          seq: (channel.seq += 1),
          command,
        }))
      : []
    if (body.wait && commands.length === 0)
      await new Promise((resolve) => setTimeout(resolve, 50))
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ commands }))
  })
  const port = await listen(server)
  return {
    channel,
    url: `http://127.0.0.1:${port}/sandbox-channel/v1`,
    /** The events of one command, up to its last event. */
    async eventsOf(id, last) {
      for (;;) {
        const events = channel.events.filter((event) => event.id === id)
        if (events.some((event) => last.includes(event.type))) return events
        await new Promise((resolve) => channel.waiters.push(resolve))
      }
    },
    close: () => server.close(),
  }
}

const id = (n) => n.toString(16).padStart(32, "0")
const decoded = (events, type) =>
  events
    .filter((event) => event.type === type)
    .map((event) => Buffer.from(event.data, "base64").toString())
    .join("")

test("presignedExpiry reads X-Amz-Date and X-Amz-Expires", () => {
  assert.equal(
    presignedExpiry(
      "https://b.s3.us-west-2.amazonaws.com/k?X-Amz-Date=20261221T100000Z&X-Amz-Expires=18000",
    ),
    Date.UTC(2026, 11, 21, 15, 0, 0),
  )
  assert.equal(
    presignedExpiry("https://b.s3.amazonaws.com/k?X-Amz-Expires=1"),
    undefined,
  )
})

test("parseConfig is strict", () => {
  const config = {
    version: 1,
    proxyUrl: "http://session@vault:14322",
    proxyCaPem: CA,
    channelUrl: "http://backend:14330/sandbox-channel/v1",
    channelProxyUrl: "http://channel@vault:14322",
  }
  assert.deepEqual(parseConfig(JSON.stringify(config)), config)
  for (const bad of [
    { ...config, repository: "x" },
    { ...config, version: 2 },
    { ...config, proxyUrl: "http://vault:14322" },
    { ...config, channelUrl: "http://user@backend:14330/x" },
    { ...config, channelUrl: "http://backend:14330/x?q=1" },
    { ...config, proxyCaPem: "not a certificate" },
    { ...config, channelProxyUrl: "http://vault:14322" },
    { ...config, channelProxyUrl: undefined },
  ])
    assert.equal(parseConfig(JSON.stringify(bad)), undefined)
  assert.equal(parseConfig("x".repeat(17 * 1024)), undefined)
})

test("the agent waits for its claim, puts the start marker, runs commands and HTTP requests over the channel, and exits when the channel closes", async () => {
  const s3 = await fakeBucket()
  const channel = await fakeChannel("session-token")
  const proxy = await fakeProxy("session", "session-token")
  const opencode = createServer(async (request, response) => {
    response.end(
      `pong ${request.method} ${request.url} ${await readBody(request)}`,
    )
  })
  const opencodePort = await listen(opencode)
  try {
    const exited = sessionAgent(s3.env())
    // Before the claim the config is not there: the agent polls each second.
    while (s3.bucket.configGets < 2)
      await new Promise((r) => setTimeout(r, 100))
    assert.equal(channel.channel.polls, 0)
    // The commands get the proxy of the session vault; only the agent has the
    // proxy of the channel vault.
    const turnProxy = "http://turn@127.0.0.1:9"
    s3.bucket.config = JSON.stringify({
      version: 1,
      proxyUrl: turnProxy,
      proxyCaPem: CA,
      channelUrl: channel.url,
      channelProxyUrl: proxy.url,
    })
    channel.channel.queued.push([
      {
        id: id(1),
        type: "exec",
        script: `echo "out $HTTPS_PROXY $SSL_CERT_FILE"; echo err >&2; cat; env | grep -c '${new URL(proxy.url).username}@' ; test -z "$AGENT_CONFIG_URL" && exit 7`,
        stdin: Buffer.from("from stdin\n").toString("base64"),
      },
      {
        id: id(2),
        type: "http",
        port: opencodePort,
        method: "POST",
        path: "/session?x=1",
        headers: { "content-type": "text/plain" },
        body: Buffer.from("hello").toString("base64"),
      },
    ])
    const exec = await channel.eventsOf(id(1), ["exit", "error"])
    assert.equal(exec[0].type, "started")
    assert.equal(
      decoded(exec, "stdout"),
      `out ${turnProxy} /tmp/ctxpipe-proxy-ca.pem\nfrom stdin\n0\n`,
    )
    assert.equal(decoded(exec, "stderr"), "err\n")
    assert.deepEqual(exec.at(-1), { id: id(1), type: "exit", code: 7 })
    const http = await channel.eventsOf(id(2), ["end", "error"])
    assert.equal(http[0].type, "head")
    assert.equal(http[0].status, 200)
    assert.equal(decoded(http, "body"), "pong POST /session?x=1 hello")
    // A command that comes again (its poll answer was lost) runs once.
    channel.channel.seq -= 1
    channel.channel.queued.push([
      { id: id(5), type: "exec", script: "echo again" },
    ])
    channel.channel.queued.push([
      { id: id(6), type: "exec", script: "echo once" },
    ])
    await channel.eventsOf(id(6), ["exit"])
    assert.equal(channel.channel.events.filter((e) => e.id === id(5)).length, 0)
    // Each poll acknowledges the commands that the agent has, and the event
    // batches are numbered from 1.
    const polls = channel.channel.bodies.filter((body) => body.wait)
    assert.equal(polls.at(-1).ack, channel.channel.seq)
    const batches = channel.channel.bodies.filter((body) => !body.wait)
    assert.deepEqual(
      batches.map((body) => body.seq),
      batches.map((_body, index) => index + 1),
    )
    assert.deepEqual(s3.bucket.markerPuts, ["*"])
    // Each channel request went through the proxy, in absolute form.
    assert.ok(proxy.proxy.seen.length > 0)
    assert.ok(proxy.proxy.seen.every((url) => url === channel.url))
    channel.channel.status = 410
    assert.equal(await exited, EXIT.ok)
  } finally {
    s3.close()
    channel.close()
    proxy.close()
    opencode.close()
  }
})

test("a signal reaches the process group of a command, and a cancel stops an HTTP request", async () => {
  const s3 = await fakeBucket()
  const channel = await fakeChannel("t")
  const proxy = await fakeProxy("s", "t")
  const slow = createServer((_request, response) => {
    response.writeHead(200)
    response.write("first")
  })
  const slowPort = await listen(slow)
  try {
    s3.bucket.config = JSON.stringify({
      version: 1,
      proxyUrl: proxy.url,
      proxyCaPem: CA,
      channelUrl: channel.url,
      channelProxyUrl: proxy.url,
    })
    const exited = sessionAgent(s3.env())
    channel.channel.queued.push([
      { id: id(1), type: "exec", script: "sh -c 'sleep 300' & sleep 300" },
      {
        id: id(2),
        type: "http",
        port: slowPort,
        method: "GET",
        path: "/event",
        headers: {},
      },
    ])
    await channel.eventsOf(id(1), ["started"])
    await channel.eventsOf(id(2), ["body"])
    channel.channel.queued.push([
      { id: id(3), type: "signal", target: id(1), signal: "SIGKILL" },
      { id: id(4), type: "cancel", target: id(2) },
    ])
    assert.deepEqual((await channel.eventsOf(id(1), ["exit"])).at(-1), {
      id: id(1),
      type: "exit",
      code: 137,
    })
    assert.deepEqual((await channel.eventsOf(id(2), ["error", "end"])).at(-1), {
      id: id(2),
      type: "error",
      message: "Canceled",
    })
    proxy.proxy.status = 407
    assert.equal(await exited, EXIT.ok)
  } finally {
    s3.close()
    channel.close()
    proxy.close()
    slow.close()
  }
})

test("the agent sends at most 1,000 events in one POST, and ends when the channel refuses a request with 400", async () => {
  const s3 = await fakeBucket()
  const channel = await fakeChannel("t")
  const proxy = await fakeProxy("s", "t")
  try {
    s3.bucket.config = JSON.stringify({
      version: 1,
      proxyUrl: proxy.url,
      proxyCaPem: CA,
      channelUrl: channel.url,
      channelProxyUrl: proxy.url,
    })
    const exited = sessionAgent(s3.env())
    // Each unknown command gives one error event at once.
    const count = 15_000
    channel.channel.queued.push(
      Array.from({ length: count }, (_value, n) => ({
        id: id(n + 1),
        type: "nope",
      })),
    )
    while (channel.channel.events.length < count)
      await new Promise((resolve) => channel.channel.waiters.push(resolve))
    channel.channel.status = 400
    assert.equal(await exited, EXIT.ok)
    const batches = channel.channel.bodies.filter((body) => !body.wait)
    assert.ok(batches.length >= 2)
    assert.ok(batches.every((body) => body.events.length <= 1_000))
  } finally {
    s3.close()
    channel.close()
    proxy.close()
  }
})

test("a start marker that is already there gives exit code 3, and no channel request", async () => {
  const s3 = await fakeBucket()
  const channel = await fakeChannel("t")
  try {
    s3.bucket.marker = true
    s3.bucket.config = JSON.stringify({
      version: 1,
      proxyUrl: "http://s@127.0.0.1:9",
      proxyCaPem: CA,
      channelUrl: channel.url,
      channelProxyUrl: "http://s@127.0.0.1:9",
    })
    assert.equal(await sessionAgent(s3.env()), EXIT.startMarkerTaken)
    assert.equal(channel.channel.polls, 0)
  } finally {
    s3.close()
    channel.close()
  }
})

test("with no claim, the agent exits with code 4 at the expiry of its config URL", async () => {
  const s3 = await fakeBucket()
  try {
    const started = Date.now()
    assert.equal(await sessionAgent(s3.env(2)), EXIT.configMissing)
    assert.ok(Date.now() - started < 4_000)
    assert.ok(s3.bucket.configGets >= 1)
    assert.equal(s3.bucket.markerPuts.length, 0)
  } finally {
    s3.close()
  }
})

test("a config that fails the strict parse gives exit code 4 and puts no start marker", async () => {
  const s3 = await fakeBucket()
  try {
    s3.bucket.config = JSON.stringify({
      version: 1,
      proxyUrl: "http://s@vault:1",
      proxyCaPem: CA,
      channelUrl: "http://backend:1/c",
      channelProxyUrl: "http://c@vault:1",
      repository: "acme/repo",
    })
    assert.equal(await sessionAgent(s3.env()), EXIT.configMissing)
    assert.equal(s3.bucket.markerPuts.length, 0)
  } finally {
    s3.close()
  }
})

test("a start marker PUT whose answer is lost gives exit code 4, not 3, and the agent puts it once", async () => {
  const s3 = await fakeBucket()
  try {
    s3.bucket.loseMarkerAnswer = true
    s3.bucket.config = JSON.stringify({
      version: 1,
      proxyUrl: "http://s@127.0.0.1:9",
      proxyCaPem: CA,
      channelUrl: "http://127.0.0.1:9/c",
      channelProxyUrl: "http://s@127.0.0.1:9",
    })
    assert.equal(await sessionAgent(s3.env()), EXIT.configMissing)
    assert.deepEqual(s3.bucket.markerPuts, ["*"])
  } finally {
    s3.close()
  }
})

test("a config GET that never answers ends at the expiry of the URL with exit code 4", async () => {
  const s3 = await fakeBucket()
  try {
    s3.bucket.stall = true
    const started = Date.now()
    assert.equal(await sessionAgent(s3.env(2)), EXIT.configMissing)
    assert.ok(Date.now() - started < 4_000)
  } finally {
    s3.close()
  }
})

test("a config body that stops after its head ends at the expiry of the URL with exit code 4, and puts no start marker", async () => {
  const s3 = await fakeBucket()
  try {
    s3.bucket.stallBody = true
    const started = Date.now()
    assert.equal(await sessionAgent(s3.env(2)), EXIT.configMissing)
    assert.ok(Date.now() - started < 4_000)
    assert.equal(s3.bucket.markerPuts.length, 0)
  } finally {
    s3.close()
  }
})

test("a config above 16 KiB gives exit code 4 and puts no start marker", async () => {
  const s3 = await fakeBucket()
  try {
    s3.bucket.config = "x".repeat(17 * 1024)
    assert.equal(await sessionAgent(s3.env()), EXIT.configMissing)
    assert.equal(s3.bucket.markerPuts.length, 0)
  } finally {
    s3.close()
  }
})
