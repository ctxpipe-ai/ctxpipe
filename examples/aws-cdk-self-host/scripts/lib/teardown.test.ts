import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test"

import { CloudFormationClient } from "@aws-sdk/client-cloudformation"
import { EC2Client } from "@aws-sdk/client-ec2"
import { S3Client } from "@aws-sdk/client-s3"
import { HttpResponse, http } from "msw"

import { clientConfig } from "./aws"
import { deleteBucket, deleteVolumeSnapshots } from "./knowledge-store"
import { stackInventory } from "./stack"
import { setupFetchMocks } from "./test-msw"

/*
 * A fake AWS account at the HTTP level: CloudFormation, EC2 and S3 answer
 * from the state below. The account holds the stack under test (live), an
 * earlier deleted stack with the same name, and another stack. The teardown
 * must select and delete only the resources of the stacks with the name.
 */

const region = "us-east-1"
const stackId = (name: string, n: number) =>
  `arn:aws:cloudformation:${region}:111111111111:stack/${name}/${n}`

type Resource = { type: string; id: string }
const stacks: {
  id: string
  name: string
  status: string
  resources: Resource[]
  /** The resources that only the events name: a rollback removed them. */
  removed?: Resource[]
  /**
   * The resources that the stack failed to create, because another owner
   * already had the name: only a CREATE_FAILED event names them.
   */
  failed?: Resource[]
  /**
   * The resources whose create a rollback cancelled. The stack made them,
   * and kept the retained ones (DELETE_SKIPPED).
   */
  cancelled?: Resource[]
}[] = [
  {
    id: stackId("E2E", 2),
    name: "E2E",
    status: "CREATE_COMPLETE",
    resources: [
      { type: "AWS::EC2::Volume", id: "vol-live" },
      { type: "AWS::S3::Bucket", id: "e2e-coldbucket-live" },
      { type: "AWS::Lambda::Function", id: "E2E-Handler" },
      { type: "AWS::EC2::VPC", id: "vpc-live" },
      {
        type: "AWS::ECS::Cluster",
        id: "arn:aws:ecs:us-east-1:111111111111:cluster/E2E-Cluster",
      },
    ],
    removed: [
      { type: "AWS::S3::Bucket", id: "e2e-coldbucket-rolled-back" },
      { type: "AWS::EC2::Volume", id: "vol-rolled-back" },
    ],
    failed: [{ type: "AWS::Logs::LogGroup", id: "log-group-of-another-owner" }],
    cancelled: [{ type: "AWS::S3::Bucket", id: "e2e-coldbucket-cancelled" }],
  },
  {
    id: stackId("E2E", 1),
    name: "E2E",
    status: "DELETE_COMPLETE",
    resources: [
      { type: "AWS::EC2::Volume", id: "vol-old" },
      { type: "AWS::S3::Bucket", id: "e2e-coldbucket-old" },
    ],
  },
  {
    id: stackId("E2E-Other", 3),
    name: "E2E-Other",
    status: "CREATE_COMPLETE",
    resources: [
      { type: "AWS::EC2::Volume", id: "vol-other" },
      { type: "AWS::S3::Bucket", id: "other-coldbucket" },
      {
        type: "AWS::ECS::Cluster",
        id: "arn:aws:ecs:us-east-1:111111111111:cluster/E2E-Other-Cluster",
      },
    ],
  },
]

let snapshots: { id: string; volume: string; states: string[] }[] = []
let buckets: Record<string, string[]> = {}
const listed: string[] = []

const xml = (body: string) =>
  new HttpResponse(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    headers: { "content-type": "text/xml" },
  })
const member = (fields: Record<string, string>) =>
  `<member>${Object.entries(fields)
    .map(([key, value]) => `<${key}>${value}</${key}>`)
    .join("")}</member>`

