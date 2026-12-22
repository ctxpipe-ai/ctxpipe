import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer, connect, type AddressInfo, type Socket } from "node:net"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { SandboxHandle } from "@tanstack/ai-sandbox"
import { config } from "dotenv"
import { eq, inArray, sql } from "drizzle-orm"
import { initLogger } from "evlog"
import { HttpResponse, http } from "msw"
import { defineWorkflow, OpenWorkflow } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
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
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import {
  agentSandboxPoolTasks,
  agentSandboxWaits,
} from "../../db/schema/agent_sandbox_pool.js"
import { organizations } from "../../db/schema/auth.js"
import { sandboxChannels } from "../../db/schema/sandbox-channels.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import {
  addPoolWait,
  insertStartingPoolTasks,
  markPoolSessionRecorded,
  markPoolTaskFailing,
  markPoolTaskHandedOff,
} from "../../models/agent-sandbox-pool.js"
import { closeOpenWorkflowClient } from "../../openworkflow/client.js"
import type { Step } from "../../openworkflow/defineObservedWorkflow.js"
import { runSandboxStep } from "../../openworkflow/sandbox-step.js"
import { runVaultName } from "./agent-vault.js"
import { AgentTaskLimitError } from "./chat-lifecycle.js"
import {
  SandboxCapacityError,
  withConversationSandboxSlots,
} from "./conversation-sandbox-lifecycle.js"
import { ingestSandbox } from "./ingest-sandbox.js"
import type { NitroChannel } from "./nitro-channel.js"
import { type AgentConfig, agentConfigSchema } from "./nitro-contract.js"
import {
  channelRunKey,
  type NitroTarget,
  nitroSandboxProvider,
  nitroTarget,
  poolTick,
  sweepAgentTasks,
} from "./nitro-sandboxes.js"
import describeExit3 from "./recordings/ecs/describetasks-exit3.json" with { type: "json" }
import describeRunning from "./recordings/ecs/describetasks-running.json" with { type: "json" }
import describeStopped from "./recordings/ecs/describetasks-stopped-by-user.json" with { type: "json" }
import listTasksAnswer from "./recordings/ecs/listtasks-running.json" with { type: "json" }
import runTaskAnswer from "./recordings/ecs/runtask.json" with { type: "json" }

/**
 * The broker of the nitro provider against a real Postgres. msw answers ECS,
 * S3 (an object store in memory that keeps the `If-None-Match: *` rule of
 * S3, with the answers of a role that has `s3:ListBucket`, so a missing key
 * gives 404), the container credentials endpoint, and Agent Vault. The
 * RunTask and DescribeTasks answers are recorded from the index-run stack of
 * ADR-081 (the same platform and API), with the container and family names of
 * the agent task. The ListTasks answer is the recording of
 * `packages/aws-cdk`, and the S3 404 is recorded from S3. A fake session
 * agent polls its config URL, puts its start marker and polls its channel, as
 * the agent in the image does (CTX-2088).
 */
const __dirname = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(__dirname, "../../../.env.local") })

const region = "us-west-2"
const bucket = "agent-config-test"
const s3Host = `https://${bucket}.s3.${region}.amazonaws.com`
const vaultAddress = "http://agent-vault.test:14321"
const amzJson = { "content-type": "application/x-amz-json-1.1" }
const caPem = "-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----"
/** A revision of the agent task definition, as a deploy gives it. */
const revision = (n: number) =>
  `arn:aws:ecs:${region}:123456789012:task-definition/agent-session:${n}`
const noSuchKey = readFileSync(
  resolve(__dirname, "recordings/s3/getobject-nosuchkey.xml"),
  "utf8",
)
/** The channel URL of a session in the fake channel. */
const channelUrlOf = (sessionId: string) =>
  `http://10.0.1.5:14330/sandbox-channel/v1/${sessionId}`
/** The session vault and the channel vault of each session, sorted. */
const vaultsOf = (...sessionIds: string[]) =>
  sessionIds
    .flatMap((id) => [runVaultName(id), runVaultName(channelRunKey(id))])
    .sort()

type FakeTask = {
  arn: string
  /** Epoch seconds, as ECS gives it. */
  createdAt?: number
  /** DescribeTasks answers MISSING, as ECS can just after a start. */
  hidden?: boolean
  /**
   * IAM refuses each DescribeTasks that names the task, as hosted's tag
   * condition can for a task that ECS no longer knows.
   */
  denied?: boolean
  /** The task has no container of the agent name. */
  noAgentContainer?: boolean
  status: "PROVISIONING" | "RUNNING" | "STOPPED"
  exitCode?: number
  env: Record<string, string>
  /** The ARN of the task definition that RunTask named. */
  definition?: string
  /** The config that the fake agent read. */
  config?: AgentConfig
  /** The fake agent does not poll. */
  paused?: boolean
}

/** The first channel poll of each channel URL, from the fake agents. */
let agentPolls = new Map<string, Date>()

const ecs = {
  tasks: new Map<string, FakeTask>(),
  runTaskBodies: [] as Array<Record<string, unknown>>,
  stopped: [] as string[],
  /** A new task runs at once, and its agent polls its config. */
  autoRun: true,
}
let objects = new Map<string, string>()
let configPuts: Array<{ key: string; ifNoneMatch: string | null }> = []
/** The next RunTask calls that ECS answers with a failure and no task. */
let runTaskFailures = 0
let vaultsCreated: string[] = []
/** The vaults that Agent Vault holds. */
let vaults = new Set<string>()
let vaultsDeleted: string[] = []
let credentialFetches = 0
/** The next HEADs of a start marker that S3 answers with 503. */
let markerHeadErrors = 0
/** Runs at each HEAD of a start marker, before S3 answers. */
let onMarkerHead: () => Promise<void> = async () => undefined
/** Runs once at the next DescribeTasks, before ECS answers. */
let onDescribe: (() => Promise<void>) | undefined
/** Holds the next vault delete until the test opens it. */
let vaultDeleteGates: Array<Promise<void>> = []
let vaultDeleteArrivals = 0
/** Runs when a config PUT arrives, before S3 stores the object. */
let onConfigPut: (key: string) => Promise<void> = async () => undefined
let configPutErrors = 0
/** The config PUTs that never get an answer. */
let configPutStalls = 0
let configDeletes = 0
/** Holds the next config deletes until the test opens them. */
let configDeleteGates: Array<Promise<void>> = []
/** DescribeTasks answers 500 to each call that does not name this task. */
let describeFailsWithout: string | undefined
let vaultDeleteErrors = 0
let configDeleteErrors = 0
let listTasksErrors = 0
/** ECS answers each StopTask with 500. */
let stopTaskFails = false
let credentialHours = 6
let taskCount = 0

/** The JSON of DescribeTasks for one fake task, from a recording. */
function describedTask(task: FakeTask) {
  const recording =
    task.status === "PROVISIONING"
      ? runTaskAnswer
      : task.status === "RUNNING"
        ? describeRunning
        : task.exitCode === 3
          ? describeExit3
          : describeStopped
  const recorded = structuredClone(recording.tasks[0])
  return {
    ...recorded,
    taskArn: task.arn,
    taskDefinitionArn: task.definition ?? recorded?.taskDefinitionArn,
    // Epoch seconds, as ECS gives it; no value when the task has none.
    createdAt: task.createdAt,
    containers: task.noAgentContainer
      ? []
      : (recorded?.containers ?? []).map((container) => ({
          ...container,
          taskArn: task.arn,
        })),
  }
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
        return
      }
      agentPolls.set(parsed.data.channelUrl, new Date())
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
}

