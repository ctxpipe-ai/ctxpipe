import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test"

import { CloudFormationClient } from "@aws-sdk/client-cloudformation"
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs"
import { EC2Client } from "@aws-sdk/client-ec2"
import { EFSClient } from "@aws-sdk/client-efs"
import { NeptuneClient } from "@aws-sdk/client-neptune"
import { RDSClient } from "@aws-sdk/client-rds"
import { Route53Client } from "@aws-sdk/client-route-53"
import { S3Client } from "@aws-sdk/client-s3"
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager"
import { SESv2Client } from "@aws-sdk/client-sesv2"
import { HttpResponse, http } from "msw"

import { clientConfig } from "../aws"
import recorded from "../recorded-compute.json"
import type { StackInventory } from "../stack"
import { setupFetchMocks } from "../test-msw"
import { deleteRecordsUnder, sweep } from "./sweep"

/*
 * A fake account at the HTTP level. Each API answers from `account` below;
 * an empty account answers empty lists. The sweep must name each resource
 * of the run that is left, and no resource of another run.
 *
 * Hand-written: the resources in `account`. They are what a failed teardown
 * leaves, and a healthy stack does not show that state. An instance is a
 * changed copy (its id) of an instance that EC2 returned for a live stack
 * (recorded-compute.json, see compute.test.ts): a Managed Instance of ECS, or
 * the host of the knowledge store.
 */

const region = "us-east-1"
const tag = { key: "ctxpipe:release-test", value: "r1" }

type Account = {
  stack?: string
  /** EC2 resources with their tag value (the run id). */
  /** `managed`: ECS manages it, and EC2 names it only when a call asks for it. */
  instances: {
    id: string
    run?: string
    profile: string
    vpc: string
    managed?: boolean
  }[]
  volumes: { id: string; run: string; managed?: boolean }[]
  snapshots: { id: string; volume: string; run: string }[]
  addresses: { id: string; run: string }[]
  interfaces: { id: string; vpc: string; managed?: boolean }[]
  fileSystems: { id: string; run: string }[]
  /** `run`: the tag value of the snapshot, when it has the tag. */
  clusterSnapshots: {
    id: string
    cluster: string
    run?: string
    type: "manual" | "automated"
  }[]
  /** The clusters of the retained automated backups. */
  automatedBackups: string[]
  buckets: string[]
  secrets: { name: string; run: string }[]
  identities: string[]
  records: { name: string; type: string }[]
  logGroups: string[]
}
const empty = (): Account => ({
  instances: [],
  volumes: [],
  snapshots: [],
  addresses: [],
  interfaces: [],
  fileSystems: [],
  clusterSnapshots: [],
  automatedBackups: [],
  buckets: [],
  secrets: [],
  identities: [],
  records: [
    { name: "selfhost-test.example.com.", type: "NS" },
    { name: "selfhost-test.example.com.", type: "SOA" },
  ],
  logGroups: [],
})
let account = empty()

const xml = (body: string) =>
  new HttpResponse(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    headers: { "content-type": "text/xml" },
  })
const filterValues = (form: URLSearchParams, name: string) => {
  const index = [...form.entries()].find(
    ([key, value]) => /^Filter\.\d+\.Name$/.test(key) && value === name,
  )?.[0]
  if (!index) return undefined
  const prefix = index.replace(/Name$/, "Value.")
  return [...form.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, value]) => value)
}
/** The recorded reservations of the live stack, each with one instance. */
const reservations = (
  recorded.calls.find((call) => call.request.includes("Name=vpc-id"))?.body ??
  ""
)
  .replace(/<\/reservationSet>[\s\S]*$/, "")
  .split(/(?=<item>\s*<reservationId>)/)
  .slice(1)
const instanceXml = (id: string, managed = false) => {
  const copy = reservations.find(
    (r) => r.includes("<managed>true</managed>") === managed,
  )
  if (!copy) throw new Error("no recorded instance")
  return copy.replace(/<instanceId>[^<]*</, `<instanceId>${id}<`)
}
/** As in EC2: a managed resource is hidden unless the call asks for it. */
const visible = <T extends { managed?: boolean }>(
  form: URLSearchParams,
  items: T[],
) =>
  items.filter(
    (item) => !item.managed || form.get("IncludeManagedResources") === "true",
  )
