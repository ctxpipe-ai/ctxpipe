import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { Task } from "@aws-sdk/client-ecs"
import type { SandboxHandle } from "@tanstack/ai-sandbox"
import { config } from "dotenv"
import { eq, sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { closeDb, getSystemDb, initDb } from "../../db/client.js"
import { agentSandboxPoolTasks } from "../../db/schema/agent_sandbox_pool.js"
import { type AgentConfig, agentConfigSchema } from "./nitro-contract.js"
import {
  type NitroChannel,
  nitroSandboxProvider,
  nitroTarget,
  poolTick,
  sweepAgentTasks,
} from "./nitro-sandboxes.js"
import describeExit3 from "./recordings/ecs/describetasks-exit3.json" with { type: "json" }
import describeRunning from "./recordings/ecs/describetasks-running.json" with { type: "json" }
import describeStopped from "./recordings/ecs/describetasks-stopped-by-user.json" with { type: "json" }
import runTaskAnswer from "./recordings/ecs/runtask.json" with { type: "json" }

/**
 * The broker of the nitro provider against a real Postgres. msw answers ECS,
 * S3 (an object store in memory that keeps the `If-None-Match: *` rule of
 * S3, with the answers of a role that has `s3:ListBucket`, so a missing key
 * gives 404), the Lambda that starts a preview task, the container
 * credentials endpoint, and Agent Vault. The RunTask and DescribeTasks
 * answers are recorded from the index-run stack of ADR-081 (the same
 * platform and API), with the container and family names of the agent
 * task. Each other AWS answer is written by hand and marked so: no agent
 * stack exists yet (CTX-2087); the trap run of CTX-2090 records them. A fake session agent
 * polls its config URL and puts its start marker, as the agent in the image
 * does (CTX-2088).
 */
const __dirname = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(__dirname, "../../../.env.local") })

const region = "us-west-2"
const bucket = "agent-config-test"
const s3Host = `https://${bucket}.s3.${region}.amazonaws.com`
const vaultAddress = "http://agent-vault.test:14321"
const amzJson = { "content-type": "application/x-amz-json-1.1" }
const caPem = "-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----"
const proxyUrl = "http://session:proxy-secret@10.0.9.9:14322"
const channelUrl = "http://10.0.1.5:14330/sandbox-channel/v1"

type FakeTask = {
  arn: string
  /** Epoch seconds, as ECS gives it. */
  createdAt?: number
  /** DescribeTasks answers MISSING, as ECS can just after a start. */
  hidden?: boolean
  /** The task has no container of the agent name. */
  noAgentContainer?: boolean
  status: "PROVISIONING" | "RUNNING" | "STOPPED"
  exitCode?: number
  env: Record<string, string>
  /** The config that the fake agent read. */
  config?: AgentConfig
  /** The fake agent does not poll. */
  paused?: boolean
}

const ecs = {
  tasks: new Map<string, FakeTask>(),
  runTaskBodies: [] as Array<Record<string, unknown>>,
  stopped: [] as string[],
  /** A new task runs at once, and its agent polls its config. */
  autoRun: true,
}
let objects = new Map<string, string>()
let configPuts: Array<{ key: string; ifNoneMatch: string | null }> = []
let invokes: Array<Record<string, unknown>> = []
let vaultsDeleted: string[] = []
let credentialFetches = 0
/** The HEADs of a start marker that answer before S3 answers 500. */
let markerHeadsBeforeError = Infinity
let vaultDeleteErrors = 0
let credentialHours = 6
let taskCount = 0

/** The answer of DescribeTasks for one fake task, from a recording. */
function describedTask(task: FakeTask): Task {
  const recording =
    task.status === "PROVISIONING"
      ? runTaskAnswer
      : task.status === "RUNNING"
        ? describeRunning
        : task.exitCode === 3
          ? describeExit3
          : describeStopped
  const answer = structuredClone(recording.tasks[0]) as unknown as Task
  answer.taskArn = task.arn
  ;(answer as { createdAt: unknown }).createdAt = task.createdAt
  for (const container of answer.containers ?? []) container.taskArn = task.arn
  if (task.noAgentContainer) answer.containers = []
  return answer
}