function startFakeTask(env: Record<string, string>, ageSeconds = 0) {
  taskCount += 1
  const task: FakeTask = {
    arn: (listTasksAnswer.taskArns[0] ?? "").replace(
      /[^/]+$/,
      String(taskCount).padStart(32, "0"),
    ),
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
      // Written by hand: ECS places no task (no capacity).
      if (runTaskFailures-- > 0)
        return HttpResponse.json(
          { failures: [{ reason: "RESOURCE:CPU" }], tasks: [] },
          { headers: amzJson },
        )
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
      task.definition = String(body.taskDefinition)
      return HttpResponse.json(
        { failures: [], tasks: [describedTask(task)] },
        { headers: amzJson },
      )
    }
    if (action === "DescribeTasks") {
      const hook = onDescribe
      onDescribe = undefined
      await hook?.()
      const arns = body.tasks as string[]
      // Written by hand: IAM refuses the whole call.
      if (arns.some((arn) => ecs.tasks.get(arn)?.denied))
        return HttpResponse.json(
          {
            __type: "AccessDeniedException",
            message: "User is not authorized to perform: ecs:DescribeTasks",
          },
          { status: 400, headers: amzJson },
        )
      // Written by hand: a failure of ECS.
      if (describeFailsWithout && !arns.includes(describeFailsWithout))
        return HttpResponse.json(
          { __type: "ServerException", message: "Service unavailable" },
          { status: 500, headers: amzJson },
        )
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
      // Written by hand: a failure of ECS.
      if (stopTaskFails)
        return HttpResponse.json(
          { __type: "ServerException", message: "Service unavailable" },
          { status: 500, headers: amzJson },
        )
      const task = ecs.tasks.get(String(body.task))
      ecs.stopped.push(String(body.task))
      if (task) task.status = "STOPPED"
      return HttpResponse.json(
        { task: task ? describedTask(task) : {} },
        { headers: amzJson },
      )
    }
    if (action === "ListTasks") {
      // Written by hand: a failure of ECS.
      if (listTasksErrors-- > 0)
        return HttpResponse.json(
          { __type: "ServerException", message: "Service unavailable" },
          { status: 500, headers: amzJson },
        )
      return HttpResponse.json(
        {
          ...listTasksAnswer,
          taskArns: [...ecs.tasks.values()]
            .filter((task) => task.status !== "STOPPED")
            .map((task) => task.arn),
        },
        { headers: amzJson },
      )
    }
    return HttpResponse.json(
      { message: `unexpected ${action}` },
      { status: 400 },
    )
  }),
  http.put(`${s3Host}/*`, async ({ request }) => {
    const key = s3Key(request)
    const ifNoneMatch = request.headers.get("if-none-match")
    if (key.endsWith("/config.json")) {
      configPuts.push({ key, ifNoneMatch })
      await onConfigPut(key)
      if (configPutStalls-- > 0) await new Promise(() => undefined)
      // Written by hand: a failure of S3.
      if (configPutErrors-- > 0)
        return new HttpResponse(
          "<Error><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message></Error>",
          { status: 500, headers: { "content-type": "application/xml" } },
        )
    }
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
    const key = s3Key(request)
    const body = objects.get(key)
    if (body === undefined)
      return new HttpResponse(noSuchKey.replace("KEY", key), {
        status: 404,
        headers: { "content-type": "application/xml" },
      })
    return new HttpResponse(body, {
      headers: { "content-type": "application/json" },
    })
  }),
  http.head(`${s3Host}/*`, async ({ request }) => {
    const key = s3Key(request)
    if (key.endsWith("/start")) {
      await onMarkerHead()
      // Written by hand: a failure of S3.
      if (markerHeadErrors-- > 0) return new HttpResponse(null, { status: 503 })
    }
    return objects.has(key)
      ? new HttpResponse(null, { status: 200 })
      : new HttpResponse(null, { status: 404 })
  }),
  http.delete(`${s3Host}/*`, async ({ request }) => {
    if (s3Key(request).endsWith("/config.json")) await configDeleteGates.shift()
    // Written by hand: a failure of S3.
    if (configDeleteErrors-- > 0) {
      return new HttpResponse(
        "<Error><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message></Error>",
        { status: 500, headers: { "content-type": "application/xml" } },
      )
    }
    if (s3Key(request).endsWith("/config.json")) configDeletes += 1
    objects.delete(s3Key(request))
    return new HttpResponse(null, { status: 204 })
  }),
  http.post(`${vaultAddress}/v1/auth/login`, () =>
    HttpResponse.json({ token: "owner-token" }),
  ),
  http.post(`${vaultAddress}/v1/vaults`, async ({ request }) => {
    const { name } = (await request.json()) as { name: string }
    vaultsCreated.push(name)
    vaults.add(name)
    return HttpResponse.json({ name }, { status: 201 })
  }),
  http.post(`${vaultAddress}/v1/agents/:name/delete`, () =>
    HttpResponse.json({}),
  ),
  http.post(`${vaultAddress}/v1/agents`, () =>
    HttpResponse.json({
      av_agent_token: "session-token",
      expires_at: new Date(Date.now() + 9 * 3600_000).toISOString(),
      av_addr: vaultAddress,
    }),
  ),
  http.get(
    `${vaultAddress}/v1/mitm/ca.pem`,
    () =>
      new HttpResponse(caPem, {
        headers: { "X-MITM-Port": "14322", "X-MITM-TLS": "1" },
      }),
  ),
  http.patch(`${vaultAddress}/v1/vaults/:name/settings`, async ({ request }) =>
    HttpResponse.json(await request.json()),
  ),
  http.all(`${vaultAddress}/v1/vaults/:name/*`, () => HttpResponse.json({})),
  http.delete(`${vaultAddress}/v1/vaults/:name`, async ({ params }) => {
    const name = String(params.name)
    vaultDeleteArrivals += 1
    await vaultDeleteGates.shift()
    if (vaultDeleteErrors-- > 0)
      return HttpResponse.json({ error: "unavailable" }, { status: 503 })
    if (!vaults.delete(name))
      return HttpResponse.json({ error: "not found" }, { status: 404 })
    vaultsDeleted.push(name)
    return HttpResponse.json({})
  }),
)

function fakeChannel() {
  const channel = {
    opened: [] as string[],
    closed: [] as string[],
    closeErrors: 0,
    /** Each first poll of an agent comes this much later. */
    lateBy: 0,
    /** Runs at each first-poll lookup. */
    onFirstPoll: async (): Promise<void> => undefined,
    open: async ({ sessionId }: { sessionId: string }) => {
      channel.opened.push(sessionId)
      return { channelUrl: channelUrlOf(sessionId) }
    },
    transportsClosed: [] as string[],
    handleFails: false,
    /** The process that holds the channels is gone: no command answers. */
    holderGone: false,
    handle: (sessionId: string) => {
      if (channel.handleFails) throw new Error("No channel handle")
      return {
        id: sessionId,
        process: {
          exec: async () => {
            if (channel.holderGone)
              throw new Error("The holder of the channel does not answer")
            return { stdout: "", stderr: "", exitCode: 0 }
          },
        },
        destroy: async () => {
          channel.transportsClosed.push(sessionId)
        },
      } as unknown as SandboxHandle
    },
    firstPoll: async (sessionId: string) => {
      await channel.onFirstPoll()
      const poll = agentPolls.get(channelUrlOf(sessionId))
      return poll && new Date(poll.getTime() + channel.lateBy)
    },
    /** Holds the next closes until the test opens them. */
    closeGates: [] as Array<Promise<void>>,
    closeArrivals: 0,
    close: async (sessionId: string) => {
      channel.closeArrivals += 1
      await channel.closeGates.shift()
      if (channel.closeErrors-- > 0)
        throw new Error("The channel table does not answer")
      // A second close of a channel does nothing.
      if (!channel.closed.includes(sessionId)) channel.closed.push(sessionId)
    },
  }
  return channel satisfies NitroChannel
}

const vaultAccess = {
  address: vaultAddress,
  // The address that the tasks dial for the proxy.
  proxyHost: "10.0.9.9",
  ownerPassword: async () => "owner-password",
}

function provider(
  channel: NitroChannel,
  ingest = false,
  target = nitroTarget(),
) {
  return nitroSandboxProvider({
    target,
    channel,
    vaultAccess,
    ingest,
    user: "node",
  })
}

/**
 * Points the database client at a TCP proxy of the test database whose
 * first connections fail, two for each statement (the client tries a
 * statement twice): the next `statements` statements of the broker fail,
 * and each later statement passes. Gives the function that points the
 * client back.
 */
async function failNextDbStatement(
  statements = 1,
): Promise<() => Promise<void>> {
  const real = new URL(process.env.DATABASE_URL ?? "")
  let refusals = 2 * statements
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    if (refusals > 0) {
      refusals -= 1
      socket.destroy()
      return
    }
    const upstream = connect(Number(real.port || 5432), real.hostname)
    sockets.add(upstream)
    socket.pipe(upstream).pipe(socket)
    socket.on("error", () => upstream.destroy())
    upstream.on("error", () => socket.destroy())
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const proxied = new URL(real)
  proxied.hostname = "127.0.0.1"
  proxied.port = String((server.address() as AddressInfo).port)
  await closeDb()
  initDb(proxied.toString())
  return async () => {
    await closeDb()
    initDb(real.toString())
    for (const socket of sockets) socket.destroy()
    await new Promise((done) => server.close(done))
  }
}

const rows = () => getSystemDb().select().from(agentSandboxPoolTasks)

/** Ends the wait for a late config write of each row. */
async function configSettled() {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    // The database clock: a test can move the clock of Node.
    .set({ configSettlesAt: sql`clock_timestamp() - interval '1 second'` })
}

/** Moves the claim of the session back by `ms`. */
async function claimedBefore(sessionId: string, ms: number) {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ claimedAt: new Date(Date.now() - ms) })
    .where(eq(agentSandboxPoolTasks.sessionId, sessionId))
}

/** Moves the start of a row to `ms` ago. */
async function startedBefore(id: string | undefined, ms: number) {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ startedAt: new Date(Date.now() - ms) })
    .where(eq(agentSandboxPoolTasks.id, id ?? ""))
}

/** Runs the pool loop until `done` holds, at most 10 s. */
async function tickUntil(
  done: () => Promise<boolean> | boolean,
  target?: NitroTarget,
): Promise<void> {
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    await poolTick(target ?? nitroTarget())
    if (await done()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error("The pool loop did not reach the state in 10 s")
}

const readyRows = async () =>
  (await rows()).filter((row) => row.state === "ready")

/** An organization with one Workspace. */
async function limitOrg() {
  const orgId = generateObjectId("org")
  const workspaceId = generateObjectId("ws")
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Agent task limit",
    createdAt: new Date(),
  })
  await withOrgDbContext(orgId, (db) =>
    db.insert(workspaces).values({
      id: workspaceId,
      orgId,
      slug: "context",
      displayName: "Context",
      workspaceRepositoryUrl: "https://example.test/context.git",
    }),
  )
  return { orgId, workspaceId }
}