const byTagOr = <T extends { run?: string }>(
  form: URLSearchParams,
  items: T[],
  idField: keyof T,
  idFilter: string,
) => {
  const runs = filterValues(form, `tag:${tag.key}`)
  const ids = filterValues(form, idFilter)
  return items.filter(
    (item) =>
      (runs !== undefined && runs.includes(item.run ?? "")) ||
      (ids !== undefined && ids.includes(String(item[idField]))),
  )
}

const server = setupFetchMocks(
  http.post(
    `https://cloudformation.${region}.amazonaws.com/`,
    async ({ request }) => {
      const form = new URLSearchParams(await request.text())
      expect(form.get("Action")).toBe("DescribeStacks")
      const members = account.stack
        ? `<member><StackName>CtxpipeRelease-r1</StackName><StackStatus>${account.stack}</StackStatus><CreationTime>2026-11-01T00:00:00Z</CreationTime></member>`
        : ""
      return xml(
        `<DescribeStacksResponse><DescribeStacksResult><Stacks>${members}</Stacks></DescribeStacksResult></DescribeStacksResponse>`,
      )
    },
  ),
  http.post(`https://ec2.${region}.amazonaws.com/`, async ({ request }) => {
    const form = new URLSearchParams(await request.text())
    const action = form.get("Action")
    const wrap = (inner: string) =>
      xml(
        `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">${inner}</${action}Response>`,
      )
    if (action === "DescribeInstances") {
      const runs = filterValues(form, `tag:${tag.key}`)
      const profiles = filterValues(form, "iam-instance-profile.arn")
      const vpcs = filterValues(form, "vpc-id")
      return wrap(
        `<reservationSet>${visible(form, account.instances)
          .filter(
            (i) =>
              runs?.includes(i.run ?? "") ||
              profiles?.includes(`*:instance-profile/${i.profile}`) ||
              vpcs?.includes(i.vpc),
          )
          .map((i) => instanceXml(i.id, i.managed))
          .join("")}</reservationSet>`,
      )
    }
    if (action === "DescribeVpcs") return wrap("<vpcSet/>")
    if (action === "DescribeVolumes")
      return wrap(
        `<volumeSet>${byTagOr(
          form,
          visible(form, account.volumes),
          "id",
          "volume-id",
        )
          .map(
            (v) =>
              `<item><volumeId>${v.id}</volumeId><status>available</status></item>`,
          )
          .join("")}</volumeSet>`,
      )
    if (action === "DescribeSnapshots")
      return wrap(
        `<snapshotSet>${byTagOr(form, account.snapshots, "volume", "volume-id")
          .map(
            (s) =>
              `<item><snapshotId>${s.id}</snapshotId><status>completed</status></item>`,
          )
          .join("")}</snapshotSet>`,
      )
    if (action === "DescribeAddresses")
      return wrap(
        `<addressesSet>${byTagOr(form, account.addresses, "id", "allocation-id")
          .map(
            (a) =>
              `<item><allocationId>${a.id}</allocationId><publicIp>203.0.113.9</publicIp></item>`,
          )
          .join("")}</addressesSet>`,
      )
    if (action === "DescribeNetworkInterfaces") {
      const vpcs = filterValues(form, "vpc-id") ?? []
      return wrap(
        `<networkInterfaceSet>${visible(form, account.interfaces)
          .filter((eni) => vpcs.includes(eni.vpc))
          .map(
            (eni) =>
              `<item><networkInterfaceId>${eni.id}</networkInterfaceId><status>available</status></item>`,
          )
          .join("")}</networkInterfaceSet>`,
      )
    }
    throw new Error(`unexpected EC2 action ${action}`)
  }),
  http.post(`https://logs.${region}.amazonaws.com/`, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1]
    const body = (await request.json()) as {
      logGroupNamePrefix?: string
      logGroupName?: string
    }
    const json = (value: object) =>
      HttpResponse.json(value, {
        headers: { "content-type": "application/x-amz-json-1.1" },
      })
    if (action === "DescribeLogGroups")
      return json({
        logGroups: account.logGroups
          .filter((g) => g.startsWith(body.logGroupNamePrefix ?? ""))
          .map((g) => ({ logGroupName: g })),
      })
    throw new Error(`unexpected CloudWatch Logs action ${action}`)
  }),
  http.get(
    `https://elasticfilesystem.${region}.amazonaws.com/2015-02-01/file-systems`,
    // One file system on each page, so the sweep must read every page.
    ({ request }) => {
      const at = Number(new URL(request.url).searchParams.get("Marker") ?? 0)
      return HttpResponse.json({
        FileSystems: account.fileSystems.slice(at, at + 1).map((fs) => ({
          FileSystemId: fs.id,
          LifeCycleState: "available",
          Tags: [{ Key: tag.key, Value: fs.run }],
        })),
        ...(at + 1 < account.fileSystems.length && {
          NextMarker: String(at + 1),
        }),
      })
    },
  ),
  // Aurora and Neptune share the RDS API.
  http.post(`https://rds.${region}.amazonaws.com/`, async ({ request }) => {
    const form = new URLSearchParams(await request.text())
    const action = form.get("Action")
    if (action === "DescribeDBClusterAutomatedBackups")
      return xml(
        `<${action}Response><${action}Result><DBClusterAutomatedBackups>${account.automatedBackups
          .map(
            (cluster) =>
              `<DBClusterAutomatedBackup><DBClusterIdentifier>${cluster}</DBClusterIdentifier><Status>retained</Status></DBClusterAutomatedBackup>`,
          )
          .join(
            "",
          )}</DBClusterAutomatedBackups></${action}Result></${action}Response>`,
      )
    const inner =
      action === "DescribeDBClusterSnapshots"
        ? `<DBClusterSnapshots>${account.clusterSnapshots
            // As in AWS: a type filter lists only that type.
            .filter(
              (s) =>
                !form.get("SnapshotType") ||
                form.get("SnapshotType") === s.type,
            )
            .map(
              (s) =>
                `<DBClusterSnapshot><DBClusterSnapshotIdentifier>${s.id}</DBClusterSnapshotIdentifier><DBClusterIdentifier>${s.cluster}</DBClusterIdentifier><SnapshotType>${s.type}</SnapshotType>${s.run ? `<TagList><Tag><Key>${tag.key}</Key><Value>${s.run}</Value></Tag></TagList>` : ""}</DBClusterSnapshot>`,
            )
            .join("")}</DBClusterSnapshots>`
        : "<DBClusters/>"
    return xml(
      `<${action}Response><${action}Result>${inner}</${action}Result></${action}Response>`,
    )
  }),
  http.head(
    /^https:\/\/([^.]+)\.s3\.us-east-1\.amazonaws\.com\//,
    ({ request }) =>
      account.buckets.includes(
        new URL(request.url).hostname.split(".")[0] ?? "",
      )
        ? new HttpResponse(null, { status: 200 })
        : new HttpResponse(null, { status: 404 }),
  ),
  http.post(
    `https://secretsmanager.${region}.amazonaws.com/`,
    async ({ request }) => {
      const body = (await request.json()) as {
        Filters: { Key: string; Values: string[] }[]
      }
      const run = body.Filters.find((f) => f.Key === "tag-value")?.Values[0]
      return HttpResponse.json({
        SecretList: account.secrets
          .filter((s) => s.run === run)
          .map((s) => ({ Name: s.name })),
      })
    },
  ),
  http.get(
    `https://email.${region}.amazonaws.com/v2/email/identities/:identity`,
    ({ params }) =>
      account.identities.includes(decodeURIComponent(String(params.identity)))
        ? HttpResponse.json({ IdentityType: "EMAIL_ADDRESS" })
        : HttpResponse.json(
            { message: "not found" },
            {
              status: 404,
              headers: { "x-amzn-errortype": "NotFoundException" },
            },
          ),
  ),
  http.get(
    "https://route53.amazonaws.com/2013-04-01/hostedzone/:zone/rrset",
    () =>
      xml(
        `<ListResourceRecordSetsResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ResourceRecordSets>${account.records
          .map(
            (r) =>
              `<ResourceRecordSet><Name>${r.name}</Name><Type>${r.type}</Type></ResourceRecordSet>`,
          )
          .join(
            "",
          )}</ResourceRecordSets><IsTruncated>false</IsTruncated><MaxItems>300</MaxItems></ListResourceRecordSetsResponse>`,
      ),
  ),
  http.post(
    "https://route53.amazonaws.com/2013-04-01/hostedzone/:zone/rrset",
    async ({ request }) => {
      const body = await request.text()
      const deleted = [
        ...body.matchAll(
          /<Action>DELETE<\/Action><ResourceRecordSet><Name>([^<]+)<\/Name><Type>([^<]+)<\/Type>/g,
        ),
      ].map(([, name, type]) => `${name} ${type}`)
      account.records = account.records.filter(
        (r) => !deleted.includes(`${r.name} ${r.type}`),
      )
      return xml(
        `<ChangeResourceRecordSetsResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ChangeInfo><Id>/change/C1</Id><Status>PENDING</Status><SubmittedAt>2026-11-29T00:00:00Z</SubmittedAt></ChangeInfo></ChangeResourceRecordSetsResponse>`,
      )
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
  account = empty()
})
afterAll(() => {
  server.disable()
  process.env = previous
})