/** The fake session agent of a task: it polls its config URL. */
async function runAgent(task: FakeTask): Promise<void> {
  while (task.status === "RUNNING") {
    if (task.paused) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      continue
    }
    const response = await fetch(task.env.AGENT_CONFIG_URL ?? "")
    if (response.ok) {
      const parsed = agentConfigSchema.safeParse(await response.json())
      if (!parsed.success) {
        task.status = "STOPPED"
        task.exitCode = 4
        return
      }
      task.config = parsed.data
      const marker = await fetch(task.env.AGENT_START_MARKER_URL ?? "", {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: "",
      })
      if (marker.status === 412) {
        task.status = "STOPPED"
        task.exitCode = 3
      }
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
}

function startFakeTask(env: Record<string, string>, ageSeconds = 0) {
  taskCount += 1
  const task: FakeTask = {
    arn: `arn:aws:ecs:${region}:000000000000:task/agent-sessions/${String(taskCount).padStart(32, "0")}`,
    createdAt: Date.now() / 1000 - ageSeconds,
    status: ecs.autoRun ? "RUNNING" : "PROVISIONING",
    env,
  }
  ecs.tasks.set(task.arn, task)
  if (ecs.autoRun) void runAgent(task)
  return task
}

const s3Key = (request: Request) =>
  decodeURIComponent(new URL(request.url).pathname.slice(1))

useMswServer(
  http.get("http://169.254.170.2/v2/credentials/test", () => {
    credentialFetches += 1
    return HttpResponse.json({
      AccessKeyId: `ASIATESTKEY${credentialFetches}`,
      SecretAccessKey: "test-secret",
      Token: "test-token",
      Expiration: new Date(
        Date.now() + credentialHours * 3600_000,
      ).toISOString(),
    })
  }),
  http.post(`https://ecs.${region}.amazonaws.com/`, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1] ?? ""
    const body = (await request.json()) as Record<string, unknown>
    if (action === "RunTask") {
      ecs.runTaskBodies.push(body)
      const overrides = body.overrides as {
        containerOverrides: Array<{
          environment: Array<{ name: string; value: string }>
        }>
      }
      const env = Object.fromEntries(
        (overrides.containerOverrides[0]?.environment ?? []).map((entry) => [
          entry.name,
          entry.value,
        ]),
      )
      const task = startFakeTask(env)
      return HttpResponse.json(
        { failures: [], tasks: [describedTask(task)] },
        { headers: amzJson },
      )
    }
    if (action === "DescribeTasks") {
      const arns = body.tasks as string[]
      return HttpResponse.json(
        {
          // Written by hand: the MISSING failure of an unknown task.
          failures: arns
            .filter((arn) => !ecs.tasks.get(arn) || ecs.tasks.get(arn)?.hidden)
            .map((arn) => ({ arn, reason: "MISSING" })),
          tasks: arns.flatMap((arn) => {
            const task = ecs.tasks.get(arn)
            return task && !task.hidden ? [describedTask(task)] : []
          }),
        },
        { headers: amzJson },
      )
    }
    if (action === "StopTask") {
      const task = ecs.tasks.get(String(body.task))
      ecs.stopped.push(String(body.task))
      if (task) task.status = "STOPPED"
      return HttpResponse.json(
        { task: task ? describedTask(task) : {} },
        { headers: amzJson },
      )
    }
    // Written by hand: the shape of the ListTasks answer.
    if (action === "ListTasks")
      return HttpResponse.json(
        {
          taskArns: [...ecs.tasks.values()]
            .filter((task) => task.status !== "STOPPED")
            .map((task) => task.arn),
        },
        { headers: amzJson },
      )
    return HttpResponse.json(
      { message: `unexpected ${action}` },
      { status: 400 },
    )
  }),
  http.post(
    `https://lambda.${region}.amazonaws.com/2015-03-31/functions/:name/invocations`,
    async ({ request }) => {
      const payload = (await request.json()) as Record<string, string>
      invokes.push(payload)
      const task = startFakeTask({
        AGENT_CONFIG_URL: payload.configUrl ?? "",
        AGENT_START_MARKER_URL: payload.startMarkerUrl ?? "",
      })
      // Written by hand: the answer of the start function of CTX-2087.
      return HttpResponse.json({ taskArn: task.arn })
    },
  ),
  http.put(`${s3Host}/*`, async ({ request }) => {
    const key = s3Key(request)
    const ifNoneMatch = request.headers.get("if-none-match")
    if (key.endsWith("/config.json")) configPuts.push({ key, ifNoneMatch })
    // Written by hand: the 412 of a conditional write (a failure state).
    if (ifNoneMatch === "*" && objects.has(key))
      return new HttpResponse(
        "<Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>",
        { status: 412, headers: { "content-type": "application/xml" } },
      )
    objects.set(key, await request.text())
    return new HttpResponse(null, { status: 200, headers: { etag: '"e"' } })
  }),
  http.get(`${s3Host}/*`, ({ request }) => {
    const body = objects.get(s3Key(request))
    // Written by hand: the 404 of a missing key.
    if (body === undefined)
      return new HttpResponse(
        "<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>",
        { status: 404, headers: { "content-type": "application/xml" } },
      )
    return new HttpResponse(body, {
      headers: { "content-type": "application/json" },
    })
  }),
  http.head(`${s3Host}/*`, ({ request }) => {
    const key = s3Key(request)
    if (key.endsWith("/start") && markerHeadsBeforeError-- <= 0)
      return new HttpResponse(null, { status: 500 })
    return objects.has(key)
      ? new HttpResponse(null, { status: 200 })
      : new HttpResponse(null, { status: 404 })
  }),
  http.delete(`${s3Host}/*`, ({ request }) => {
    objects.delete(s3Key(request))
    return new HttpResponse(null, { status: 204 })
  }),
  http.post(`${s3Host}/`, async ({ request }) => {
    for (const match of (await request.text()).matchAll(/<Key>([^<]+)<\/Key>/g))
      objects.delete(match[1] ?? "")
    // Written by hand: a DeleteObjects answer with no error.
    return new HttpResponse(
      '<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>',
      { headers: { "content-type": "application/xml" } },
    )
  }),
  http.post(`${vaultAddress}/v1/auth/login`, () =>
    HttpResponse.json({ token: "owner-token" }),
  ),
  http.delete(`${vaultAddress}/v1/vaults/:name`, ({ params }) => {
    if (vaultDeleteErrors-- > 0)
      return HttpResponse.json({ error: "unavailable" }, { status: 503 })
    vaultsDeleted.push(String(params.name))
    return HttpResponse.json({})
  }),
)