/** Runs the pool loop in the background while `work` runs. */
async function withPoolLoop<T>(
  work: () => Promise<T>,
  target?: NitroTarget,
): Promise<T> {
  let running = true
  const loop = (async () => {
    while (running) {
      await poolTick(target ?? nitroTarget())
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
    runTaskFailures = 0
    vaultsCreated = []
    vaultsDeleted = []
    agentPolls = new Map()
    credentialFetches = 0
    credentialHours = 6
    markerHeadErrors = 0
    onMarkerHead = async () => undefined
    onDescribe = undefined
    vaultDeleteGates = []
    vaultDeleteArrivals = 0
    vaults = new Set()
    onConfigPut = async () => undefined
    configPutErrors = 0
    configPutStalls = 0
    configDeletes = 0
    configDeleteGates = []
    describeFailsWithout = undefined
    vaultDeleteErrors = 0
    configDeleteErrors = 0
    listTasksErrors = 0
    stopTaskFails = false
    for (const [name, value] of Object.entries({
      AWS_REGION: region,
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/test",
      AWS_CONFIG_FILE: "/nonexistent/aws-config",
      AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/aws-credentials",
      AGENT_SANDBOX_CLUSTER: "agent-sessions",
      AGENT_SANDBOX_TASK_DEFINITION: revision(7),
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
    ])
      vi.stubEnv(name, undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
    })
  })

  it("runs each pool task with the agent security group only, in the agent subnet, with no public address, no role override and the agent tag", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)

    expect(ecs.runTaskBodies).toHaveLength(1)
    const body = ecs.runTaskBodies[0] ?? {}
    const [row] = await rows()
    expect(body).toEqual({
      cluster: "agent-sessions",
      taskDefinition: revision(7),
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
      // The role of the broker may run, read and stop only tagged tasks.
      tags: [{ key: "ctxpipe:sandbox", value: "agent" }],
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
    // A checksum in a PUT URL would be the one of an empty body.
    expect(env.AGENT_START_MARKER_URL).not.toMatch(
      /[?&]x-amz-(?:checksum-[a-z0-9]+|sdk-checksum-algorithm)=/i,
    )
  })

  it("treats a RunTask that starts no task as a failed start, and pauses its starts", async () => {
    runTaskFailures = 1
    const target = nitroTarget()

    await poolTick(target)
    expect(ecs.runTaskBodies).toHaveLength(1)
    expect(await rows()).toEqual([])

    // No new try while the pause runs.
    await poolTick(target)
    expect(ecs.runTaskBodies).toHaveLength(1)

    target.startsPausedUntil = 0
    await poolTick(target)
    expect(ecs.runTaskBodies).toHaveLength(2)
    expect((await rows()).map((row) => row.state)).toEqual(["starting"])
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
      // The session credential of its own vault.
      proxyUrl: `https://session-token:${runVaultName(handle.id)}@10.0.9.9:14322`,
      proxyCaPem: caPem,
      channelUrl: channelUrlOf(handle.id),
      // The credential of the channel vault, which no command gets.
      channelProxyUrl: `https://session-token:${runVaultName(channelRunKey(handle.id))}@10.0.9.9:14322`,
    })
    expect(configPuts).toEqual([
      { key: `${ready?.taskKey}/config.json`, ifNoneMatch: "*" },
    ])
    expect((await fetch(task?.env.AGENT_CONFIG_URL ?? "")).status).toBe(404)
    expect(handle.id).toBe(channel.opened[0])
    const [claimed] = await rows()
    // The session has two vaults of its own.
    expect(vaultsCreated.toSorted()).toEqual(vaultsOf(handle.id))
    expect(claimed).toMatchObject({
      state: "claimed",
      sessionId: handle.id,
      handedOffAt: expect.any(Date),
    })
    expect((await provider(channel).resume({ id: handle.id }))?.id).toBe(
      handle.id,
    )
  })

  it("ends a session whose channel holder is gone, and gives no handle for it", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const channel = fakeChannel()
    const handle = await provider(channel).create({})
    // The process that claimed the task is gone (a deploy, a scale-in).
    channel.holderGone = true

    expect(await provider(channel).resume({ id: handle.id })).toBeNull()

    // The session ended: its vault first, then its task.
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    expect(ecs.stopped).toEqual([ready?.taskArn])
    expect(channel.closed).toEqual([handle.id])
    expect(await rows()).toEqual([])
  })

  it("lets one of two brokers win a pool task; the other never uses it and takes the next one", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [first] = await readyRows()

    const handles = await withPoolLoop(() =>
      Promise.all([
        provider(fakeChannel()).create({}),
        provider(fakeChannel()).create({}),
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
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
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

  it("keeps the claimed row for the sweep when the database fails as the handoff fails after the config write", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    configPutErrors = 1
    let pointBack: (() => Promise<void>) | undefined
    // The write fails, and so does the move of the row to `failing`; then
    // Postgres answers again.
    onConfigPut = async () => {
      pointBack ??= await failNextDbStatement()
    }
    const channel = fakeChannel()

    await expect(provider(channel).create({})).rejects.toThrow()
    await pointBack?.()

    const sessionId = channel.opened[0] ?? ""
    const config = `${ready?.taskKey}/config.json`
    // No broker deleted the row: it stays the record of the cleanup. The
    // broker deleted the config and the vault.
    expect((await claimedRow(sessionId))?.state).toBe("claimed")
    expect(objects.has(config)).toBe(false)
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(sessionId))

    await claimedBefore(sessionId, 61_000)
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

    expect(objects.has(config)).toBe(false)
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(sessionId))
    expect(channel.closed).toContain(sessionId)
    // The row waits for a late config write of its broker.
    await configSettled()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(await rows()).toEqual([])
  })

  it("fails the session and raises the alarm when the start marker comes with no channel poll", async () => {
    const events = captureLogs()
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    if (task) task.paused = true
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // A holder of the marker URL puts the marker after the check before the
    // write, and the agent of the task never reads the config.
    onConfigPut = async (key) => {
      objects.set(key.replace("/config.json", "/start"), "")
    }
    const channel = fakeChannel()
    // No poll comes before the deadline.
    channel.onFirstPoll = async () => {
      vi.setSystemTime(Date.now() + 31_000)
    }

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(events.map((event) => event.step)).toContain(
      "agent.sandbox.start_marker_taken",
    )
    // The config was deleted after the marker, and stays deleted.
    expect(objects.has(`${ready?.taskKey}/config.json`)).toBe(false)
    expect(ecs.stopped).toEqual([ready?.taskArn])
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    expect(await rows()).toEqual([])
  })

  it("leaves the claim to the sweep when the database fails after the agent polled", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    let pointBack: (() => Promise<void>) | undefined
    // The record of the handoff and the move to `failing` both fail.
    channel.onFirstPoll = async () => {
      pointBack ??= await failNextDbStatement(2)
    }

    await expect(provider(channel).create({})).rejects.toThrow()
    await pointBack?.()
    channel.onFirstPoll = async () => undefined

    const sessionId = channel.opened[0] ?? ""
    expect(agentPolls.has(channelUrlOf(sessionId))).toBe(true)
    expect((await claimedRow(sessionId))?.state).toBe("claimed")
    // The handoff record is in doubt: the credential stops working at once.
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(sessionId))

    // The poll came in time, but the handoff has no record.
    await claimedBefore(sessionId, 31_000)
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(sessionId))
    // The row waits for a late config write of its broker.
    await configSettled()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(await rows()).toEqual([])
  })

  it("deletes a config whose write lands after a sweep failed the session", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    const channel = fakeChannel()
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // The task stops while the write is on its way, and a sweep fails the
    // session before S3 stores the config.
    onConfigPut = async () => {
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      vi.setSystemTime(Date.now() + 31_000)
    }

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(objects.has(`${ready?.taskKey}/config.json`)).toBe(false)
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    // The row waits for a late config write of its broker.
    await configSettled()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(await rows()).toEqual([])
  })

  it("never accepts a channel poll after the handoff deadline", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // The first poll comes 31 s after the claim.
    channel.lateBy = 31_000
    channel.onFirstPoll = async () => {
      vi.setSystemTime(Date.now() + 31_000)
    }

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    expect(await rows()).toEqual([])
  })

  it("writes the config once: the SDK does not try a failed write again", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    configPutErrors = 1
    const channel = fakeChannel()

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(configPuts).toEqual([
      { key: `${ready?.taskKey}/config.json`, ifNoneMatch: "*" },
    ])
    // The session failed: its task, its config, its channel and its vault.
    expect(ecs.stopped).toEqual([ready?.taskArn])
    expect(objects.has(`${ready?.taskKey}/config.json`)).toBe(false)
    expect(channel.closed).toEqual(channel.opened)
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    // S3 may still store a write that got a 5xx: the row waits for it.
    expect((await rows()).map((row) => row.state)).toEqual(["failing"])
    await configSettled()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(await rows()).toEqual([])
  })

  it("tries a failed lookup of the start marker again, and the handoff succeeds", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    // The check before the write and the first wait after it get a 503.
    markerHeadErrors = 2
    const channel = fakeChannel()

    const handle = await provider(channel).create({})

    expect((await claimedRow(handle.id))?.handedOffAt).toEqual(expect.any(Date))
    expect(vaultsDeleted).toEqual([])
  })

  it("ends a lookup that does not answer at the handoff deadline", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // The deadline is half a second away when the config is written.
    onConfigPut = async () => {
      vi.setSystemTime(Date.now() + 29_500)
    }
    // The lookup of the first poll never answers.
    channel.onFirstPoll = () => new Promise<void>(() => undefined)

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    expect(await rows()).toEqual([])
  })

  it("deletes a config that lands after the cleanup, when a sweep failed the session during an unsettled write", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    const channel = fakeChannel()
    const key = `${ready?.taskKey}/config.json`
    // The task stops while the write is on its way, and a sweep fails the
    // session and cleans it up. The write gets a 5xx, which S3 can still
    // store after each cleanup of the broker.
    configPutErrors = 1
    onConfigPut = async () => {
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    }

    await expect(provider(channel).create({})).rejects.toThrow()
    objects.set(key, "{}")

    // The row waits for the config, so that a later sweep deletes it.
    expect((await rows()).map((row) => row.state)).toEqual(["failing"])
    await configSettled()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(objects.has(key)).toBe(false)
    expect(await rows()).toEqual([])
  })

  it("ends the session that a sweep failed while the broker checked the task", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    const channel = fakeChannel()
    // The task stops, and a sweep fails the session, before ECS answers the
    // check of the broker.
    // That sweep cannot close the channel yet, so it keeps the row.
    onDescribe = async () => {
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      channel.closeErrors = 1
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    }

    await expect(provider(channel).create({})).rejects.toThrow()

    const sessionId = channel.opened[0] ?? ""
    // The broker ends the session too: a second close is harmless.
    expect(channel.closed).toEqual([sessionId])
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(sessionId))
    expect(configPuts).toEqual([])

    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    // The row waits for a late config write of its broker.
    await configSettled()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(await rows()).toEqual([])
  })

  it("ends the session when the delete of a discarded claim finds no row", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    objects.set(`${ready?.taskKey}/start`, "")
    // The delete of the broker committed, but its answer was lost, and
    // Postgres ran it again.
    onMarkerHead = async () => {
      await getSystemDb()
        .delete(agentSandboxPoolTasks)
        .where(eq(agentSandboxPoolTasks.id, ready?.id ?? ""))
    }
    const channel = fakeChannel()

    await expect(provider(channel).create({})).rejects.toThrow()

    // No channel and no vault stay open with no row. The broker does not
    // wait for a stop: the sweep stops a task with no row.
    const sessionId = channel.opened[0] ?? ""
    expect(channel.closed).toEqual([sessionId])
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(sessionId))
    expect(ecs.stopped).toEqual([])
  })

  it("records no handoff after the deadline of the database clock", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    // The clock of the broker is behind: for Postgres, the deadline passed.
    channel.onFirstPoll = async () => {
      await claimedBefore(channel.opened[0] ?? "", 31_000)
    }

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    expect(await rows()).toEqual([])
  })

  it("never writes the config to a task that stopped while the broker checked its start marker", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [first] = await readyRows()
    const task = ecs.tasks.get(first?.taskArn ?? "")
    // The first check of the marker fails, and the task stops meanwhile.
    markerHeadErrors = 1
    onMarkerHead = async () => {
      if (task) task.status = "STOPPED"
      onMarkerHead = async () => undefined
    }

    const handle = await withPoolLoop(() => provider(fakeChannel()).create({}))

    expect(configPuts.map((put) => put.key)).not.toContain(
      `${first?.taskKey}/config.json`,
    )
    expect((await claimedRow(handle.id))?.taskArn).not.toBe(first?.taskArn)
  })

  it("keeps the tasks of two releases apart while both run", async () => {
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "0")
    const broker = (n: number) => {
      vi.stubEnv("AGENT_SANDBOX_TASK_DEFINITION", revision(n))
      const target = nitroTarget()
      return {
        target,
        sessions: provider(fakeChannel(), false, target),
      }
    }
    const before = broker(7)
    const after = broker(8)
    before.target.poolSize = 1
    await tickUntil(async () => (await readyRows()).length === 1, before.target)
    const [readyBefore] = await readyRows()

    // The new release waits: the ready task of the old one is not for it,
    // and the old release starts no task for its wait.
    const created = after.sessions.create({})
    await vi.waitFor(async () =>
      expect(await getSystemDb().select().from(agentSandboxWaits)).toHaveLength(
        1,
      ),
    )
    await poolTick(before.target)
    expect(await rows()).toHaveLength(1)

    const handle = await withPoolLoop(() => created, after.target)
    expect((await claimedRow(handle.id))?.taskDefinition).toBe(revision(8))
    expect(await readyRows()).toEqual([readyBefore])

    // The old release still claims its own task.
    const old = await before.sessions.create({})
    expect((await claimedRow(old.id))?.id).toBe(readyBefore?.id)
    expect(ecs.runTaskBodies.map((body) => body.taskDefinition)).toEqual([
      revision(7),
      revision(8),
    ])
  })

  it("counts a session of another release once, and keeps the place of a session that waits", async () => {
    const waitsSince = new Date(Date.now() - 60_000)
    const release = (n: number) => ({
      wait: () =>
        addPoolWait({
          taskDefinition: revision(n),
          ingest: false,
          limit: 10,
          ingestLimit: 8,
          waitsSince,
        }),
      start: (poolSize: number) =>
        insertStartingPoolTasks({
          taskDefinition: revision(n),
          poolSize,
          limit: 10,
          waitsSince,
        }),
    })
    const before = release(7)
    const after = release(8)
    // Five sessions of the old release, each with its starting task.
    for (let i = 0; i < 5; i += 1) expect(await before.wait()).not.toBeNull()
    expect(await before.start(0)).toHaveLength(5)

    // The other five places are free for the new release, and no more.
    for (let i = 0; i < 5; i += 1) expect(await after.wait()).not.toBeNull()
    expect(await after.wait()).toBeNull()

    // The pool of the old release takes no place of a waiting session.
    expect(await before.start(1)).toEqual([])
    expect(await after.start(1)).toHaveLength(5)
  })

  it("takes over a task of its revision that a broker without task definitions started", async () => {
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "1")
    await tickUntil(async () => (await readyRows()).length === 1)
    vi.stubEnv("AGENT_SANDBOX_TASK_DEFINITION", revision(8))
    await tickUntil(async () => (await readyRows()).length === 2)
    // The rows as that broker writes them.
    await getSystemDb()
      .update(agentSandboxPoolTasks)
      .set({ taskDefinition: null })
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "0")

    await poolTick(nitroTarget())
    expect(
      (await readyRows()).map((row) => row.taskDefinition).toSorted(),
    ).toEqual([revision(7), revision(8)])

    const handle = await provider(fakeChannel()).create({})
    const row = await claimedRow(handle.id)
    expect(ecs.tasks.get(row?.taskArn ?? "")?.definition).toBe(revision(8))
    expect(ecs.runTaskBodies).toHaveLength(2)
  })

  it("keeps an old task of its revision with no recorded task definition when the sweep comes before the pool loop", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    await getSystemDb()
      .update(agentSandboxPoolTasks)
      .set({ taskDefinition: null })
    await startedBefore(ready?.id, 11 * 60_000)
    await sweepAgentTasks(nitroTarget(), {
      channel: fakeChannel(),
      vaultAccess,
    })
    expect(ecs.stopped).toEqual([])
    expect((await readyRows()).map((row) => row.taskDefinition)).toEqual([
      ready?.taskDefinition,
    ])
  })

  it("does not stop an old task with no recorded task definition that it cannot read", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    await getSystemDb()
      .update(agentSandboxPoolTasks)
      .set({ taskDefinition: null })
    await startedBefore(ready?.id, 11 * 60_000)
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    if (task) task.denied = true
    await sweepAgentTasks(nitroTarget(), {
      channel: fakeChannel(),
      vaultAccess,
    })
    expect(ecs.stopped).toEqual([])
    expect(await readyRows()).toHaveLength(1)
  })

  it("keeps the place of an old task that it cannot read until ECS accepts its stop", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [old] = await readyRows()
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "0")
    vi.stubEnv("AGENT_SANDBOX_TASK_DEFINITION", revision(8))
    const task = ecs.tasks.get(old?.taskArn ?? "")
    if (task) task.denied = true
    await startedBefore(old?.id, 11 * 60_000)
    const sweep = () =>
      sweepAgentTasks(nitroTarget(), { channel: fakeChannel(), vaultAccess })
    stopTaskFails = true
    await sweep()
    expect((await rows()).map((row) => row.state)).toEqual(["failing"])

    stopTaskFails = false
    await sweep()
    expect(ecs.stopped).toEqual([old?.taskArn])
    expect(await rows()).toEqual([])
  })

  it("stops a ready task of another release after 10 minutes, and counts it until then", async () => {
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "10")
    await tickUntil(async () => (await readyRows()).length === 10)
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "0")
    vi.stubEnv("AGENT_SANDBOX_TASK_DEFINITION", revision(8))

    const sweep = () =>
      sweepAgentTasks(nitroTarget(), { channel: fakeChannel(), vaultAccess })
    await sweep()
    expect(ecs.stopped).toEqual([])
    await expect(provider(fakeChannel()).create({})).rejects.toBeInstanceOf(
      AgentTaskLimitError,
    )

    const [old, expiring] = await readyRows()
    // The task keeps its place while its stop fails, also when its URLs end.
    stopTaskFails = true
    await getSystemDb()
      .update(agentSandboxPoolTasks)
      .set({ urlExpiresAt: new Date(Date.now() + 9 * 60_000) })
      .where(eq(agentSandboxPoolTasks.id, expiring?.id ?? ""))
    await poolTick(nitroTarget())
    expect(await rows()).toHaveLength(10)
    expect(await readyRows()).toHaveLength(9)
    await expect(provider(fakeChannel()).create({})).rejects.toBeInstanceOf(
      AgentTaskLimitError,
    )
    stopTaskFails = false
    await sweep()
    expect(ecs.stopped).toEqual([expiring?.taskArn])

    stopTaskFails = true
    await startedBefore(old?.id, 11 * 60_000)
    await sweep()
    expect(ecs.stopped).toEqual([expiring?.taskArn])
    expect(await rows()).toHaveLength(9)
    expect(await readyRows()).toHaveLength(8)

    stopTaskFails = false
    await sweep()
    expect(ecs.stopped).toEqual([expiring?.taskArn, old?.taskArn])
    const handle = await withPoolLoop(() => provider(fakeChannel()).create({}))
    expect((await claimedRow(handle.id))?.taskDefinition).toBe(revision(8))
  })

  it("starts at most 10 tasks when two brokers start tasks at the same time", async () => {
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "20")
    await Promise.all([poolTick(nitroTarget()), poolTick(nitroTarget())])
    expect(await rows()).toHaveLength(10)
    // The claimed tasks count too.
    await tickUntil(async () => (await readyRows()).length > 0)
    await provider(fakeChannel()).create({})
    await poolTick(nitroTarget())
    expect(await rows()).toHaveLength(10)
  })

  it("counts the task of a session that ends until its cleanup is done", async () => {
    const broker = provider(fakeChannel())
    const handles = await withPoolLoop(() =>
      Promise.all(Array.from({ length: 10 }, () => broker.create({}))),
    )
    // The deletes at once and the deletes of the cleanup all fail.
    vaultDeleteErrors = 4
    await broker.destroy({ id: handles[0]?.id ?? "" })
    expect((await rows()).map((row) => row.state).sort()).toEqual([
      ...Array.from({ length: 9 }, () => "claimed"),
      "failing",
    ])
    await poolTick(nitroTarget())
    expect(await rows()).toHaveLength(10)
    await expect(broker.create({})).rejects.toBeInstanceOf(AgentTaskLimitError)

    await sweepAgentTasks(nitroTarget(), {
      channel: fakeChannel(),
      vaultAccess,
    })
    expect(await rows()).toHaveLength(9)
    await withPoolLoop(() => broker.create({}))
    expect(await rows()).toHaveLength(10)
  })

  it("runs 33 ingest shards of two organizations on two brokers, at most 8 at a time, while a chat and another workflow run", async () => {
    const url = process.env.DATABASE_URL ?? ""
    const namespaceId = `agent-task-limit-${randomUUID()}`
    const backend = await BackendPostgres.connect(url, {
      runMigrations: false,
      namespaceId,
    })
    const ow = new OpenWorkflow({ backend })
    const orgs = await Promise.all([limitOrg(), limitOrg()])
    // Each broker has its own channel, as two worker processes have.
    const brokers = [0, 1].map(() => {
      const channel = fakeChannel()
      return {
        chat: provider(channel),
        ingest: provider(channel, true),
      }
    })
    const at = <T>(list: T[], n: number): T => list[n % list.length] as T
    let running = 0
    let peak = 0
    let open: () => void = () => undefined
    const gate = new Promise<void>((done) => {
      open = done
    })
    const shardWorkflow = defineWorkflow(
      { name: "limit-shard", retryPolicy: { maximumAttempts: 1 } },
      async ({ input, step }: { input: { shard: number }; step: Step }) => {
        const sandbox = ingestSandbox({
          ...at(orgs, input.shard),
          runId: "run_limit",
          shard: input.shard,
          isolation: "nitro",
          provider: at(brokers, input.shard >> 1).ingest,
          image: "nitro-agent",
        })
        await runSandboxStep(
          step,
          { name: "ensure-sandbox", retryPolicy: { maximumAttempts: 1 } },
          async () => {
            await sandbox.ensure()
            running += 1
            peak = Math.max(peak, running)
            await gate
            running -= 1
            await sandbox.destroy()
            return {}
          },
        )
        return input.shard
      },
    )
    const otherWorkflow = defineWorkflow(
      { name: "limit-other", retryPolicy: { maximumAttempts: 1 } },
      async ({ step }: { step: Step }) =>
        step.run({ name: "work" }, async () => "done"),
    )
    ow.implementWorkflow(shardWorkflow.spec, shardWorkflow.fn)
    ow.implementWorkflow(otherWorkflow.spec, otherWorkflow.fn)
    // The 8 shards that run leave 4 slots: shards that kept a slot during
    // their wait would fill them.
    const worker = ow.newWorker({ concurrency: 12 })
    try {
      await withPoolLoop(() =>
        withPoolLoop(async () => {
          const shards = await Promise.all(
            Array.from({ length: 33 }, (_, shard) =>
              ow.runWorkflow(shardWorkflow.spec, { shard }),
            ),
          )
          await worker.start()
          const parked = async () => {
            const { rows: found } = await getSystemDb().execute<{
              n: number
            }>(sql`
              select count(distinct workflow_run_id)::int as n
              from openworkflow.step_attempts
              where namespace_id = ${namespaceId} and kind = 'sleep'`)
            return found[0]?.n
          }
          await vi.waitFor(
            async () => {
              expect(running).toBe(8)
              expect(await parked()).toBe(25)
            },
            { timeout: 40_000, interval: 200 },
          )

          // The other workflow finishes while each shard runs or waits.
          const other = await ow.runWorkflow(otherWorkflow.spec, {})
          expect(await other.result({ timeoutMs: 5_000 })).toBe("done")

          // Two chats start in the places that ingest leaves. A third one
          // is refused, and its message does not blame its organization.
          const chat = (n: number) =>
            withConversationSandboxSlots(at(brokers, n).chat, {
              ...at(orgs, n),
              conversationId: `conv_limit_${n}`,
              provider: "nitro",
              image: "nitro-agent",
              revision: {
                workspaceId: at(orgs, n).workspaceId,
                remote: {
                  url: "https://example.test/context.git",
                  connectionId: null,
                },
                sha: "a".repeat(40),
                generation: 1,
                defaultBranch: "main",
                access: "read",
              },
            }).create({ id: `chat-limit-${at(orgs, n).orgId}-${n}` })
          const chats = await Promise.all([chat(0), chat(1)])
          const refused = await chat(2).catch((error: unknown) => error)
          expect(refused).toBeInstanceOf(SandboxCapacityError)
          expect(refused).toMatchObject({
            code: "sandbox_capacity",
            message:
              "All chat sandboxes are in use right now. Try again in a few minutes.",
          })
          expect(
            (await rows()).filter((row) => row.state === "claimed"),
          ).toHaveLength(10)
          await Promise.all(chats.map((handle) => handle.destroy()))

          open()
          // A clock that runs fast: each sleep ends now.
          let done = false
          const clock = (async () => {
            while (!done) {
              await getSystemDb().execute(sql`
                update openworkflow.step_attempts
                set context = jsonb_set(context, '{resumeAt}', '"1970-01-01T00:00:00.000Z"')
                where namespace_id = ${namespaceId}
                  and kind = 'sleep' and status = 'running'`)
              await getSystemDb().execute(sql`
                update openworkflow.workflow_runs set available_at = now()
                where namespace_id = ${namespaceId}
                  and status = 'running' and worker_id is null
                  and available_at > now()`)
              await new Promise((resolve) => setTimeout(resolve, 200))
            }
          })()
          try {
            const results = await Promise.all(
              shards.map((run) => run.result({ timeoutMs: 60_000 })),
            )
            expect(results).toEqual(Array.from({ length: 33 }, (_, n) => n))
          } finally {
            done = true
            await clock
          }
        }),
      )
      expect(peak).toBe(8)
    } finally {
      open()
      await worker.stop()
      await backend.stop()
      await closeOpenWorkflowClient()
      for (const { orgId } of orgs)
        await getSystemDb()
          .delete(organizations)
          .where(eq(organizations.id, orgId))
    }
  })

  it("claims no task after the claim wait of 3 minutes", async () => {
    vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "2")
    await tickUntil(async () => (await readyRows()).length === 2)
    // Another holder of the URLs put the start marker of each pool task.
    for (const row of await readyRows()) objects.set(`${row.taskKey}/start`, "")
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // The first check takes the whole claim wait.
    onMarkerHead = async () => {
      vi.setSystemTime(Date.now() + 3 * 60_000 + 1000)
      onMarkerHead = async () => undefined
    }

    await expect(provider(fakeChannel()).create({})).rejects.toThrow(
      "No agent task became ready in time",
    )

    expect(ecs.stopped).toHaveLength(1)
    expect(await readyRows()).toHaveLength(1)
  })

  it("ends a config write that does not answer at the handoff deadline", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // The deadline is half a second away at the write, and S3 never answers.
    onMarkerHead = async () => {
      vi.setSystemTime(Date.now() + 29_500)
      onMarkerHead = async () => undefined
    }
    configPutStalls = 1
    const started = performance.now()

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(performance.now() - started).toBeLessThan(5_000)
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))

    // S3 stores the write late, after the first cleanup.
    const [row] = await rows()
    expect(row?.state).toBe("failing")
    const config = `${row?.taskKey}/config.json`
    objects.set(config, "{}")
    vi.useRealTimers()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(objects.has(config)).toBe(false)
    expect((await rows()).map((each) => each.state)).toEqual(["failing"])

    await configSettled()
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(await rows()).toEqual([])
  })

  it("writes no config after the handoff deadline of the database clock, also when the clock of the broker is slow", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [first] = await readyRows()
    const channel = fakeChannel()
    // For Postgres, the deadline passes while the broker checks the marker.
    onMarkerHead = async () => {
      await claimedBefore(channel.opened[0] ?? "", 31_000)
      onMarkerHead = async () => undefined
    }

    const handle = await withPoolLoop(() => provider(channel).create({}))

    expect(configPuts.map((put) => put.key)).not.toContain(
      `${first?.taskKey}/config.json`,
    )
    expect((await claimedRow(handle.id))?.taskArn).not.toBe(first?.taskArn)
  })

  it("deletes the vault of a failed handoff before its config delete", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    configPutErrors = 1
    // The config delete of the failure does not answer yet.
    let open: () => void = () => undefined
    configDeleteGates = [new Promise<void>((done) => (open = done))]

    const created = provider(channel).create({})
    await vi.waitFor(() =>
      expect(vaultsDeleted.toSorted()).toEqual(
        vaultsOf(channel.opened[0] ?? ""),
      ),
    )
    expect(configDeletes).toBe(0)
    open()

    await expect(created).rejects.toThrow()
    expect(configDeletes).toBeGreaterThan(0)
  })

  it("deletes the vault of a create that failed before its handoff while its channel close stalls", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    objects.set(`${ready?.taskKey}/start`, "")
    // The delete of the discarded claim finds no row: the session ends.
    onMarkerHead = async () => {
      await getSystemDb()
        .delete(agentSandboxPoolTasks)
        .where(eq(agentSandboxPoolTasks.id, ready?.id ?? ""))
    }
    const channel = fakeChannel()
    let open: () => void = () => undefined
    channel.closeGates = [new Promise<void>((done) => (open = done))]

    const created = provider(channel).create({})
    await vi.waitFor(() => expect(channel.closeArrivals).toBe(1))
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    open()

    await expect(created).rejects.toThrow()
  })

  it("claims no task when the channel gives no handle", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    channel.handleFails = true

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
    expect(configPuts).toEqual([])
    expect((await rows()).map((row) => row.state)).toEqual(["ready"])
  })

  it("ends the config delete after the start marker at the handoff deadline", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // The deadline is half a second away at the write.
    onMarkerHead = async () => {
      vi.setSystemTime(Date.now() + 29_500)
      onMarkerHead = async () => undefined
    }
    // The first config delete never answers.
    configDeleteGates = [new Promise<void>(() => undefined)]
    const started = performance.now()

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(performance.now() - started).toBeLessThan(5_000)
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
  })

  it("raises the alarm for a start marker with no poll also when the config delete stalls", async () => {
    const events = captureLogs()
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    if (task) task.paused = true
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // Another holder of the URL puts the marker; the deadline is half a
    // second away, and the config delete never answers.
    onConfigPut = async (key) => {
      objects.set(key.replace("/config.json", "/start"), "")
      vi.setSystemTime(Date.now() + 29_500)
    }
    configDeleteGates = [new Promise<void>(() => undefined)]
    const channel = fakeChannel()
    channel.onFirstPoll = async () => {
      vi.setSystemTime(Date.now() + 300)
    }

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(events.map((event) => event.step)).toContain(
      "agent.sandbox.start_marker_taken",
    )
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
  })

  it("records no handoff that waited for a row lock past its deadline", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const handle = await provider(fakeChannel()).create({})
    const row = await claimedRow(handle.id)
    await getSystemDb()
      .update(agentSandboxPoolTasks)
      .set({ handedOffAt: null, claimedAt: new Date() })
      .where(eq(agentSandboxPoolTasks.id, row?.id ?? ""))
    // Another transaction holds the row past a deadline of half a second.
    let release: () => void = () => undefined
    let locked: () => void = () => undefined
    const isLocked = new Promise<void>((done) => (locked = done))
    const lock = getSystemDb().transaction(async (tx) => {
      await tx.execute(
        sql`select id from agent_sandbox_pool_tasks where id = ${row?.id ?? ""} for update`,
      )
      locked()
      await new Promise<void>((done) => (release = done))
    })
    await isLocked

    const recorded = markPoolTaskHandedOff(row?.id ?? "", 500)
    await new Promise((done) => setTimeout(done, 800))
    release()
    await lock

    expect(await recorded).toBe(false)
  })

  it("ends the handoff at the deadline that the sweep uses, also after a slow config write", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const [ready] = await readyRows()
    const task = ecs.tasks.get(ready?.taskArn ?? "")
    if (task) task.paused = true
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    // The write takes 31 s: after it, the sweep may delete the config.
    onConfigPut = async () => {
      vi.setSystemTime(Date.now() + 31_000)
    }
    const channel = fakeChannel()

    await expect(provider(channel).create({})).rejects.toThrow()

    expect(objects.has(`${ready?.taskKey}/config.json`)).toBe(false)
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(channel.opened[0] ?? ""))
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

  describe.each([
    { answer: "MISSING", absent: "hidden" },
    { answer: "AccessDenied", absent: "denied" },
  ] as const)("a task that ECS answers with $answer", ({ absent }) => {
    it("stays in the pool while it is young, and leaves the pool after 5 minutes", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const [ready] = await readyRows()
      const task = ecs.tasks.get(ready?.taskArn ?? "")
      if (!task) throw new Error("The pool task has no fake task")

      task[absent] = true
      await poolTick(nitroTarget())
      task[absent] = false
      await poolTick(nitroTarget())
      expect(await readyRows()).toEqual([ready])
      expect(ecs.stopped).toEqual([])

      task[absent] = true
      await startedBefore(ready?.id, 5 * 60_000 + 1000)
      await poolTick(nitroTarget())
      expect((await rows()).map((row) => row.id)).not.toContain(ready?.id)
    })

    it("keeps its session while it is young", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (!task) throw new Error("The session has no fake task")

      task[absent] = true
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      task[absent] = false
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(await claimedRow(handle.id)).toEqual(row)
      expect(vaultsDeleted).toEqual([])
      expect(ecs.stopped).toEqual([])

      // A stop that ECS shows ends the young session at once.
      task.status = "STOPPED"
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(await claimedRow(handle.id)).toBeUndefined()
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    })

    it("gets the config of its claim when ECS shows it again", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const [ready] = await readyRows()
      const task = ecs.tasks.get(ready?.taskArn ?? "")
      if (!task) throw new Error("The pool task has no fake task")
      onDescribe = async () => {
        task[absent] = true
        // The second read of the handoff finds the task.
        onDescribe = async () => {
          task[absent] = false
        }
      }

      const handle = await provider(fakeChannel()).create({})
      expect((await claimedRow(handle.id))?.id).toBe(ready?.id)
      expect(ecs.stopped).toEqual([])
    })

    it("is stopped when its session ends while it is young", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const broker = provider(fakeChannel())
      const handle = await broker.create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) task[absent] = true

      await broker.destroy({ id: handle.id })
      expect(ecs.stopped).toEqual([row?.taskArn])
      expect(await claimedRow(handle.id)).toBeUndefined()
    })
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

  describe("the events of the hosted watch", () => {
    const stepsOf = (events: Array<Record<string, unknown>>, step: string) =>
      events.filter((event) => event.step === step)

    it("logs the start time of a pool task once, when it becomes ready", async () => {
      const events = captureLogs()
      await tickUntil(async () => (await readyRows()).length === 1)
      const [ready] = await readyRows()

      const [admitted, ...more] = stepsOf(
        events,
        "agent-sandbox.pool-task-ready",
      )
      expect(more).toEqual([])
      expect(admitted).toMatchObject({
        taskKey: ready?.taskKey,
        startMs: expect.any(Number),
      })
    })

    it("logs one event for a claim that a task took at once", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const events = captureLogs()

      await provider(fakeChannel()).create({})

      expect(stepsOf(events, "agent-sandbox.claim")).toEqual([
        expect.objectContaining({
          outcome: "handed",
          waited: false,
          attempts: 1,
          discards: [],
          waitMs: expect.any(Number),
          handoffMs: expect.any(Number),
        }),
      ])
    })

    it("logs the discard of a claim that timed out, with no URL", async () => {
      vi.stubEnv("AGENT_SANDBOX_POOL_SIZE", "2")
      await tickUntil(async () => (await readyRows()).length === 2)
      for (const row of await readyRows())
        objects.set(`${row.taskKey}/start`, "")
      const events = captureLogs()
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
      onMarkerHead = async () => {
        vi.setSystemTime(Date.now() + 3 * 60_000 + 1000)
        onMarkerHead = async () => undefined
      }

      await expect(provider(fakeChannel()).create({})).rejects.toThrow(
        "No agent task became ready in time",
      )

      const [claim] = stepsOf(events, "agent-sandbox.claim")
      expect(claim).toMatchObject({
        outcome: "timed out",
        attempts: 1,
        discards: ["start marker"],
      })
      // The check of the start marker took the time, not the wait.
      expect(claim?.handoffMs).toBeGreaterThan(3 * 60_000)
      expect(claim?.waitMs).toBeLessThan(60_000)
      expect(stepsOf(events, "agent-sandbox.task-stopped")).toEqual([
        expect.objectContaining({
          reason: "The pool task cannot serve a claim",
        }),
      ])
      expect(JSON.stringify(events)).not.toMatch(/https?:\/\//)
    })

    it("logs the stop reason and the exit code of a pool task that ended before a session used it", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const [ready] = await readyRows()
      const task = ecs.tasks.get(ready?.taskArn ?? "")
      if (task) {
        task.status = "STOPPED"
        task.exitCode = 3
      }
      ecs.autoRun = false
      const events = captureLogs()

      await poolTick(nitroTarget())

      expect(stepsOf(events, "agent-sandbox.pool-task-ended")).toEqual([
        expect.objectContaining({
          taskKey: ready?.taskKey,
          state: "ready",
          cause: "the task does not run",
          stoppedReason: describeExit3.tasks[0]?.stoppedReason,
          exitCode: 3,
        }),
      ])
      expect(stepsOf(events, "agent-sandbox.task-stopped")).toEqual([
        expect.objectContaining({
          taskArn: ready?.taskArn,
          reason: "The pool task does not run",
        }),
      ])
    })

    it("logs the claim wait of a claim that finds no task in 3 minutes", async () => {
      const events = captureLogs()
      const start = Date.now()
      vi.useFakeTimers({ toFake: ["Date"], now: start })
      const create = provider(fakeChannel()).create({})
      const failed = expect(create).rejects.toThrow(
        "No agent task became ready in time",
      )
      await vi.waitFor(async () => {
        const waits = await getSystemDb().execute(
          sql`select id from agent_sandbox_waits`,
        )
        expect(waits.rows).toHaveLength(1)
      })
      vi.setSystemTime(start + 3 * 60_000 + 1000)
      await failed

      expect(stepsOf(events, "agent-sandbox.claim")).toEqual([
        expect.objectContaining({
          outcome: "timed out",
          reason: "wait for a task",
          waited: true,
          waitMs: expect.any(Number),
          handoffMs: 0,
          attempts: 0,
        }),
      ])
      expect(stepsOf(events, "agent-sandbox.claim")[0]?.waitMs).toBeGreaterThan(
        3 * 60_000,
      )
    })

    it("logs the step of a handoff that failed, and the stop of its task, with no URL", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const [ready] = await readyRows()
      // Another party wrote the config first.
      objects.set(`${ready?.taskKey}/config.json`, "{}")
      const task = ecs.tasks.get(ready?.taskArn ?? "")
      if (task) task.paused = true
      const events = captureLogs()

      await expect(provider(fakeChannel()).create({})).rejects.toThrow()

      expect(stepsOf(events, "agent-sandbox.claim")).toEqual([
        expect.objectContaining({
          outcome: "failed",
          reason: "config write",
          attempts: 1,
        }),
      ])
      expect(stepsOf(events, "agent-sandbox.task-stopped")).toEqual([
        expect.objectContaining({
          taskArn: ready?.taskArn,
          reason: "The agent session ended",
        }),
      ])
      expect(
        JSON.stringify(stepsOf(events, "agent-sandbox.claim")),
      ).not.toMatch(/https?:\/\//)
    })

    it("logs a lookup with no answer at the handoff deadline as that, not as a planted start marker", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const events = captureLogs()
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
      markerHeadErrors = 1
      onMarkerHead = async () => {
        vi.setSystemTime(Date.now() + 3 * 60_000 + 1000)
      }

      await expect(provider(fakeChannel()).create({})).rejects.toThrow()

      expect(stepsOf(events, "agent-sandbox.claim")).toEqual([
        expect.objectContaining({ discards: ["handoff deadline"] }),
      ])
      expect(stepsOf(events, "agent.sandbox.start_marker_taken")).toEqual([])
    })

    it("logs the stop of the task of a session that ends", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const handle = await provider(fakeChannel()).create({})
      const taskArn = (await claimedRow(handle.id))?.taskArn
      const events = captureLogs()

      await handle.destroy()

      expect(stepsOf(events, "agent-sandbox.task-stopped")).toEqual([
        expect.objectContaining({ taskArn, reason: "The agent session ended" }),
      ])
    })

    it("logs the exit code of a pool task that stopped before its claim", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const [ready] = await readyRows()
      const task = ecs.tasks.get(ready?.taskArn ?? "")
      if (task) {
        task.status = "STOPPED"
        task.exitCode = 3
      }
      const events = captureLogs()

      await withPoolLoop(() => provider(fakeChannel()).create({}))

      expect(stepsOf(events, "agent-sandbox.pool-task-ended")).toEqual([
        expect.objectContaining({ taskKey: ready?.taskKey, exitCode: 3 }),
      ])
    })

    it("logs a starting pool task that the sweep deletes at its start limit", async () => {
      ecs.autoRun = false
      await poolTick(nitroTarget())
      const [starting] = await rows()
      await getSystemDb()
        .update(agentSandboxPoolTasks)
        .set({ startedAt: new Date(Date.now() - 60 * 60_000) })
        .where(eq(agentSandboxPoolTasks.id, starting?.id ?? ""))
      const events = captureLogs()

      await sweepAgentTasks(nitroTarget(), {
        channel: fakeChannel(),
        vaultAccess,
      })

      expect(stepsOf(events, "agent-sandbox.pool-task-ended")).toEqual([
        expect.objectContaining({
          taskKey: starting?.taskKey,
          state: "starting",
          cause: "the task did not start in time",
        }),
      ])
      expect(stepsOf(events, "agent-sandbox.task-stopped")).toEqual([
        expect.objectContaining({
          reason: "The pool task did not start in time",
        }),
      ])
    })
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
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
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
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    })

    it("fails a claimed task with no handoff record after the deadline, and keeps a handed-off one", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const quiet = await provider(channel).create({})
      await tickUntil(async () => (await readyRows()).length === 1)
      const active = await provider(channel).create({})
      const quietRow = await claimedRow(quiet.id)
      // The broker of the quiet session stopped before its agent polled.
      await getSystemDb()
        .update(agentSandboxPoolTasks)
        .set({ handedOffAt: null })
        .where(eq(agentSandboxPoolTasks.id, quietRow?.id ?? ""))
      await claimedBefore(quiet.id, 61_000)
      await claimedBefore(active.id, 61_000)
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(ecs.stopped).toEqual([quietRow?.taskArn])
      // The row waits for a late config write of its broker.
      await configSettled()
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(await claimedRow(quiet.id)).toBeUndefined()
      expect(await claimedRow(active.id)).toBeDefined()
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(quiet.id))
      expect(channel.closed).toEqual([quiet.id])
    })

    it("fails the session of a claimed task that ECS no longer knows, with no stop", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      // Long after its start, ECS answers MISSING and does not list the task.
      if (task) {
        task.hidden = true
        task.status = "STOPPED"
      }
      await startedBefore(row?.id, 5 * 60_000 + 1000)
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(ecs.stopped).toEqual([])
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
      expect(await rows()).toEqual([])
    })

    it("fails the session of a claimed task whose DescribeTasks IAM refuses, and keeps the other sessions of the call", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const gone = await provider(channel).create({})
      await tickUntil(async () => (await readyRows()).length === 1)
      const live = await provider(channel).create({})
      const goneRow = await claimedRow(gone.id)
      const task = ecs.tasks.get(goneRow?.taskArn ?? "")
      // The task with no tag to match: hosted's role may not read it.
      if (task) task.denied = true
      await startedBefore(goneRow?.id, 5 * 60_000 + 1000)
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(gone.id))
      expect(await claimedRow(gone.id)).toBeUndefined()
      expect((await claimedRow(live.id))?.state).toBe("claimed")
    })

    it("keeps a session whose handoff record comes after the read of the sweep", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      await getSystemDb()
        .update(agentSandboxPoolTasks)
        .set({ handedOffAt: null })
        .where(eq(agentSandboxPoolTasks.id, row?.id ?? ""))
      await claimedBefore(handle.id, 31_000)
      // The broker records the handoff while the sweep asks ECS.
      onDescribe = async () => {
        await getSystemDb()
          .update(agentSandboxPoolTasks)
          .set({ handedOffAt: new Date() })
          .where(eq(agentSandboxPoolTasks.id, row?.id ?? ""))
      }

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect((await claimedRow(handle.id))?.state).toBe("claimed")
      expect(vaultsDeleted).toEqual([])
    })

    it("stops an agent task with no row when another batch of DescribeTasks gets no answer", async () => {
      ecs.autoRun = false
      const orphans = Array.from({ length: 101 }, () => startFakeTask({}, 61))
      const kept = orphans[0]
      describeFailsWithout = kept?.arn

      await sweepAgentTasks(nitroTarget(), {
        channel: fakeChannel(),
        vaultAccess,
      })

      expect(ecs.stopped).toContain(kept?.arn)
    })

    it("deletes the vault of a failed session while the move of another claim waits for a lock", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const failed = await provider(channel).create({})
      await tickUntil(async () => (await readyRows()).length === 1)
      const blocked = await provider(channel).create({})
      await markPoolTaskFailing((await claimedRow(failed.id))?.id ?? "")
      const blockedRow = await claimedRow(blocked.id)
      const task = ecs.tasks.get(blockedRow?.taskArn ?? "")
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      // Another transaction holds the row of the stopped claim.
      let release: () => void = () => undefined
      let locked: () => void = () => undefined
      const isLocked = new Promise<void>((done) => (locked = done))
      const lock = getSystemDb().transaction(async (tx) => {
        await tx.execute(
          sql`select id from agent_sandbox_pool_tasks where id = ${blockedRow?.id ?? ""} for update`,
        )
        locked()
        await new Promise<void>((done) => (release = done))
      })
      await isLocked

      const sweep = sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      await vi.waitFor(() =>
        expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(failed.id)),
      )

      release()
      await lock
      await sweep
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(failed.id, blocked.id))
    })

    it("cleans up in the same pass a session whose move to failing ran twice, and raises the alarm of its exit code 3", async () => {
      const events = captureLogs()
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) {
        task.status = "STOPPED"
        task.exitCode = 3
      }
      ecs.autoRun = false
      // The first move of the sweep committed, but its answer was lost, so
      // Postgres runs the move again and finds no claimed row.
      onDescribe = async () => {
        await markPoolTaskFailing(row?.id ?? "")
      }

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(events.map((event) => event.step)).toContain(
        "agent.sandbox.start_marker_taken",
      )
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
      expect(await rows()).toEqual([])
    })

    it("fails no handoff before its deadline on the database clock, also when the clock of the sweep is fast", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      // A claim of a moment ago, with no handoff record yet.
      await getSystemDb()
        .update(agentSandboxPoolTasks)
        .set({ handedOffAt: null })
        .where(eq(agentSandboxPoolTasks.id, row?.id ?? ""))
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 })

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect((await claimedRow(handle.id))?.state).toBe("claimed")
      expect(vaultsDeleted).toEqual([])
    })

    it("deletes the vault of each failed session before it waits for a channel close", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const first = await provider(channel).create({})
      await tickUntil(async () => (await readyRows()).length === 1)
      const second = await provider(channel).create({})
      for (const id of [first.id, second.id]) {
        const task = ecs.tasks.get((await claimedRow(id))?.taskArn ?? "")
        if (task) task.status = "STOPPED"
      }
      ecs.autoRun = false
      // The first channel close does not answer.
      let open: () => void = () => undefined
      channel.closeGates = [new Promise<void>((done) => (open = done))]

      const sweep = sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      // Both vaults go while the first close stalls.
      await vi.waitFor(() =>
        expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(first.id, second.id)),
      )
      open()
      await sweep
      expect(await rows()).toEqual([])
    })

    it("cleans up a failed session whose broker stopped after its move", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      // A broker moved the row and stopped before it cleaned up.
      await markPoolTaskFailing(row?.id ?? "")
      ecs.autoRun = false

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
      expect(channel.closed).toEqual([handle.id])
      expect(ecs.stopped).toEqual([row?.taskArn])
      expect(await rows()).toEqual([])
    })

    it("deletes the vault of each failed session while the vault delete of another one stalls", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const first = await provider(channel).create({})
      await tickUntil(async () => (await readyRows()).length === 1)
      const second = await provider(channel).create({})
      for (const id of [first.id, second.id]) {
        const task = ecs.tasks.get((await claimedRow(id))?.taskArn ?? "")
        if (task) task.status = "STOPPED"
      }
      ecs.autoRun = false
      // The first vault delete does not answer.
      let open: () => void = () => undefined
      vaultDeleteGates = [new Promise<void>((done) => (open = done))]

      const sweep = sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      await vi.waitFor(() => expect(vaultsDeleted).toHaveLength(3))

      open()
      await sweep
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(first.id, second.id))
      expect(await rows()).toEqual([])
    })

    it("fails the session of a stopped task when another batch of DescribeTasks gets no answer", async () => {
      ecs.autoRun = false
      const now = new Date()
      const tasks = Array.from({ length: 101 }, () =>
        startFakeTask({ AGENT_CONFIG_URL: "", AGENT_START_MARKER_URL: "" }),
      )
      for (const task of tasks) task.status = "RUNNING"
      const stopped = tasks[100]
      if (stopped) stopped.status = "STOPPED"
      const sessions = tasks.map((task, index) => ({
        id: `apt_batch${index}`,
        taskKey: `${index}`.padStart(32, "0"),
        state: "claimed" as const,
        taskArn: task.arn,
        sessionId: `${index}`.padStart(32, "f"),
        claimedAt: now,
        handedOffAt: now,
      }))
      await getSystemDb().insert(agentSandboxPoolTasks).values(sessions)
      const stoppedSession = sessions[100]?.sessionId ?? ""
      for (const name of vaultsOf(stoppedSession)) vaults.add(name)
      describeFailsWithout = stopped?.arn

      await sweepAgentTasks(nitroTarget(), {
        channel: fakeChannel(),
        vaultAccess,
      })

      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(stoppedSession))
      expect((await claimedRow(stoppedSession))?.state).not.toBe("claimed")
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

      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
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
      // One of the two vaults is left, so the row stays.
      expect(vaultsDeleted).toHaveLength(1)

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
      expect(await claimedRow(handle.id)).toBeUndefined()
    })

    it("cleans up a failed session in one sweep when two sweeps try again at the same time, and never deletes the vault of a new session", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const sandboxes = provider(channel)
      const failed = await sandboxes.create({})
      const row = await claimedRow(failed.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) task.status = "STOPPED"
      vaultDeleteErrors = 1
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect((await claimedRow(failed.id))?.state).toBe("failing")
      // The caller starts the session again while the failed row stays.
      await tickUntil(async () => (await readyRows()).length === 1)
      const retry = await sandboxes.create({})
      ecs.autoRun = false
      const closedBefore = channel.closed.length

      await Promise.all([
        sweepAgentTasks(nitroTarget(), { channel, vaultAccess }),
        sweepAgentTasks(nitroTarget(), { channel, vaultAccess }),
      ])

      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(failed.id))
      expect(channel.closed.slice(closedBefore)).toEqual([])
      expect(await claimedRow(failed.id)).toBeUndefined()
      expect((await claimedRow(retry.id))?.state).toBe("claimed")
    })

    it("keeps a failed session until its config is deleted", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const config = `${row?.taskKey}/config.json`
      // A config that a broker left when it stopped in its handoff.
      objects.set(config, "{}")
      await getSystemDb()
        .update(agentSandboxPoolTasks)
        .set({ handedOffAt: null })
        .where(eq(agentSandboxPoolTasks.id, row?.id ?? ""))
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      configDeleteErrors = 1

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect((await claimedRow(handle.id))?.state).toBe("failing")
      expect(objects.has(config)).toBe(true)
      // The other steps ran: the credential stops working at once.
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
      expect(channel.closed).toEqual([handle.id])

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(objects.has(config)).toBe(false)
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
      expect(channel.closed).toEqual([handle.id])
      // The row waits for a late config write of its broker.
      await configSettled()
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(await claimedRow(handle.id)).toBeUndefined()
    })

    it("keeps a failed session until its channel is closed", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      channel.closeErrors = 1

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect((await claimedRow(handle.id))?.state).toBe("failing")
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(channel.closed).toEqual([handle.id])
      expect(await claimedRow(handle.id)).toBeUndefined()
    })

    it("fails a session whose task stopped when ListTasks does not answer", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const task = ecs.tasks.get(row?.taskArn ?? "")
      if (task) task.status = "STOPPED"
      ecs.autoRun = false
      listTasksErrors = 1

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(await claimedRow(handle.id)).toBeUndefined()
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    })

    /**
     * Starts an ingest sandbox through the slots and the store, as a shard
     * does. With `stops`, its broker goes no further once the session has
     * its task: no sandbox row names the session.
     */
    async function startShard(channel: NitroChannel, stops: boolean) {
      let created: (id: string) => void = () => undefined
      const sessionId = new Promise<string>((done) => {
        created = done
      })
      const sessions = provider(channel, true)
      let end: () => void = () => undefined
      const ended = new Promise<void>((_, reject) => {
        end = () => reject(new Error("The test ended"))
      })
      const sandbox = ingestSandbox({
        ...(await limitOrg()),
        runId: `run_${randomUUID()}`,
        shard: 0,
        isolation: "nitro",
        provider: {
          ...sessions,
          create: async (input) => {
            const handle = await sessions.create(input)
            created(handle.id)
            if (stops) await ended
            return handle
          },
        },
        image: "nitro-agent",
      })
      const ensured = sandbox.ensure().then(
        () => undefined,
        () => undefined,
      )
      const id = await sessionId
      if (!stops) await ensured
      return {
        id,
        end: async () => {
          end()
          await ensured
        },
      }
    }

    it("ends a session whose broker stopped before a sandbox row named it, 5 minutes after its claim", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const shard = await startShard(channel, true)
      try {
        const row = await claimedRow(shard.id)
        expect(row?.handedOffAt).not.toBeNull()
        channel.holderGone = true
        ecs.autoRun = false

        await claimedBefore(shard.id, 4 * 60_000)
        await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
        expect((await claimedRow(shard.id))?.state).toBe("claimed")

        await claimedBefore(shard.id, 6 * 60_000)
        await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

        expect(ecs.stopped).toEqual([row?.taskArn])
        expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(shard.id))
        expect(channel.closed).toEqual([shard.id])
        expect(await rows()).toEqual([])
      } finally {
        await shard.end()
      }
    })

    it("keeps a session whose sandbox is still created after an hour, while its broker answers", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const shard = await startShard(channel, true)
      try {
        await claimedBefore(shard.id, 3600_000)
        await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

        expect((await claimedRow(shard.id))?.state).toBe("claimed")
        expect(vaultsDeleted).toEqual([])
      } finally {
        await shard.end()
      }
    })

    it("keeps a session that a sandbox row names, also when its channel does not answer", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const shard = await startShard(channel, false)
      channel.holderGone = true
      await claimedBefore(shard.id, 3600_000)

      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      const row = await claimedRow(shard.id)
      expect(row?.state).toBe("claimed")
      expect(row?.recordedAt).not.toBeNull()
      expect(vaultsDeleted).toEqual([])
    })

    it("keeps a session that a sandbox row names while the sweep asks its channel", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      await claimedBefore(handle.id, 6 * 60_000)
      const { orgId } = await limitOrg()
      const asked = {
        ...channel,
        handle: () =>
          ({
            process: {
              exec: async () => {
                await withOrgDbContext(orgId, (db) =>
                  markPoolSessionRecorded(db, handle.id),
                )
                throw new Error("The holder of the channel does not answer")
              },
            },
          }) as unknown as SandboxHandle,
      }

      await sweepAgentTasks(nitroTarget(), { channel: asked, vaultAccess })

      expect((await claimedRow(handle.id))?.state).toBe("claimed")
      expect(vaultsDeleted).toEqual([])
    })

    it("deletes the channel row of a broker that stopped before its claim, after 10 minutes", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const claimed = await provider(channel).create({})
      const prefix = randomUUID()
      const row = (sessionId: string, minutes: number) => ({
        sessionId,
        holder: "10.0.1.5:14330",
        holderMac: "mac",
        createdAt: new Date(Date.now() - minutes * 60_000),
      })
      const ids = [claimed.id, `${prefix}-waits`, `${prefix}-left`]
      await getSystemDb()
        .insert(sandboxChannels)
        .values([
          row(claimed.id, 60),
          row(`${prefix}-waits`, 9),
          row(`${prefix}-left`, 11),
        ])
      try {
        await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

        const left = await getSystemDb()
          .select({ id: sandboxChannels.sessionId })
          .from(sandboxChannels)
          .where(inArray(sandboxChannels.sessionId, ids))
        expect(left.map(({ id }) => id).toSorted()).toEqual(
          [claimed.id, `${prefix}-waits`].toSorted(),
        )
      } finally {
        await getSystemDb()
          .delete(sandboxChannels)
          .where(inArray(sandboxChannels.sessionId, ids))
      }
    })

    it("ends a session 8 hours after its claim", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      const services = { channel, vaultAccess }

      await claimedBefore(handle.id, 8 * 3600_000 - 60_000)
      await sweepAgentTasks(nitroTarget(), services)
      expect(await claimedRow(handle.id)).toBeDefined()

      await claimedBefore(handle.id, 8 * 3600_000 + 1000)
      await sweepAgentTasks(nitroTarget(), services)

      expect(ecs.stopped).toEqual([row?.taskArn])
      expect(await claimedRow(handle.id)).toBeUndefined()
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    })

    it("fails a claim whose handoff did not end by its deadline, and deletes the config that its broker left, but not during the handoff", async () => {
      await tickUntil(async () => (await readyRows()).length === 1)
      const channel = fakeChannel()
      const handle = await provider(channel).create({})
      const row = await claimedRow(handle.id)
      // Its broker stopped after the config write.
      await getSystemDb()
        .update(agentSandboxPoolTasks)
        .set({ handedOffAt: null })
        .where(eq(agentSandboxPoolTasks.id, row?.id ?? ""))
      const config = `${row?.taskKey}/config.json`
      objects.set(config, "{}")

      // A claim of a moment ago: its agent may not have read the config.
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(objects.has(config)).toBe(true)
      expect((await claimedRow(handle.id))?.state).toBe("claimed")

      // No broker ended the handoff.
      await claimedBefore(handle.id, 31_000)
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })

      expect(objects.has(config)).toBe(false)
      expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
      // The row waits for a late config write of its broker.
      await configSettled()
      await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
      expect(await claimedRow(handle.id)).toBeUndefined()
    })
  })

  it("stops the task of a session that ends, and closes its channel and its vault once", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    const sandboxes = provider(channel)
    const handle = await sandboxes.create({})
    const row = await claimedRow(handle.id)

    await Promise.all([
      sandboxes.destroy({ id: handle.id }),
      sandboxes.destroy({ id: handle.id }),
    ])

    // Each cleanup step is safe to run twice.
    expect(new Set(ecs.stopped)).toEqual(new Set([row?.taskArn]))
    expect(channel.closed).toEqual([handle.id])
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    expect(await claimedRow(handle.id)).toBeUndefined()
  })

  it("ends the session when the caller destroys its handle", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    const handle = await provider(channel).create({})
    const row = await claimedRow(handle.id)
    ecs.autoRun = false

    await handle.destroy()

    expect(ecs.stopped).toEqual([row?.taskArn])
    expect(channel.closed).toEqual([handle.id])
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    expect(await rows()).toEqual([])
  })

  it("deletes the vault of a session that ends also when Postgres does not answer", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    const sandboxes = provider(channel)
    const handle = await sandboxes.create({})
    const row = await claimedRow(handle.id)
    ecs.autoRun = false
    const pointBack = await failNextDbStatement()

    await expect(sandboxes.destroy({ id: handle.id })).rejects.toThrow()
    await pointBack()
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))

    // The agent exits on the 407 of the deleted vault; the sweep does the rest.
    const task = ecs.tasks.get(row?.taskArn ?? "")
    if (task) task.status = "STOPPED"
    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(channel.closed).toEqual([handle.id])
    expect(await rows()).toEqual([])
  })

  it("keeps the row of a session that ends until its vault is deleted", async () => {
    await tickUntil(async () => (await readyRows()).length === 1)
    const channel = fakeChannel()
    const sandboxes = provider(channel)
    const handle = await sandboxes.create({})
    ecs.autoRun = false
    // The deletes at once and the deletes of the cleanup all fail.
    vaultDeleteErrors = 4

    await sandboxes.destroy({ id: handle.id })
    expect((await claimedRow(handle.id))?.state).toBe("failing")
    expect(vaultsDeleted).toEqual([])

    await sweepAgentTasks(nitroTarget(), { channel, vaultAccess })
    expect(vaultsDeleted.toSorted()).toEqual(vaultsOf(handle.id))
    expect(await claimedRow(handle.id)).toBeUndefined()
  })
})

/** The evlog events of the test, from the global drain. */
function captureLogs() {
  const events: Array<Record<string, unknown>> = []
  initLogger({
    env: { service: "ctxpipe-backend", environment: "test" },
    pretty: false,
    drain: (ctx) => {
      events.push(ctx.event as Record<string, unknown>)
    },
  })
  return events
}

async function claimedRow(sessionId: string) {
  const [row] = await getSystemDb()
    .select()
    .from(agentSandboxPoolTasks)
    .where(eq(agentSandboxPoolTasks.sessionId, sessionId))
  return row
}