const config = clientConfig(region)
const clients = {
  cfn: new CloudFormationClient(config),
  logs: new CloudWatchLogsClient(config),
  ec2: new EC2Client(config),
  efs: new EFSClient(config),
  rds: new RDSClient(config),
  neptune: new NeptuneClient(config),
  s3: new S3Client(config),
  secrets: new SecretsManagerClient(config),
  ses: new SESv2Client(config),
  route53: new Route53Client({ ...config, region: "us-east-1" }),
}
const inventory: StackInventory = {
  liveStackId: undefined,
  efsIds: ["fs-run"],
  rdsClusterIds: ["aurora-run"],
  neptuneClusterIds: [],
  // The volume of the update that a rollback deleted, from the events.
  volumeIds: ["vol-clickhouse", "vol-of-the-update"],
  bucketNames: ["cold-run"],
  secretArns: [],
  // The names that the stack events give: a log group that a rollback kept,
  // and the log group of a Lambda function.
  logGroupNames: [
    "CtxpipeRelease-r1-BackendTaskdockertlsLogGroup-Ab12",
    "/aws/lambda/CtxpipeRelease-r1-MigrateOnDeploy-Cd34",
  ],
  vpcIds: ["vpc-run"],
  ecsClusterArns: [],
  instanceProfileNames: ["agents-run"],
}
const target = {
  tag,
  inventory,
  identities: [
    "agent+selfhost-r1-owner@inbox.example.com",
    "selfhost-test.example.com",
  ],
  zone: { id: "Z1" },
  domain: "r1.selfhost-test.example.com",
}