const server = setupFetchMocks(
  http.post(
    `https://cloudformation.${region}.amazonaws.com/`,
    async ({ request }) => {
      const form = new URLSearchParams(await request.text())
      const action = form.get("Action")
      const wrap = (inner: string) =>
        xml(
          `<${action}Response xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><${action}Result>${inner}</${action}Result><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></${action}Response>`,
        )
      if (action === "ListStacks")
        return wrap(
          `<StackSummaries>${stacks
            .map((stack) =>
              member({
                StackId: stack.id,
                StackName: stack.name,
                StackStatus: stack.status,
                CreationTime: "2026-11-01T00:00:00Z",
              }),
            )
            .join("")}</StackSummaries>`,
        )
      if (action === "DescribeStackEvents") {
        const stack = stacks.find(
          (candidate) => candidate.id === form.get("StackName"),
        )
        // The first event of a create has no physical id yet.
        return wrap(
          `<StackEvents>${[
            ...(stack?.resources ?? []),
            ...(stack?.removed ?? []),
          ]
            .flatMap((resource) => [
              member({
                StackId: stack?.id ?? "",
                EventId: `${resource.id}-1`,
                StackName: stack?.name ?? "",
                LogicalResourceId: resource.id,
                ResourceType: resource.type,
                ResourceStatus: "CREATE_IN_PROGRESS",
                Timestamp: "2026-11-01T00:00:00Z",
              }),
              member({
                StackId: stack?.id ?? "",
                EventId: `${resource.id}-2`,
                StackName: stack?.name ?? "",
                LogicalResourceId: resource.id,
                PhysicalResourceId: resource.id,
                ResourceType: resource.type,
                ResourceStatus: "CREATE_COMPLETE",
                Timestamp: "2026-11-01T00:00:00Z",
              }),
            ])
            .concat(
              (stack?.failed ?? []).map((resource) =>
                member({
                  StackId: stack?.id ?? "",
                  EventId: `${resource.id}-failed`,
                  StackName: stack?.name ?? "",
                  LogicalResourceId: resource.id,
                  PhysicalResourceId: resource.id,
                  ResourceType: resource.type,
                  ResourceStatus: "CREATE_FAILED",
                  ResourceStatusReason: `${resource.id} already exists`,
                  Timestamp: "2026-11-01T00:00:00Z",
                }),
              ),
            )
            .concat(
              (stack?.cancelled ?? []).flatMap((resource) => [
                member({
                  StackId: stack?.id ?? "",
                  EventId: `${resource.id}-cancelled`,
                  StackName: stack?.name ?? "",
                  LogicalResourceId: resource.id,
                  PhysicalResourceId: resource.id,
                  ResourceType: resource.type,
                  ResourceStatus: "CREATE_FAILED",
                  ResourceStatusReason: "Resource creation cancelled",
                  Timestamp: "2026-11-01T00:00:00Z",
                }),
                member({
                  StackId: stack?.id ?? "",
                  EventId: `${resource.id}-skipped`,
                  StackName: stack?.name ?? "",
                  LogicalResourceId: resource.id,
                  PhysicalResourceId: resource.id,
                  ResourceType: resource.type,
                  ResourceStatus: "DELETE_SKIPPED",
                  Timestamp: "2026-11-01T00:00:00Z",
                }),
              ]),
            )
            .join("")}</StackEvents>`,
        )
      }
      if (action === "ListStackResources") {
        const name = form.get("StackName") ?? ""
        listed.push(name)
        // As in AWS: a deleted stack is found only by its id.
        const stack = stacks.find(
          (candidate) =>
            candidate.id === name ||
            (candidate.name === name && candidate.status !== "DELETE_COMPLETE"),
        )
        if (!stack)
          return new HttpResponse(
            `<ErrorResponse><Error><Type>Sender</Type><Code>ValidationError</Code><Message>Stack ${name} does not exist</Message></Error></ErrorResponse>`,
            { status: 400, headers: { "content-type": "text/xml" } },
          )
        return wrap(
          `<StackResourceSummaries>${stack.resources
            .map((resource) =>
              member({
                LogicalResourceId: resource.id,
                PhysicalResourceId: resource.id,
                ResourceType: resource.type,
                ResourceStatus: "CREATE_COMPLETE",
                LastUpdatedTimestamp: "2026-11-01T00:00:00Z",
              }),
            )
            .join("")}</StackResourceSummaries>`,
        )
      }
      throw new Error(`unexpected CloudFormation action ${action}`)
    },
  ),
  http.post(`https://ec2.${region}.amazonaws.com/`, async ({ request }) => {
    const form = new URLSearchParams(await request.text())
    const action = form.get("Action")
    const wrap = (inner: string) =>
      xml(
        `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r</requestId>${inner}</${action}Response>`,
      )
    if (action === "DescribeSnapshots") {
      expect(form.get("Owner.1")).toBe("self")
      expect(form.get("Filter.1.Name")).toBe("volume-id")
      const volumes = [...form.entries()]
        .filter(([key]) => key.startsWith("Filter.1.Value."))
        .map(([, value]) => value)
      const items = snapshots
        .filter((snapshot) => volumes.includes(snapshot.volume))
        .map((snapshot) => {
          const state =
            snapshot.states.length > 1
              ? (snapshot.states.shift() as string)
              : (snapshot.states[0] as string)
          return `<item><snapshotId>${snapshot.id}</snapshotId><volumeId>${snapshot.volume}</volumeId><status>${state}</status></item>`
        })
      return wrap(`<snapshotSet>${items.join("")}</snapshotSet>`)
    }
    if (action === "DeleteSnapshot") {
      const id = form.get("SnapshotId")
      const snapshot = snapshots.find((candidate) => candidate.id === id)
      expect(snapshot?.states[0]).toBe("completed")
      snapshots = snapshots.filter((candidate) => candidate.id !== id)
      return wrap("<return>true</return>")
    }
    throw new Error(`unexpected EC2 action ${action}`)
  }),
  http.all(
    /^https:\/\/([^.]+)\.s3\.us-east-1\.amazonaws\.com\//,
    async ({ request }) => {
      const url = new URL(request.url)
      const bucket = url.hostname.split(".")[0] as string
      const objects = buckets[bucket]
      if (!objects)
        return new HttpResponse(
          `<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message><BucketName>${bucket}</BucketName></Error>`,
          { status: 404, headers: { "content-type": "application/xml" } },
        )
      if (request.method === "GET" && url.searchParams.has("versions"))
        return xml(
          `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><IsTruncated>false</IsTruncated>${objects
            .map(
              (key) =>
                `<Version><Key>${key}</Key><VersionId>null</VersionId><IsLatest>true</IsLatest></Version>`,
            )
            .join("")}</ListVersionsResult>`,
        )
      if (request.method === "POST" && url.searchParams.has("delete")) {
        const body = await request.text()
        const keys = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map(
          (match) => match[1],
        )
        buckets[bucket] = objects.filter((key) => !keys.includes(key))
        return xml(
          `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>`,
        )
      }
      if (request.method === "DELETE" && url.pathname === "/") {
        if (objects.length > 0)
          return new HttpResponse(
            `<Error><Code>BucketNotEmpty</Code><Message>not empty</Message></Error>`,
            { status: 409, headers: { "content-type": "application/xml" } },
          )
        delete buckets[bucket]
        return new HttpResponse(null, { status: 204 })
      }
      throw new Error(`unexpected S3 request ${request.method} ${request.url}`)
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
afterEach(() => {
  listed.length = 0
})
afterAll(() => {
  server.disable()
  process.env = previous
})

const quiet = { dryRun: false, log: () => {}, pollMs: 1 }

describe("teardown of the knowledge store leftovers", () => {
  test("selects only the resources of the stacks with the name, live and deleted", async () => {
    const inventory = await stackInventory(
      new CloudFormationClient(clientConfig(region)),
      "E2E",
    )

    expect(inventory.liveStackId).toBe(stackId("E2E", 2))
    // The rollback of an update removed a bucket and a volume from the
    // live stack: only its events still name them.
    expect(inventory.volumeIds.sort()).toEqual([
      "vol-live",
      "vol-old",
      "vol-rolled-back",
    ])
    expect(inventory.bucketNames.sort()).toEqual([
      "e2e-coldbucket-cancelled",
      "e2e-coldbucket-live",
      "e2e-coldbucket-old",
      "e2e-coldbucket-rolled-back",
    ])
    expect(inventory.logGroupNames).toEqual(["/aws/lambda/E2E-Handler"])
    expect(inventory.vpcIds).toEqual(["vpc-live"])
    expect(inventory.ecsClusterArns).toEqual([
      "arn:aws:ecs:us-east-1:111111111111:cluster/E2E-Cluster",
    ])
    expect(listed.sort()).toEqual([stackId("E2E", 1), stackId("E2E", 2)])
  })

  test("a resource that the stack failed to create is not in the inventory", async () => {
    // A CREATE_FAILED event ("already exists") names a resource of another
    // owner. The teardown must not delete it.
    const { logGroupNames } = await stackInventory(
      new CloudFormationClient(clientConfig(region)),
      "E2E",
    )

    expect(logGroupNames).not.toContain("log-group-of-another-owner")
  })

  test("a resource whose create a rollback cancelled is in the inventory", async () => {
    // The stack made the bucket, and the rollback kept it (DELETE_SKIPPED).
    // No event of it reaches CREATE_COMPLETE.
    const { bucketNames } = await stackInventory(
      new CloudFormationClient(clientConfig(region)),
      "E2E",
    )

    expect(bucketNames).toContain("e2e-coldbucket-cancelled")
  })

  test("without the history, the inventory holds only the resources that the stacks list now", async () => {
    const inventory = await stackInventory(
      new CloudFormationClient(clientConfig(region)),
      "E2E",
      { history: false },
    )

    expect(inventory.volumeIds.sort()).toEqual(["vol-live", "vol-old"])
    expect(inventory.bucketNames.sort()).toEqual([
      "e2e-coldbucket-live",
      "e2e-coldbucket-old",
    ])
  })

  test("deletes the snapshots of the stack's volumes after they complete, and no other snapshot", async () => {
    snapshots = [
      { id: "snap-live", volume: "vol-live", states: ["pending", "completed"] },
      { id: "snap-old", volume: "vol-old", states: ["completed"] },
      { id: "snap-other", volume: "vol-other", states: ["completed"] },
    ]

    await deleteVolumeSnapshots(
      new EC2Client(clientConfig(region)),
      ["vol-live", "vol-old"],
      quiet,
    )

    expect(snapshots.map((snapshot) => snapshot.id)).toEqual(["snap-other"])
  })

  test("deletes the snapshot that a rollback kept of a volume that the stack no longer lists", async () => {
    snapshots = [
      {
        id: "snap-rolled-back",
        volume: "vol-rolled-back",
        states: ["completed"],
      },
      { id: "snap-other", volume: "vol-other", states: ["completed"] },
    ]
    // Only the events of the live stack name the volume of the rollback.
    const { volumeIds } = await stackInventory(
      new CloudFormationClient(clientConfig(region)),
      "E2E",
    )

    await deleteVolumeSnapshots(
      new EC2Client(clientConfig(region)),
      volumeIds,
      quiet,
    )

    expect(snapshots.map((snapshot) => snapshot.id)).toEqual(["snap-other"])
  })

  test("a dry run deletes no snapshot", async () => {
    snapshots = [{ id: "snap-live", volume: "vol-live", states: ["completed"] }]
    const lines: string[] = []

    await deleteVolumeSnapshots(
      new EC2Client(clientConfig(region)),
      ["vol-live"],
      {
        ...quiet,
        dryRun: true,
        log: (line) => lines.push(line),
      },
    )

    expect(snapshots).toHaveLength(1)
    expect(lines).toEqual([
      "[dry-run] would delete EBS snapshot snap-live of vol-live",
    ])
  })

  test("empties and deletes the cold-parts bucket, and accepts a bucket that is already gone", async () => {
    buckets = {
      "e2e-coldbucket-live": ["cold/part-1.bin", "cold/part-2.bin"],
      "other-coldbucket": ["cold/part-9.bin"],
    }
    const s3 = new S3Client(clientConfig(region))

    await deleteBucket(s3, "e2e-coldbucket-live", quiet)
    await deleteBucket(s3, "e2e-coldbucket-old", quiet)

    expect(buckets).toEqual({ "other-coldbucket": ["cold/part-9.bin"] })
  })
})
