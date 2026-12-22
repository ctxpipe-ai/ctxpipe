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
import { setupFetchMocks } from "./test-msw"

/* A fake EC2 and ECS at the HTTP level, which answer from the state below. */

const region = "us-east-1"
const cluster = (name: string) =>
  `arn:aws:ecs:${region}:111111111111:cluster/${name}`
const task = (name: string, id: string) =>
  `arn:aws:ecs:${region}:111111111111:task/${name}/${id}`

const instances = [
  // ECS manages it: EC2 names it only when the call asks for it.
  { id: "i-agents", profile: "E2E-Agents", vpc: "vpc-customer", managed: true },
  { id: "i-host", profile: "E2E-Host", vpc: "vpc-live" },
  { id: "i-other", profile: "E2E-Agents-Other", vpc: "vpc-customer" },
  { id: "i-gone", profile: "E2E-Agents", vpc: "vpc-live", state: "terminated" },
]
/** The clusters that exist; each other one is gone. */
let clusters: Record<
  string,
  { services: { name: string; desired: number }[]; tasks: string[] }
> = {}
let denied = false

const server = setupFetchMocks(
  http.post(`https://ec2.${region}.amazonaws.com/`, async ({ request }) => {
    const form = new URLSearchParams(await request.text())
    expect(form.get("Action")).toBe("DescribeInstances")
    const values = (name: string) => {
      const key = [...form.entries()].find(([, value]) => value === name)?.[0]
      return key
        ? [...form.entries()]
            .filter(([k]) => k.startsWith(key.replace(/Name$/, "Value.")))
            .map(([, value]) => value)
        : undefined
    }
    // As in AWS: an instance must match each filter.
    const profiles = values("iam-instance-profile.arn")
    const vpcs = values("vpc-id")
    const states = values("instance-state-name")
    const found = instances.filter(
      (i) =>
        (!i.managed || form.get("IncludeManagedResources") === "true") &&
        (!profiles || profiles.includes(`*:instance-profile/${i.profile}`)) &&
        (!vpcs || vpcs.includes(i.vpc)) &&
        (!states || states.includes(i.state ?? "running")),
    )
    return new HttpResponse(
      `<?xml version="1.0" encoding="UTF-8"?><DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet>${found
        .map(
          (i) =>
            `<item><instancesSet><item><instanceId>${i.id}</instanceId></item></instancesSet></item>`,
        )
        .join("")}</reservationSet></DescribeInstancesResponse>`,
      { headers: { "content-type": "text/xml" } },
    )
  }),
  http.post(`https://ecs.${region}.amazonaws.com/`, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1]
    const body = (await request.json()) as {
      cluster: string
      nextToken?: string
      desiredStatus?: string
    }
    const error = (type: string) =>
      HttpResponse.json(
        { __type: type, message: type },
        { status: 400, headers: { "x-amzn-errortype": type } },
      )
    if (denied) return error("AccessDeniedException")
    const state = clusters[body.cluster]
    if (!state) return error("ClusterNotFoundException")
    if (action === "ListServices")
      return HttpResponse.json({
        serviceArns: state.services.map((s) => s.name),
      })
    if (action === "DescribeServices")
      return HttpResponse.json({
        services: state.services.map((s) => ({
          serviceName: s.name,
          desiredCount: s.desired,
          runningCount: s.desired,
        })),
      })
    if (action === "ListTasks") {
      expect(body.desiredStatus).toBe("RUNNING")
      // One task on each page.
      const at = Number(body.nextToken ?? 0)
      return HttpResponse.json({
        taskArns: state.tasks.slice(at, at + 1),
        ...(at + 1 < state.tasks.length && { nextToken: String(at + 1) }),
      })
    }
    throw new Error(`unexpected ECS action ${action}`)
  }),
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
  clusters = {}
  denied = false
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

  test("finds an instance of the agent tasks by its profile, also in a VPC of the customer", async () => {
    expect(await ids(["E2E-Agents"], [])).toEqual(["i-agents"])
  })

  test("finds each instance in a VPC of the stack, once, and no instance that is gone", async () => {
    expect(await ids(["E2E-Agents", "E2E-Host"], ["vpc-live"])).toEqual([
      "i-agents",
      "i-host",
    ])
  })

  test("asks for nothing when the stack had neither", async () => {
    expect(await ids([], [])).toEqual([])
  })

  test("names each service and each agent task that still runs, and accepts a cluster that is gone", async () => {
    clusters = {
      [cluster("services")]: {
        services: [
          { name: "backend", desired: 1 },
          { name: "drained", desired: 0 },
        ],
        tasks: [],
      },
      [cluster("agents")]: {
        services: [],
        tasks: [task("agents", "1"), task("agents", "2")],
      },
    }
    expect(
      await runningInClusters(ecs, [
        cluster("gone"),
        cluster("services"),
        cluster("agents"),
      ]),
    ).toEqual([
      "ECS service: backend (desired=1, running=1)",
      `ECS task: ${task("agents", "1")}`,
      `ECS task: ${task("agents", "2")}`,
    ])
  })

  test("fails for each other error, in place of a clean result", async () => {
    denied = true
    await expect(runningInClusters(ecs, [cluster("agents")])).rejects.toThrow(
      "AccessDeniedException",
    )
  })
})
