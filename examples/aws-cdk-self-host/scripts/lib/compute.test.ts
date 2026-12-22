import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test"

import { EC2Client } from "@aws-sdk/client-ec2"
import { ECSClient } from "@aws-sdk/client-ecs"
import { HttpResponse, http } from "msw"

import { clientConfig } from "./aws"
import { runningInClusters, stackInstances } from "./compute"
import recorded from "./recorded-compute.json"
import { setupFetchMocks } from "./test-msw"

/*
 * MSW replays the answers of EC2 and ECS from recorded-compute.json. They are
 * the answers that compute.ts got from a live stack with a running agent task
 * (2026-12-22, `@ctxpipe/aws-cdk` before 4.0.0), and the answer for a cluster
 * name that does not exist. The account, the ids, the addresses, the stack
 * name and the tag of the run are replaced; the rest is as AWS sent it. Each
 * request gets the answer of the same request, so a call with another filter,
 * or without the Managed Instances, has no answer and fails. A test changes
 * an answer only for a state that the live stack did not show, and says so.
 */

type Answer = {
  request: string
  status: number
  contentType: string
  body: string
}

const region = "us-east-1"
const [agentCluster = "", serviceCluster = ""] = recorded.clusters
/** The changed answers of a test; they win over the recorded ones. */
let changed: Answer[] = []

const answerOf = (request: string): Answer => {
  const answer = [...changed, ...recorded.calls].find(
    (a) => a.request === request,
  )
  if (!answer) throw new Error(`no recorded answer of ${request}`)
  return answer
}
/** The recorded answer of the one ECS request that starts with `start`. */
const recordedEcs = (start: string): Answer => {
  const answer = recorded.calls.find((a) => a.request.startsWith(start))
  if (!answer) throw new Error(`no recorded answer of ${start}`)
  return answer
}
const listTasks = (cluster: string) =>
  recordedEcs(`ListTasks ${JSON.stringify({ cluster }).slice(0, -1)}`)

const server = setupFetchMocks(
  http.post(
    new RegExp(`^https://(ec2|ecs)\\.${region}\\.amazonaws\\.com/$`),
    async ({ request }) => {
      const action = request.headers.get("x-amz-target")?.split(".")[1]
      const body = await request.text()
      const answer = answerOf(action ? `${action} ${body}` : body)
      return new HttpResponse(answer.body, {
        status: answer.status,
        headers: { "content-type": answer.contentType },
      })
    },
  ),
)

const previous = { ...process.env }
beforeAll(() => {
  process.env.AWS_ACCESS_KEY_ID = "AKIATEST"
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret"
  delete process.env.AWS_SESSION_TOKEN
  delete process.env.AWS_PROFILE
  server.enable()
})
beforeEach(() => {
  changed = []
})
afterAll(() => {
  server.disable()
  process.env = previous
})

describe("the compute that a stack delete left", () => {
  const ec2 = new EC2Client(clientConfig(region))
  const ecs = new ECSClient(clientConfig(region))
  const ids = async (instanceProfileNames: string[], vpcIds: string[]) =>
    (await stackInstances(ec2, { instanceProfileNames, vpcIds }))
      .map((instance) => instance.InstanceId)
      .sort()

  test("finds the Managed Instances of the agent tasks by their profile, also when the VPC is not of the stack", async () => {
    expect(await ids([recorded.agentTasksProfile], [])).toEqual([
      "i-00000000000000001",
      "i-00000000000000002",
    ])
  })

  test("finds each instance of the stack once, by its profile and by the VPC", async () => {
    const each = [
      "i-00000000000000001",
      "i-00000000000000002",
      "i-00000000000000003",
    ]
    const { instanceProfileNames, vpcIds } = recorded
    expect(await ids(instanceProfileNames, vpcIds)).toEqual(each)
    expect(await ids(instanceProfileNames, [])).toEqual(each)
    expect(await ids([], vpcIds)).toEqual(each)
  })

  test("asks for nothing when the stack had neither", async () => {
    expect(await ids([], [])).toEqual([])
  })

  test("names each service and each task that still runs, and accepts a cluster that is gone", async () => {
    const left = await runningInClusters(ecs, [
      "no-such-cluster",
      ...recorded.clusters,
    ])
    expect(
      left.filter((line) => line.includes(`task/${agentCluster}/`)),
    ).toEqual([expect.stringMatching(/^ECS task: arn:aws:ecs:/)])
    expect(left.filter((line) => line.startsWith("ECS service: "))).toEqual(
      ["Ui", "AgentVault", "Backend", "Codesearch", "Worker"].map((name) =>
        expect.stringMatching(
          new RegExp(`${name}Service\\S* \\(desired=1, running=1\\)$`),
        ),
      ),
    )
    expect(
      left.filter((line) => line.includes(`task/${serviceCluster}/`)),
    ).toHaveLength(5)
    expect(left).toHaveLength(11)
  })

  test("does not name a service that is at zero", async () => {
    // Hand-written: each live service ran one task.
    const live = recordedEcs("DescribeServices")
    const body = JSON.parse(live.body) as {
      services: { desiredCount: number; runningCount: number }[]
    }
    Object.assign(body.services[0] ?? {}, { desiredCount: 0, runningCount: 0 })
    changed = [{ ...live, body: JSON.stringify(body) }]
    const left = await runningInClusters(ecs, [serviceCluster])
    expect(
      left.filter((line) => line.startsWith("ECS service: ")),
    ).toHaveLength(4)
    expect(left.join()).not.toContain("UiService")
  })

  test("reads each page of the tasks", async () => {
    // Hand-written: the live answer had one page. The second page is the
    // recorded answer of the other cluster.
    const first = listTasks(agentCluster)
    const nextToken = "page-2"
    changed = [
      {
        ...first,
        body: JSON.stringify({ ...JSON.parse(first.body), nextToken }),
      },
      {
        ...listTasks(serviceCluster),
        request: `ListTasks ${JSON.stringify({ cluster: agentCluster, nextToken, desiredStatus: "RUNNING" })}`,
      },
    ]
    expect(await runningInClusters(ecs, [agentCluster])).toHaveLength(6)
  })

  test("fails for each other error, in place of a clean result", async () => {
    // Hand-written: the live session could read.
    changed = [
      {
        ...recordedEcs(`ListServices {"cluster":"${agentCluster}"`),
        status: 400,
        body: JSON.stringify({
          __type: "AccessDeniedException",
          message: "not authorized: ecs:ListServices",
        }),
      },
    ]
    await expect(runningInClusters(ecs, [agentCluster])).rejects.toThrow(
      "not authorized",
    )
  })
})