function fakeChannel() {
  const channel = {
    opened: [] as string[],
    closed: [] as string[],
    /** The first channel poll of each session. */
    polls: new Map<string, Date>(),
    open: async ({ sessionId }: { sessionId: string }) => {
      channel.opened.push(sessionId)
      return { channelUrl }
    },
    handle: (sessionId: string) => ({ id: sessionId }) as SandboxHandle,
    firstPolls: async (ids: string[]) =>
      new Map([...channel.polls].filter(([id]) => ids.includes(id))),
    close: async (sessionId: string) => {
      channel.closed.push(sessionId)
    },
  }
  return channel satisfies NitroChannel
}

const vaultAccess = {
  address: vaultAddress,
  ownerPassword: async () => "owner-password",
}

function provider(
  channel: NitroChannel,
  vaultName = "ctxpipe-run-test",
  target = nitroTarget(),
) {
  return nitroSandboxProvider({
    target,
    channel,
    vaultAccess,
    vault: {
      name: vaultName,
      env: { HTTPS_PROXY: proxyUrl },
      caPem,
      addRules: async () => undefined,
    },
  })
}

const rows = () => getSystemDb().select().from(agentSandboxPoolTasks)

/** Moves the claim of the session back by `ms`. */
async function claimedBefore(sessionId: string, ms: number) {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ claimedAt: new Date(Date.now() - ms) })
    .where(eq(agentSandboxPoolTasks.sessionId, sessionId))
}

