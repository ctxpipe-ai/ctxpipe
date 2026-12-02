import { runInNewContext } from "node:vm"

import * as ecs from "@aws-sdk/client-ecs"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { isCompleteSource, onEventSource } from "./internal/run-task-provider"

// The handlers run as Lambda runs them, with the real `@aws-sdk/client-ecs`.
// msw answers the ECS API at the HTTP level.
//
// The task answers below are written by hand: this repository has no
// recording of RunTask and DescribeTasks of a stack yet. Each one is
// marked. Replace the marked healthy answers with a recording of a sandbox
// stack (lessons-learned "AWS test fakes replay answers from a real stack").

const region = "us-east-1"
const cluster = `arn:aws:ecs:${region}:111111111111:cluster/c`
const taskArn = `arn:aws:ecs:${region}:111111111111:task/c/0123456789abcdef`

let answer: Record<string, unknown> = {}
const sent: string[] = []
const bodies: Record<string, unknown>[] = []
const server = setupServer(
  http.post(`https://ecs.${region}.amazonaws.com/`, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1] ?? ""
    sent.push(action)
    bodies.push((await request.json()) as Record<string, unknown>)
    // Written by hand: the task of the provider that ListTasks finds.
    if (action === "ListTasks") answer = { taskArns: [taskArn] }
    if (action === "StopTask") answer = { task: { taskArn } }
    return HttpResponse.json(answer, {
      headers: { "content-type": "application/x-amz-json-1.1" },
    })
  }),
)

beforeAll(() => {
  vi.stubEnv("AWS_REGION", region)
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIATEST")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-secret")
  server.listen({ onUnhandledRequest: "error" })
})
afterEach(() => {
  sent.length = 0
  bodies.length = 0
})
afterAll(() => {
  server.close()
  vi.unstubAllEnvs()
})

type Handler = (event: unknown) => Promise<Record<string, unknown>>

/** Loads the inline source of a handler, as Lambda does. */
function load(source: string) {
  const log = vi.fn()
  const exports: Record<string, Handler> = {}
  runInNewContext(source, {
    // Lambda gives the handler the AWS SDK: the same client here.
    require: () => ecs,
    exports,
    console: { log },
    Date,
    JSON,
    Math,
    Number,
    String,
    Error,
  })
  return { exports, log }
}

const waitEvent = (minutesAgo: number, limitSeconds?: number) => ({
  RequestType: "Create",
  ResourceProperties: limitSeconds
    ? { StopWaitingAfterSeconds: String(limitSeconds) }
    : {},
  Data: {
    ClusterArn: cluster,
    TaskArn: taskArn,
    StartedAt: String(Date.now() - minutesAgo * 60_000),
  },
})

/** A DescribeTasks answer with one task. */
const described = (task: Record<string, unknown>) => ({
  tasks: [{ taskArn, clusterArn: cluster, ...task }],
  failures: [],
})

describe("the task provider of the CDK", () => {
  it("reports success with a log line when the task still runs at the wait limit", async () => {
    // Written by hand (healthy state): a running task.
    answer = described({ lastStatus: "RUNNING", desiredStatus: "RUNNING" })
    const { exports, log } = load(isCompleteSource("codesearch-old-data"))
    await expect(
      exports["isComplete"]?.(waitEvent(46, 45 * 60)),
    ).resolves.toEqual({
      IsComplete: true,
      Data: { StoppedReason: "STILL_RUNNING" },
    })
    expect(sent).toEqual(["DescribeTasks"])
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        `The codesearch-old-data task ${taskArn} still runs after`,
      ),
    )
  })

  it("keeps waiting before the limit, and with no limit (migrate)", async () => {
    // Written by hand (healthy state): a running task.
    answer = described({ lastStatus: "RUNNING", desiredStatus: "RUNNING" })
    const { exports } = load(isCompleteSource("migrate"))
    await expect(
      exports["isComplete"]?.(waitEvent(10, 45 * 60)),
    ).resolves.toEqual({ IsComplete: false })
    await expect(exports["isComplete"]?.(waitEvent(600))).resolves.toEqual({
      IsComplete: false,
    })
  })

  it("fails for a task that did not start, and for a container with no exit code", async () => {
    // Written by hand (failure states that a healthy stack cannot show).
    for (const stopped of [
      {
        lastStatus: "STOPPED",
        stopCode: "TaskFailedToStart",
        stoppedReason: "CannotPullContainerError",
        containers: [{ name: "remove", lastStatus: "STOPPED" }],
      },
      {
        lastStatus: "STOPPED",
        containers: [{ name: "remove", lastStatus: "STOPPED" }],
      },
      {
        lastStatus: "STOPPED",
        stopCode: "EssentialContainerExited",
        containers: [{ name: "remove", lastStatus: "STOPPED", exitCode: 1 }],
      },
      { lastStatus: "STOPPED", containers: [] },
    ]) {
      answer = described(stopped)
      const { exports } = load(isCompleteSource("x"))
      await expect(exports["isComplete"]?.(waitEvent(1))).rejects.toThrow(
        /The x task failed/,
      )
    }
  })

  it("completes when each container exits with 0", async () => {
    // Written by hand (healthy state): a task that ended with exit 0.
    answer = described({
      lastStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      stoppedReason: "Essential container in task exited",
      containers: [{ name: "remove", lastStatus: "STOPPED", exitCode: 0 }],
    })
    const { exports } = load(isCompleteSource("x"))
    await expect(exports["isComplete"]?.(waitEvent(1))).resolves.toMatchObject({
      IsComplete: true,
    })
  })

  it("starts no task at an update of a resource that runs at create only", async () => {
    const { exports } = load(onEventSource("x"))
    await expect(
      exports["onEvent"]?.({
        RequestType: "Update",
        PhysicalResourceId: "ctxpipe-x",
        ResourceProperties: { RunAt: "create" },
      }),
    ).resolves.toEqual({
      PhysicalResourceId: "ctxpipe-x",
      Data: { Skipped: "true" },
    })
    const { exports: wait } = load(isCompleteSource("x"))
    await expect(
      wait["isComplete"]?.({
        RequestType: "Update",
        ResourceProperties: {},
        Data: { Skipped: "true" },
      }),
    ).resolves.toEqual({ IsComplete: true })
    expect(sent).toEqual([])
  })

  it("stops the task of the provider at a delete (a rollback), and only then", async () => {
    const { exports } = load(onEventSource("codesearch-old-data"))
    await expect(
      exports["onEvent"]?.({
        RequestType: "Delete",
        PhysicalResourceId: "ctxpipe-codesearch-old-data",
        ResourceProperties: { ClusterArn: cluster, StopOnDelete: "true" },
      }),
    ).resolves.toMatchObject({ Data: { Skipped: "true" } })
    expect(sent).toEqual(["ListTasks", "StopTask"])
    expect(bodies[0]).toMatchObject({
      cluster,
      startedBy: "ctxpipe-codesearch-old-data",
    })
    expect(bodies[1]).toMatchObject({ cluster, task: taskArn })

    // migrate does not ask for it: a delete stops nothing.
    sent.length = 0
    await exports["onEvent"]?.({
      RequestType: "Delete",
      PhysicalResourceId: "ctxpipe-migrate",
      ResourceProperties: { ClusterArn: cluster },
    })
    expect(sent).toEqual([])
  })
})
