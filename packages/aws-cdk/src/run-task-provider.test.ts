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
import describedExit0 from "./recordings/ecs/describetasks-exit0.json"
import describedRunning from "./recordings/ecs/describetasks-running.json"
import listedRunning from "./recordings/ecs/listtasks-running.json"
import ranExit0 from "./recordings/ecs/runtask-exit0.json"
import ranRunning from "./recordings/ecs/runtask-running.json"
import stopped from "./recordings/ecs/stoptask.json"

// The handlers run as Lambda runs them, with the real `@aws-sdk/client-ecs`.
// msw answers the ECS API at the HTTP level.
//
// The ECS answers of a healthy task are recorded from real Fargate calls in
// the self-host sandbox account (2026-12-02), then sanitized: each id,
// account, address and name of the account is a placeholder
// (`src/recordings/ecs/`). The ListTasks and StopTask answers of a rollback
// are recorded the same way, on a second sandbox cluster. The failure states that a healthy stack cannot
// show are changed copies of a recorded task, and say so.

const region = "us-west-2"
const [runningTask] = describedRunning.tasks
const [exitedTask] = describedExit0.tasks
const cluster = runningTask?.clusterArn as string
const taskArn = runningTask?.taskArn as string

let answer: Record<string, unknown> = {}
/** ListTasks answers before the recorded one, in order. */
const listPages: Record<string, unknown>[] = []
const sent: string[] = []
const bodies: Record<string, unknown>[] = []
const server = setupServer(
  http.post(`https://ecs.${region}.amazonaws.com/`, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1] ?? ""
    sent.push(action)
    bodies.push((await request.json()) as Record<string, unknown>)
    // The rollback path: the recorded ListTasks and StopTask answers. The
    // other calls get `answer`.
    const body =
      action === "ListTasks"
        ? (listPages.shift() ?? listedRunning)
        : action === "StopTask"
          ? stopped
          : answer
    // The recordings are AWS CLI output, with ISO times. The ECS API sends
    // each time as epoch seconds.
    const wire = JSON.parse(JSON.stringify(body), (key, value) =>
      key.endsWith("At") && typeof value === "string"
        ? Date.parse(value) / 1000
        : value,
    )
    return HttpResponse.json(wire, {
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
  listPages.length = 0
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

const waitEvent = (minutesAgo: number) => ({
  RequestType: "Create",
  ResourceProperties: {},
  Data: {
    ClusterArn: cluster,
    TaskArn: taskArn,
    StartedAt: String(Date.now() - minutesAgo * 60_000),
  },
})

const noLimit = { stopWaitingAfterSeconds: 0, stopOnDelete: false }
const plain = { createOnly: false, stopOnDelete: false }
const stopping = { createOnly: true, stopOnDelete: true }

/** A failure state: the recorded stopped task, with `change` (by hand). */
const failed = (change: Record<string, unknown>) => ({
  tasks: [{ ...exitedTask, ...change }],
  failures: [],
})

describe("the task provider of the CDK", () => {
  it("reports success with a log line when the task still runs at the wait limit", async () => {
    answer = describedRunning
    const { exports, log } = load(
      isCompleteSource("codesearch-old-data", {
        stopWaitingAfterSeconds: 45 * 60,
        stopOnDelete: true,
      }),
    )
    await expect(exports["isComplete"]?.(waitEvent(46))).resolves.toEqual({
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
    answer = describedRunning
    const limited = load(
      isCompleteSource("x", {
        stopWaitingAfterSeconds: 45 * 60,
        stopOnDelete: false,
      }),
    ).exports
    await expect(limited["isComplete"]?.(waitEvent(10))).resolves.toEqual({
      IsComplete: false,
    })
    const { exports } = load(
      isCompleteSource("migrate", {
        stopWaitingAfterSeconds: 0,
        stopOnDelete: false,
      }),
    )
    await expect(exports["isComplete"]?.(waitEvent(600))).resolves.toEqual({
      IsComplete: false,
    })
  })

  it("fails for a task that did not start, and for a container with no exit code", async () => {
    // Failure states that a healthy stack cannot show, by hand.
    const [container] = exitedTask?.containers ?? []
    const { exitCode: _exit, ...noExitCode } = container ?? {}
    for (const change of [
      {
        stopCode: "TaskFailedToStart",
        stoppedReason: "CannotPullContainerError",
        containers: [noExitCode],
      },
      { containers: [noExitCode] },
      { containers: [{ ...container, exitCode: 1 }] },
      { containers: [] },
    ]) {
      answer = failed(change)
      const { exports } = load(isCompleteSource("x", noLimit))
      await expect(exports["isComplete"]?.(waitEvent(1))).rejects.toThrow(
        /The x task failed/,
      )
    }
  })

  it("completes when each container exits with 0", async () => {
    answer = describedExit0
    const { exports } = load(isCompleteSource("x", noLimit))
    await expect(exports["isComplete"]?.(waitEvent(1))).resolves.toMatchObject({
      IsComplete: true,
    })
  })

  it("starts no task at an update of a resource that runs at create only", async () => {
    const { exports } = load(
      onEventSource("x", { createOnly: true, stopOnDelete: false }),
    )
    await expect(
      exports["onEvent"]?.({
        RequestType: "Update",
        PhysicalResourceId: "ctxpipe-x",
        ResourceProperties: {},
      }),
    ).resolves.toEqual({
      PhysicalResourceId: "ctxpipe-x",
      Data: { Skipped: "true" },
    })
    const { exports: wait } = load(isCompleteSource("x", noLimit))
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
    // Recorded on another cluster, with a running task of the provider.
    const stopCluster = stopped.task.clusterArn
    const [stopTask] = listedRunning.taskArns
    expect(stopped.task.taskArn).toBe(stopTask)
    const { exports } = load(onEventSource("codesearch-old-data", stopping))
    await expect(
      exports["onEvent"]?.({
        RequestType: "Delete",
        PhysicalResourceId: "ctxpipe-codesearch-old-data",
        ResourceProperties: { ClusterArn: stopCluster },
      }),
    ).resolves.toMatchObject({ Data: { Skipped: "true" } })
    expect(sent).toEqual(["ListTasks", "StopTask"])
    expect(bodies[0]).toMatchObject({
      cluster: stopCluster,
      startedBy: stopped.task.startedBy,
    })
    expect(bodies[1]).toMatchObject({
      cluster: stopCluster,
      task: stopTask,
      reason: stopped.task.stoppedReason,
    })

    // migrate does not ask for it: a delete stops nothing.
    sent.length = 0
    const migrate = load(onEventSource("migrate", plain)).exports
    await migrate["onEvent"]?.({
      RequestType: "Delete",
      PhysicalResourceId: "ctxpipe-migrate",
      ResourceProperties: { ClusterArn: cluster },
    })
    expect(sent).toEqual([])
  })

  it("stops the tasks of each ListTasks page at a delete", async () => {
    // By hand: a first page with a next token (a sandbox stack has only one
    // task of the provider, so it cannot show two pages). The second page is
    // the recorded answer.
    const stopCluster = stopped.task.clusterArn
    const firstTask = stopped.task.taskArn.replace(
      /[^/]+$/,
      "ffffffffffffffffffffffffffffffff",
    )
    expect(firstTask).not.toBe(stopped.task.taskArn)
    listPages.push({ taskArns: [firstTask], nextToken: "page-2" })
    const { exports } = load(onEventSource("codesearch-old-data", stopping))
    await exports["onEvent"]?.({
      RequestType: "Delete",
      PhysicalResourceId: "ctxpipe-codesearch-old-data",
      ResourceProperties: { ClusterArn: stopCluster },
    })
    expect(sent).toEqual(["ListTasks", "ListTasks", "StopTask", "StopTask"])
    expect(bodies[1]).toMatchObject({ nextToken: "page-2" })
    expect([bodies[2]?.["task"], bodies[3]?.["task"]]).toEqual([
      firstTask,
      ...listedRunning.taskArns,
    ])
  })

  it("completes a delete only when each task of the provider has stopped, also one that ECS already stops", async () => {
    // Recorded answers: ListTasks (each page, desired RUNNING and STOPPED)
    // gives the task of the provider; DescribeTasks gives it first while ECS
    // stops it (the StopTask answer: desired STOPPED, last status RUNNING),
    // then stopped.
    const stopCluster = stopped.task.clusterArn
    const event = {
      RequestType: "Delete",
      PhysicalResourceId: "ctxpipe-codesearch-old-data",
      ResourceProperties: { ClusterArn: stopCluster },
      Data: { Skipped: "true" },
    }
    const { exports } = load(
      isCompleteSource("codesearch-old-data", {
        stopWaitingAfterSeconds: 45 * 60,
        stopOnDelete: true,
      }),
    )
    answer = { tasks: [stopped.task], failures: [] }
    await expect(exports["isComplete"]?.(event)).resolves.toEqual({
      IsComplete: false,
    })
    expect(sent).toEqual(["ListTasks", "ListTasks", "DescribeTasks"])
    expect(bodies.map((body) => body["desiredStatus"])).toEqual([
      "RUNNING",
      "STOPPED",
      undefined,
    ])
    expect(bodies[1]).toMatchObject({
      cluster: stopCluster,
      startedBy: stopped.task.startedBy,
    })
    // The task is in both lists: DescribeTasks gets it once.
    expect(bodies[2]).toMatchObject({ tasks: listedRunning.taskArns })

    answer = describedExit0
    expect(
      describedExit0.tasks.every((task) => task.lastStatus === "STOPPED"),
    ).toBe(true)
    await expect(exports["isComplete"]?.(event)).resolves.toEqual({
      IsComplete: true,
    })

    // A failure state, by hand: DescribeTasks does not describe the task.
    answer = {
      tasks: [],
      failures: [{ arn: listedRunning.taskArns[0], reason: "MISSING" }],
    }
    await expect(exports["isComplete"]?.(event)).resolves.toEqual({
      IsComplete: false,
    })

    // migrate does not ask for the stop: its delete waits for nothing.
    sent.length = 0
    const migrate = load(isCompleteSource("migrate", noLimit)).exports
    await expect(migrate["isComplete"]?.(event)).resolves.toEqual({
      IsComplete: true,
    })
    expect(sent).toEqual([])
  })

  it("starts the task with RunTask, and gives its ARN to the wait", async () => {
    for (const ran of [ranRunning, ranExit0]) {
      answer = ran
      const { exports } = load(onEventSource("x", plain))
      await expect(
        exports["onEvent"]?.({
          RequestType: "Create",
          ResourceProperties: {
            ClusterArn: cluster,
            TaskDefinitionArn: ran.tasks[0]?.taskDefinitionArn,
            SubnetIds: ["subnet-00000001"],
            SecurityGroupIds: ["sg-00000001"],
          },
        }),
      ).resolves.toMatchObject({
        PhysicalResourceId: "ctxpipe-x",
        Data: { ClusterArn: cluster, TaskArn: ran.tasks[0]?.taskArn },
      })
    }
    expect(sent).toEqual(["RunTask", "RunTask"])
    expect(bodies[0]).toMatchObject({
      launchType: "FARGATE",
      startedBy: "ctxpipe-x",
      tags: [{ key: "ctxpipe-run", value: "x" }],
    })
  })
})