/** The first channel poll of the session, `ms` after its claim. */
async function polledAfter(
  channel: ReturnType<typeof fakeChannel>,
  sessionId: string,
  ms: number,
) {
  const row = await claimedRow(sessionId)
  channel.polls.set(sessionId, new Date((row?.claimedAt?.getTime() ?? 0) + ms))
}

/** Runs the pool loop until `done` holds, at most 10 s. */
async function tickUntil(
  done: () => Promise<boolean> | boolean,
  target = nitroTarget(),
): Promise<void> {
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    await poolTick(target)
    if (await done()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error("The pool loop did not reach the state in 10 s")
}

const readyRows = async () =>
  (await rows()).filter((row) => row.state === "ready")

/** Runs the pool loop in the background while `work` runs. */
async function withPoolLoop<T>(work: () => Promise<T>): Promise<T> {
  let running = true
  const loop = (async () => {
    while (running) {
      await poolTick(nitroTarget())
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })()
  try {
    return await work()
  } finally {
    running = false
    await loop
  }
}

function urlParams(url: string | undefined) {
  return new URL(url ?? "").searchParams
}

describe("nitro sandbox provider (Postgres)", () => {
  beforeAll(() => {
    const connectionString = process.env.DATABASE_URL
    if (!connectionString) throw new Error("DATABASE_URL is required")
    initDb(connectionString)
  })

  afterAll(async () => {
    await getSystemDb().execute(sql`delete from agent_sandbox_pool_tasks`)
    await getSystemDb().execute(sql`delete from agent_sandbox_waits`)
    await closeDb()
  })

  beforeEach(async () => {
    await getSystemDb().execute(sql`delete from agent_sandbox_pool_tasks`)
    await getSystemDb().execute(sql`delete from agent_sandbox_waits`)
    // The fake agents of the tasks of the last test stop.
    for (const task of ecs.tasks.values()) task.status = "STOPPED"
    ecs.tasks.clear()
    ecs.runTaskBodies = []
    ecs.stopped = []
    ecs.autoRun = true
    objects = new Map()
    configPuts = []
    invokes = []
    vaultsDeleted = []
    credentialFetches = 0
    credentialHours = 6
    markerHeadsBeforeError = Infinity
    vaultDeleteErrors = 0
    for (const [name, value] of Object.entries({
      AWS_REGION: region,
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/test",
      AWS_CONFIG_FILE: "/nonexistent/aws-config",
      AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/aws-credentials",
      AGENT_SANDBOX_CLUSTER: "agent-sessions",
      AGENT_SANDBOX_TASK_FAMILY: "agent-session",
      AGENT_SANDBOX_BUCKET: bucket,
      AGENT_SANDBOX_CAPACITY_PROVIDER: "index-runs-nitro",
      AGENT_SANDBOX_SUBNET: "subnet-0agent",
      AGENT_SANDBOX_SECURITY_GROUP: "sg-0agent",
      AGENT_SANDBOX_POOL_SIZE: "1",
    }))
      vi.stubEnv(name, value)
    for (const name of [
      "AWS_PROFILE",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_ENDPOINT_URL",
      "AWS_ENDPOINT_URL_S3",
      "AGENT_SANDBOX_RUN_FUNCTION",
    ])
      vi.stubEnv(name, undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("runs each pool task with the agent security group only, in the agent subnet, with no public address and no role override", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)

    expect(ecs.runTaskBodies).toHaveLength(1)
    const body = ecs.runTaskBodies[0] ?? {}
    const [row] = await rows()
    expect(body).toEqual({
      cluster: "agent-sessions",
      taskDefinition: "agent-session",
      count: 1,
      capacityProviderStrategy: [{ capacityProvider: "index-runs-nitro" }],
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: ["subnet-0agent"],
          securityGroups: ["sg-0agent"],
          assignPublicIp: "DISABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: "agent",
            environment: [
              { name: "AGENT_CONFIG_URL", value: expect.any(String) },
              { name: "AGENT_START_MARKER_URL", value: expect.any(String) },
            ],
          },
        ],
      },
      enableExecuteCommand: false,
      clientToken: row?.taskKey,
    })
    // No role override, at any depth.
    expect(JSON.stringify(body)).not.toMatch(/RoleArn/i)
    // The URLs name only the task key: no organization or repository.
    const env = ecs.tasks.get(row?.taskArn ?? "")?.env ?? {}
    expect(new URL(env.AGENT_CONFIG_URL ?? "").pathname).toBe(
      `/${row?.taskKey}/config.json`,
    )
    expect(new URL(env.AGENT_START_MARKER_URL ?? "").pathname).toBe(
      `/${row?.taskKey}/start`,
    )
    expect(
      urlParams(env.AGENT_START_MARKER_URL).get("X-Amz-SignedHeaders"),
    ).toContain("if-none-match")
  })

  it("starts a preview task through its start function, with only the two URLs", async () => {
    vi.stubEnv("AGENT_SANDBOX_RUN_FUNCTION", "pr-1-agent-run")
    for (const name of [
      "AGENT_SANDBOX_CAPACITY_PROVIDER",
      "AGENT_SANDBOX_SUBNET",
      "AGENT_SANDBOX_SECURITY_GROUP",
    ])
      vi.stubEnv(name, undefined)

    await tickUntil(async () => (await readyRows()).length === 1)

    expect(ecs.runTaskBodies).toHaveLength(0)
    const [row] = await rows()
    expect(invokes).toEqual([
      {
        configUrl: expect.stringContaining(`/${row?.taskKey}/config.json?`),
        startMarkerUrl: expect.stringContaining(`/${row?.taskKey}/start?`),
      },
    ])
    expect(row?.taskArn).toBe([...ecs.tasks.keys()][0])
  })

  it("signs each pool task with credentials that it fetched for that task, for 5 hours", async () => {
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "2")
    await tickUntil(async () => (await readyRows()).length === 2)

    const fetchesAfterStart = credentialFetches
    const urls = [...ecs.tasks.values()].map(
      (task) => task.env.AGENT_CONFIG_URL,
    )
    const keys = urls.map(
      (url) => urlParams(url).get("X-Amz-Credential")?.split("/")[0],
    )
    // Two signings, two fetches: never the cached credentials of a client.
    expect(new Set(keys).size).toBe(2)
    for (const url of urls)
      expect(urlParams(url).get("X-Amz-Expires")).toBe("18000")

    // The next task gets the credentials of a new fetch.
    const [first] = await readyRows()
    await getSystemDb()
      .delete(agentSandboxPoolTasks)
      .where(eq(agentSandboxPoolTasks.id, first?.id ?? ""))
    await poolTick(nitroTarget())
    const newest = [...ecs.tasks.values()].at(-1)?.env.AGENT_CONFIG_URL
    expect(credentialFetches).toBeGreaterThan(fetchesAfterStart)
    expect(urlParams(newest).get("X-Amz-Credential")).toMatch(
      new RegExp(`^ASIATESTKEY${credentialFetches}/`),
    )
  })

  it("ends the URLs with the credentials when they end before 5 hours", async () => {
    credentialHours = 2
    await tickUntil(async () => (await rows()).length === 1)

    const [row] = await rows()
    const expires = Number(
      urlParams(ecs.tasks.get(row?.taskArn ?? "")?.env.AGENT_CONFIG_URL).get(
        "X-Amz-Expires",
      ),
    )
    expect(expires).toBeLessThanOrEqual(7200)
    expect(expires).toBeGreaterThan(7100)
    expect(
      Math.abs((row?.urlExpiresAt?.getTime() ?? 0) - Date.now() - 7200_000),
    ).toBeLessThan(60_000)
  })

  it("hands the config to one session, and the config URL gives 404 before the claim and after it", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    expect((await fetch(task?.env.AGENT_CONFIG_URL ?? "")).status).toBe(404)

    const channel = fakeChannel()
    const handle = await provider(channel).create({})

    expect(task?.config).toEqual({
      version: 1,
      proxyUrl,
      proxyCaPem: caPem,
      channelUrl,
    })
    expect(configPuts).toEqual([
      { key: `${ready?.taskKey}/config.json`, ifNoneMatch: "*" },
    ])
    expect((await fetch(task?.env.AGENT_CONFIG_URL ?? "")).status).toBe(404)
    expect(handle.id).toBe(channel.opened[0])
    const [claimed] = await rows()
    expect(claimed).toMatchObject({
      state: "claimed",
      sessionId: handle.id,
      vaultName: "ctxpipe-run-test",
    })
    expect(await provider(channel).resume({ id: handle.id })).toEqual({
      id: handle.id,
    })
  })

  it("lets one of two brokers win a pool task; the other never uses it and takes the next one", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [first] = await readyRows()

    const handles = await withPoolLoop(() =>
      Promise.all([
        provider(fakeChannel(), "ctxpipe-run-a").create({}),
        provider(fakeChannel(), "ctxpipe-run-b").create({}),
      ]),
    )

    const claimed = (await rows()).filter((row) => row.state === "claimed")
    expect(claimed).toHaveLength(2)
    expect(new Set(claimed.map((row) => row.taskArn)).size).toBe(2)
    expect(claimed.map((row) => row.sessionId).sort()).toEqual(
      handles.map((handle) => handle.id).sort(),
    )
    expect(claimed.map((row) => row.taskArn)).toContain(first?.taskArn)
    // One config write to each task.
    expect(configPuts.map((put) => put.key).sort()).toEqual(
      claimed.map((row) => `${row.taskKey}/config.json`).sort(),
    )
  })

  it("fails the session when the config object of its task exists already, and deletes that config", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [taken] = await readyRows()
    const takenTask = ecs.tasks.get(taken?.taskArn ?? "")
    if (takenTask) takenTask.paused = true
    // Another party wrote the config of this task first, or the answer of
    // the first write was lost and the SDK wrote again.
    objects.set(`${taken?.taskKey}/config.json`, "{}")
    const channel = fakeChannel()

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(configPuts).toEqual([
      { key: `${taken?.taskKey}/config.json`, ifNoneMatch: "*" },
    ])
    expect(objects.has(`${taken?.taskKey}/config.json`)).toBe(false)
    expect(ecs.stopped).toEqual([taken?.taskArn])
    expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
    expect(channel.closed).toEqual(channel.opened)
    expect(await rows()).toEqual([])
    expect(takenTask?.config).toBeUndefined()
  })

  it("never hands the config to a task whose start marker is there before the claim", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [planted] = await readyRows()
    // A holder of the marker URL put the marker while the task waited.
    objects.set(`${planted?.taskKey}/start`, "")

    const handle = await withPoolLoop(() => provider(fakeChannel()).create({}))

    const [claimed] = (await rows()).filter((row) => row.state === "claimed")
    expect(claimed?.sessionId).toBe(handle.id)
    expect(claimed?.taskArn).not.toBe(planted?.taskArn)
    expect(ecs.stopped).toContain(planted?.taskArn)
    expect(configPuts.map((put) => put.key)).not.toContain(
      `${planted?.taskKey}/config.json`,
    )
    expect(vaultsDeleted).toEqual([])
  })

  it("fails the session when the handoff fails after the config write", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    if (task) task.paused = true
    // The check before the write answers; each later HEAD fails.
    markerHeadsBeforeError = 1
    const channel = fakeChannel()

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(objects.has(`${ready?.taskKey}/config.json`)).toBe(false)
    expect(ecs.stopped).toEqual([ready?.taskArn])
    expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
    expect(await rows()).toEqual([])
  })

  it("never claims a task that stopped after its admission", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [stopped] = await readyRows()
    const task = ecs.tasks.get(stopped?.taskArn ?? "")
    if (task) task.status = "STOPPED"

    const handle = await withPoolLoop(() => provider(fakeChannel()).create({}))

    const [claimed] = (await rows()).filter((row) => row.state === "claimed")
    expect(claimed?.sessionId).toBe(handle.id)
    expect(claimed?.taskArn).not.toBe(stopped?.taskArn)
    expect(configPuts.map((put) => put.key)).not.toContain(
      `${stopped?.taskKey}/config.json`,
    )
  })

  it("replaces a pool task 10 minutes before the end of its URLs", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [old] = await readyRows()
    await getSystemDb()
      .update(agentSandboxPoolTasks)
      .set({ urlExpiresAt: new Date(Date.now() + 9 * 60_000) })
      .where(eq(agentSandboxPoolTasks.id, old?.id ?? ""))

    await tickUntil(async () => {
      const ready = await readyRows()
      return ready.length === 1 && ready[0]?.id !== old?.id
    })

    expect(ecs.stopped).toEqual([old?.taskArn])
    expect(ecs.runTaskBodies).toHaveLength(2)
  })

  it("keeps a starting row that ECS does not know yet, and admits it when it runs", async () => {
    ecs.autoRun = false
    await poolTick(nitroTarget())
    const [starting] = await rows()
    const task = ecs.tasks.get(starting?.taskArn ?? "")
    if (task) task.hidden = true

    await poolTick(nitroTarget())
    expect((await rows()).map((row) => row.state)).toEqual(["starting"])

    if (task) {
      task.hidden = false
      task.status = "RUNNING"
    }
    await poolTick(nitroTarget())
    expect((await rows()).map((row) => row.state)).toEqual(["ready"])
  })

  it("never admits a running task that has no agent container", async () => {
    ecs.autoRun = false
    await poolTick(nitroTarget())
    const [starting] = await rows()
    const task = ecs.tasks.get(starting?.taskArn ?? "")
    if (task) {
      task.status = "RUNNING"
      task.noAgentContainer = true
    }

    await poolTick(nitroTarget())

    expect((await rows()).map((row) => row.state)).toEqual(["starting"])
  })

  it("deletes the row of a pool task that stopped", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    if (task) task.status = "STOPPED"
    ecs.autoRun = false

    await poolTick(nitroTarget())

    expect((await rows()).map((row) => row.id)).not.toContain(ready?.id)
  })

  describe("the lifecycle sweep", () => {
    it("stops each agent task with no pool row after a minute, but not a task that just started", async () => {
      ecs.autoRun = false
      const orphan = startFakeTask({}, 61)
      // Its broker writes its ARN to its row in a moment.
      startFakeTask({})
      const unknownAge = startFakeTask({})
      delete unknownAge.createdAt

      await sweepAgentTasks(nitroTarget(), {
        channel: fakeChannel(),
        vaultAccess,
      })

      expect(ecs.stopped).toEqual([orphan.arn])
    })

    it("stops a starting task after 5 minutes, and not before", async () => {
      ecs.autoRun = false
      await poolTick(nitroTarget())
      const [starting] = await rows()
      const services = { channel: fakeChannel(), vaultAccess }

      await sweepAgentTasks(nitroTarget(), services)
      expect(ecs.stopped).toEqual([])

      await getSystemDb()
        .update(agentSandboxPoolTasks)
        .set({ startedAt: new Date(Date.now() - 5 * 60_000 - 1000) })
      await sweepAgentTasks(nitroTarget(), services)

      expect(ecs.stopped).toEqual([starting?.taskArn])
      expect(await rows()).toEqual([])
    })

    it("fails the session of a claimed task whose stop event the pool loop never saw, and closes its vault", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const [claimed] = await rows()
      const task = ecs.tasks.get(claimed?.taskArn ?? "")
      // The task stops; no stop event reaches a broker.
      if (task) task.status = "STOPPED"
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(await claimedRow(handle.id)).toBeUndefined()
      expect(channel.closed).toEqual([handle.id])
      expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
      expect(await provider(channel).resume({ id: handle.id })).toBeNull()
    })

    it("fails the session of a claimed task that exited with a taken start marker", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const [claimed] = await rows()
      const task = ecs.tasks.get(claimed?.taskArn ?? "")
      if (task) {
        task.status = "STOPPED"
        task.exitCode = 3
      }
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(await claimedRow(handle.id)).toBeUndefined()
      expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
    })

    it("stops a claimed task with no channel poll within 60 s of the claim, and closes its vault", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const quiet = await provider(channel, "ctxpipe-run-quiet").create({})
      ecs.autoRun = true
      await tickUntil(async () => (await readyRows()).length === 1)
      const active = await provider(channel, "ctxpipe-run-active").create({})
      const quietRow = await claimedRow(quiet.id)
      await claimedBefore(quiet.id, 61_000)
      await claimedBefore(active.id, 61_000)
      await polledAfter(channel, active.id, 2000)
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(ecs.stopped).toEqual([quietRow?.taskArn])
      expect(await claimedRow(quiet.id)).toBeUndefined()
      expect(await claimedRow(active.id)).toBeDefined()
      expect(vaultsDeleted).toEqual(["ctxpipe-run-quiet"])
      expect(channel.closed).toEqual([quiet.id])
    })

    it("fails a session whose first channel poll came later than 60 s after the claim", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      await claimedBefore(handle.id, 90_000)
      await polledAfter(channel, handle.id, 75_000)
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(await claimedRow(handle.id)).toBeUndefined()
      expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
    })

    it("fails a session once when two sweeps run at the same time", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) task.status = "STOPPED"
      ecs.autoRun = false

      await Promise.all([
        sweepAgentTasks(nitroTarget(), { channel, vaultAccess }),
        sweepAgentTasks(nitroTarget(), { channel, vaultAccess }),
      ])

      expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
      expect(channel.closed).toEqual([handle.id])
    })

    it("keeps a failed session until its vault is deleted", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      // Agent Vault refuses the first delete.
      vaultDeleteErrors = 1

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect((await claimedRow(handle.id))?.state).toBe("failing")
      expect(vaultsDeleted).toEqual([])

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
      expect(await claimedRow(handle.id)).toBeUndefined()
    })

    it("ends a session 8 hours after its claim", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const services = { channel, vaultAccess }

      await claimedBefore(handle.id, 8 * 3600_000 - 60_000)
      await polledAfter(channel, handle.id, 2000)
      await sweepAgentTasks(nitroTarget(), services)
      expect(await claimedRow(handle.id)).toBeDefined()

      await claimedBefore(handle.id, 8 * 3600_000 + 1000)
      await polledAfter(channel, handle.id, 2000)
      await sweepAgentTasks(nitroTarget(), services)

      expect(ecs.stopped).toEqual([row?.taskArn])
      expect(await claimedRow(handle.id)).toBeUndefined()
      expect(vaultsDeleted).toEqual(["ctxpipe-run-test"])
    })

    it("deletes the config object of each claimed task, which a broker that stopped after its write left, but not during a handoff", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      await polledAfter(channel, handle.id, 1000)
      const config = `${row?.taskKey}/config.json`
      objects.set(config, "{}")

      // A claim of a moment ago: its agent may not have read the config.
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(objects.has(config)).toBe(true)

      await claimedBefore(handle.id, 31_000)
      await polledAfter(channel, handle.id, 1000)
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(objects.has(config)).toBe(false)
      expect(await claimedRow(handle.id)).toBeDefined()
    })
  })

  it("stops the task of a session that ends", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    const sandboxes = provider(channel)
    const handle = await sandboxes.create({})
    const row = await claimedRow(handle.id)

    await sandboxes.destroy({ id: handle.id })

    expect(ecs.stopped).toEqual([row?.taskArn])
    expect(channel.closed).toEqual([handle.id])
    expect(await claimedRow(handle.id)).toBeUndefined()
  })
})

async function claimedRow(sessionId: string) {
  const [row] = await getSystemDb()
    .select()
    .from(agentSandboxPoolTasks)
    .where(eq(agentSandboxPoolTasks.sessionId, sessionId))
  return row
}
