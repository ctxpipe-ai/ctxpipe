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
import type { StackInventory } from "../stack"
import { setupFetchMocks } from "../test-msw"
import { deleteRecordsUnder, deleteRunLogGroups, sweep } from "./sweep"

/*
 * A fake account at the HTTP level. Each API answers from `account` below;
 * an empty account answers empty lists. The sweep must name each resource
 * of the run that is left, and no resource of another run.
 */

const region = "us-east-1"
const tag = { key: "ctxpipe:release-test", value: "r1" }

type Account = {
  stack?: string
  /** EC2 resources with their tag value (the run id). */
  volumes: { id: string; run: string }[]
  /** `stack`: the value of the `aws:cloudformation:stack-id` tag. */
  snapshots: { id: string; volume: string; run: string; stack?: string }[]
  addresses: { id: string; run: string }[]
  interfaces: { id: string; vpc: string }[]
  fileSystems: { id: string; run: string }[]
  /** `run`: the tag value of the snapshot, when it has the tag. */
  clusterSnapshots: { id: string; cluster: string; run?: string }[]
  buckets: string[]
  secrets: { name: string; run: string }[]
  identities: string[]
  records: { name: string; type: string }[]
  /** `created`: the creation time in ms. */
  logGroups: { name: string; created: number }[]
}
const empty = (): Account => ({
  volumes: [],
  snapshots: [],
  addresses: [],
  interfaces: [],
  fileSystems: [],
  clusterSnapshots: [],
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
    if (action === "DescribeInstances") return wrap("<reservationSet/>")
    if (action === "DescribeVpcs") return wrap("<vpcSet/>")
    if (action === "DescribeVolumes")
      return wrap(
        `<volumeSet>${byTagOr(form, account.volumes, "id", "volume-id")
          .map(
            (v) =>
              `<item><volumeId>${v.id}</volumeId><status>available</status></item>`,
          )
          .join("")}</volumeSet>`,
      )
    if (action === "DescribeSnapshots")
      return wrap(
        `<snapshotSet>${(filterValues(form, "tag:aws:cloudformation:stack-id")
          ? account.snapshots.filter((s) =>
              filterValues(form, "tag:aws:cloudformation:stack-id")?.includes(
                s.stack ?? "",
              ),
            )
          : byTagOr(form, account.snapshots, "volume", "volume-id")
        )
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
        `<networkInterfaceSet>${account.interfaces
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
          .filter((g) => g.name.startsWith(body.logGroupNamePrefix ?? ""))
          .map((g) => ({ logGroupName: g.name, creationTime: g.created })),
      })
    if (action === "DeleteLogGroup") {
      account.logGroups = account.logGroups.filter(
        (g) => g.name !== body.logGroupName,
      )
      return json({})
    }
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
    const inner =
      action === "DescribeDBClusterSnapshots"
        ? `<DBClusterSnapshots>${account.clusterSnapshots
            .map(
              (s) =>
                `<DBClusterSnapshot><DBClusterSnapshotIdentifier>${s.id}</DBClusterSnapshotIdentifier><DBClusterIdentifier>${s.cluster}</DBClusterIdentifier>${s.run ? `<TagList><Tag><Key>${tag.key}</Key><Value>${s.run}</Value></Tag></TagList>` : ""}</DBClusterSnapshot>`,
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
  stackIds: ["stack-r1"],
  efsIds: ["fs-run"],
  rdsClusterIds: ["aurora-run"],
  neptuneClusterIds: [],
  volumeIds: ["vol-clickhouse"],
  bucketNames: ["cold-run"],
  secretArns: [],
  logGroupNames: [],
  vpcIds: ["vpc-run"],
  ecsClusterArns: [],
}
// A stack name of the real length: Lambda keeps only its first 25
// characters, "CtxpipeRelease-r261129035".
const stackName = "CtxpipeRelease-r2611290359888b"
const since = new Date("2026-11-29T03:59:00Z")
const before = since.getTime() - 60_000
const after = since.getTime() + 60_000
const target = {
  tag,
  stackName,
  since,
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
      volumes: [{ id: "vol-other", run: "r2" }],
      snapshots: [
        { id: "snap-of-clickhouse", volume: "vol-clickhouse", run: "" },
        { id: "snap-other", volume: "vol-other", run: "r2" },
        // Kept by a rollback: its volume is not in the inventory, and it
        // has only the stack id tag.
        {
          id: "snap-rolled-back",
          volume: "vol-of-the-update",
          run: "",
          stack: "stack-r1",
        },
        {
          id: "snap-other-stack",
          volume: "vol-other-2",
          run: "",
          stack: "stack-r2",
        },
      ],
      addresses: [
        { id: "eipalloc-run", run: "r1" },
        { id: "eipalloc-other", run: "r2" },
      ],
      interfaces: [
        { id: "eni-run", vpc: "vpc-run" },
        { id: "eni-other", vpc: "vpc-other" },
      ],
      // The file system of the run is on the second page.
      fileSystems: [
        { id: "fs-other", run: "r2" },
        { id: "fs-run", run: "r1" },
      ],
      clusterSnapshots: [
        { id: "aurora-final", cluster: "aurora-run" },
        { id: "aurora-other", cluster: "aurora-other" },
        // A snapshot of the run whose cluster is not in the inventory.
        { id: "aurora-tagged", cluster: "aurora-lost", run: "r1" },
        { id: "aurora-other-run", cluster: "aurora-lost-2", run: "r2" },
      ],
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
        // Kept by a rollback: the stack no longer lists it.
        {
          name: `${stackName}-BackendTaskdockertlsLogGroup-Ab12`,
          created: after,
        },
        {
          name: "/aws/lambda/CtxpipeRelease-r261129035-MigrateOnDeploy-Cd34",
          created: after,
        },
        // A run that started earlier in the same 10 minutes.
        {
          name: "/aws/lambda/CtxpipeRelease-r261129035-MigrateOnDeploy-Ef56",
          created: before,
        },
        {
          name: "CtxpipeRelease-r2611290350ac8d-BackendTaskbackendLogGroup-Gh78",
          created: before,
        },
      ],
    }

    expect((await sweep(clients, target)).sort()).toEqual(
      [
        "EBS snapshot: snap-of-clickhouse (completed)",
        "EBS snapshot: snap-rolled-back (completed)",
        "Elastic IP: 203.0.113.9 (eipalloc-run)",
        "Network interface: eni-run (available)",
        "EFS: fs-run (available)",
        "Aurora snapshot: aurora-final",
        "Aurora snapshot: aurora-tagged",
        // Neptune reads the same fake RDS API, so the Aurora snapshot is not
        // a Neptune snapshot: the inventory has no Neptune cluster.
        "S3 bucket: cold-run",
        "Secret: ctxpipe-release-test/r1/decision-api-key",
        "SES identity: selfhost-test.example.com",
        "DNS record: r1.selfhost-test.example.com. A",
        `Log group: ${stackName}-BackendTaskdockertlsLogGroup-Ab12`,
        "Log group: /aws/lambda/CtxpipeRelease-r261129035-MigrateOnDeploy-Cd34",
      ].sort(),
    )
  })

  test("the log group cleanup deletes the log groups of the run, and no log group of an earlier run", async () => {
    const earlier = [
      {
        name: "/aws/lambda/CtxpipeRelease-r261129035-MigrateOnDeploy-Ef56",
        created: before,
      },
    ]
    account.logGroups = [
      { name: `${stackName}-UiTaskuiLogGroup-Ij90`, created: after },
      {
        name: "/aws/lambda/CtxpipeRelease-r261129035-HostedZoneName-Kl12",
        created: after,
      },
      ...earlier,
    ]

    await deleteRunLogGroups(clients.logs, stackName, since)

    expect(account.logGroups).toEqual(earlier)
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