describe("the leftover sweep", () => {
  test("a clean account has no leftover", async () => {
    expect(await sweep(clients, target)).toEqual([])
  })

  test("names each leftover of the run, by its tag or by the stack's own ids, and nothing of another run", async () => {
    account = {
      ...empty(),
      instances: [
        // Found by the tag and by the profile, and named once.
        {
          id: "i-host",
          run: "r1",
          profile: "agents-run",
          vpc: "vpc-run",
          managed: true,
        },
        // An instance of the agent tasks with no tag, in a VPC of the customer.
        {
          id: "i-agents",
          profile: "agents-run",
          vpc: "vpc-other",
          managed: true,
        },
        { id: "i-other", run: "r2", profile: "agents-r2", vpc: "vpc-other" },
      ],
      volumes: [
        { id: "vol-agents", run: "r1", managed: true },
        { id: "vol-other", run: "r2" },
      ],
      snapshots: [
        { id: "snap-of-clickhouse", volume: "vol-clickhouse", run: "" },
        { id: "snap-other", volume: "vol-other", run: "r2" },
        // Kept by a rollback: it has no run tag, and only the events of the
        // stack name its volume.
        { id: "snap-rolled-back", volume: "vol-of-the-update", run: "" },
      ],
      addresses: [
        { id: "eipalloc-run", run: "r1" },
        { id: "eipalloc-other", run: "r2" },
      ],
      interfaces: [
        { id: "eni-run", vpc: "vpc-run" },
        { id: "eni-agents", vpc: "vpc-run", managed: true },
        { id: "eni-other", vpc: "vpc-other" },
      ],
      // The file system of the run is on the second page.
      fileSystems: [
        { id: "fs-other", run: "r2" },
        { id: "fs-run", run: "r1" },
      ],
      clusterSnapshots: [
        { id: "aurora-final", cluster: "aurora-run", type: "manual" },
        { id: "aurora-daily", cluster: "aurora-run", type: "automated" },
        { id: "aurora-other", cluster: "aurora-other", type: "manual" },
        // A snapshot of the run whose cluster is not in the inventory.
        {
          id: "aurora-tagged",
          cluster: "aurora-lost",
          run: "r1",
          type: "manual",
        },
        {
          id: "aurora-other-run",
          cluster: "aurora-lost-2",
          run: "r2",
          type: "manual",
        },
      ],
      automatedBackups: ["aurora-run", "aurora-other"],
      buckets: ["cold-run", "cold-other"],
      secrets: [
        { name: "ctxpipe-release-test/r1/decision-api-key", run: "r1" },
        { name: "ctxpipe-release-test/r2/decision-api-key", run: "r2" },
      ],
      identities: ["selfhost-test.example.com"],
      records: [
        ...empty().records,
        { name: "r1.selfhost-test.example.com.", type: "A" },
        // A record of another run in the shared zone.
        { name: "r12.selfhost-test.example.com.", type: "A" },
      ],
      logGroups: [
        "CtxpipeRelease-r1-BackendTaskdockertlsLogGroup-Ab12",
        // Another log group whose name starts with a name of the run.
        "/aws/lambda/CtxpipeRelease-r1-MigrateOnDeploy-Cd34-other",
        "CtxpipeRelease-r12-BackendTaskbackendLogGroup-Gh78",
      ],
    }

    expect((await sweep(clients, target)).sort()).toEqual(
      [
        "EC2 instance: i-host (running)",
        "EC2 instance: i-agents (running)",
        "EBS snapshot: snap-of-clickhouse (completed)",
        "EBS snapshot: snap-rolled-back (completed)",
        "Elastic IP: 203.0.113.9 (eipalloc-run)",
        "EBS volume: vol-agents (available)",
        "Network interface: eni-run (available)",
        "Network interface: eni-agents (available)",
        "EFS: fs-run (available)",
        "Aurora manual snapshot: aurora-final",
        "Aurora automated snapshot: aurora-daily",
        "Aurora manual snapshot: aurora-tagged",
        "Aurora automated backup: aurora-run (retained)",
        // Neptune reads the same fake RDS API, so the Aurora snapshot is not
        // a Neptune snapshot: the inventory has no Neptune cluster.
        "S3 bucket: cold-run",
        "Secret: ctxpipe-release-test/r1/decision-api-key",
        "SES identity: selfhost-test.example.com",
        "DNS record: r1.selfhost-test.example.com. A",
        "Log group: CtxpipeRelease-r1-BackendTaskdockertlsLogGroup-Ab12",
      ].sort(),
    )
  })

  test("the DNS cleanup deletes the records of the run, and no record of the zone or of another run", async () => {
    account.records = [
      ...empty().records,
      { name: "_a1b2.r1.selfhost-test.example.com.", type: "CNAME" },
      { name: "r1.selfhost-test.example.com.", type: "A" },
      { name: "_c3d4.r12.selfhost-test.example.com.", type: "CNAME" },
    ]

    await deleteRecordsUnder(
      clients.route53,
      "Z1",
      "r1.selfhost-test.example.com",
    )

    expect(account.records).toEqual([
      ...empty().records,
      { name: "_c3d4.r12.selfhost-test.example.com.", type: "CNAME" },
    ])
  })
})
