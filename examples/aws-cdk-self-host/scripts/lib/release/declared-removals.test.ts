import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { CloudFormationClient } from "@aws-sdk/client-cloudformation"
import { EC2Client } from "@aws-sdk/client-ec2"
import { RDSClient } from "@aws-sdk/client-rds"
import { HttpResponse, http } from "msw"

import { clientConfig } from "../aws"
import { setupFetchMocks } from "../test-msw"
import { lostResources } from "./declared-removals"

/*
 * A fake AWS account at the HTTP level, after an upgrade. The stack events
 * name four data resources that the upgrade lost. The live stack still has
 * the logical id of one of them (a replacement). Only the Neptune cluster
 * has a final snapshot.
 */

const region = "us-east-1"
const stackName = "E2E"
const events = [
  { logical: "Neptune", type: "AWS::Neptune::DBCluster", id: "np-1" },
  { logical: "Database", type: "AWS::RDS::DBCluster", id: "db-1" },
  { logical: "OldVolume", type: "AWS::EC2::Volume", id: "vol-1" },
  { logical: "Volume", type: "AWS::EC2::Volume", id: "vol-2" },
  { logical: "Volume", type: "AWS::EC2::Volume", id: "vol-2b" },
]
const live = [{ logical: "Volume", type: "AWS::EC2::Volume", id: "vol-2b" }]
const clusterSnapshots = [{ id: "np-1-final", cluster: "np-1" }]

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
      expect(form.get("StackName")).toBe(stackName)
      const wrap = (inner: string) =>
        xml(
          `<${action}Response xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><${action}Result>${inner}</${action}Result><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></${action}Response>`,
        )
      if (action === "DescribeStackEvents")
        return wrap(
          `<StackEvents>${events
            .map((event) =>
              member({
                StackId:
                  "arn:aws:cloudformation:us-east-1:111111111111:stack/E2E/1",
                EventId: event.id,
                StackName: stackName,
                LogicalResourceId: event.logical,
                PhysicalResourceId: event.id,
                ResourceType: event.type,
                ResourceStatus: "CREATE_COMPLETE",
                Timestamp: "2026-11-01T00:00:00Z",
              }),
            )
            .join("")}</StackEvents>`,
        )
      if (action === "ListStackResources")
        return wrap(
          `<StackResourceSummaries>${live
            .map((resource) =>
              member({
                LogicalResourceId: resource.logical,
                PhysicalResourceId: resource.id,
                ResourceType: resource.type,
                ResourceStatus: "UPDATE_COMPLETE",
                LastUpdatedTimestamp: "2026-11-01T00:00:00Z",
              }),
            )
            .join("")}</StackResourceSummaries>`,
        )
      throw new Error(`unexpected CloudFormation action ${action}`)
    },
  ),
  http.post(`https://rds.${region}.amazonaws.com/`, async ({ request }) => {
    const form = new URLSearchParams(await request.text())
    const action = form.get("Action")
    if (action !== "DescribeDBClusterSnapshots")
      throw new Error(`unexpected RDS action ${action}`)
    const cluster = form.get("DBClusterIdentifier")
    return xml(
      `<${action}Response><${action}Result><DBClusterSnapshots>${clusterSnapshots
        .filter((snapshot) => snapshot.cluster === cluster)
        .map(
          (snapshot) =>
            `<DBClusterSnapshot><DBClusterSnapshotIdentifier>${snapshot.id}</DBClusterSnapshotIdentifier><DBClusterIdentifier>${snapshot.cluster}</DBClusterIdentifier><Status>available</Status></DBClusterSnapshot>`,
        )
        .join("")}</DBClusterSnapshots></${action}Result></${action}Response>`,
    )
  }),
  http.post(`https://ec2.${region}.amazonaws.com/`, async ({ request }) => {
    const form = new URLSearchParams(await request.text())
    const action = form.get("Action")
    if (action !== "DescribeSnapshots")
      throw new Error(`unexpected EC2 action ${action}`)
    return xml(
      `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r</requestId><snapshotSet/></${action}Response>`,
    )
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
afterAll(() => {
  server.disable()
  process.env = previous
})

describe("the data resources that an upgrade lost", () => {
  test("accepts only a declared delete with a final snapshot", async () => {
    const config = clientConfig(region)
    const result = await lostResources(
      {
        cfn: new CloudFormationClient(config),
        rds: new RDSClient(config),
        ec2: new EC2Client(config),
      },
      stackName,
      [
        { field: "neptuneClusterIds", id: "np-1" },
        { field: "rdsClusterIds", id: "db-1" },
        { field: "volumeIds", id: "vol-1" },
        { field: "volumeIds", id: "vol-2" },
      ],
      {
        "Neptune (AWS::Neptune::DBCluster) is deleted": "4.0.0 removes it.",
        "OldVolume (AWS::EC2::Volume) is deleted": "Declared, no snapshot.",
        "Volume (AWS::EC2::Volume) is deleted": "Declared, but replaced.",
      },
    )

    expect(result.declared).toEqual(["neptuneClusterIds np-1"])
    expect(result.undeclared).toEqual([
      "rdsClusterIds db-1: Database (AWS::RDS::DBCluster) is deleted, and the release declares no such removal",
      "volumeIds vol-1: OldVolume (AWS::EC2::Volume) is deleted with no final snapshot",
      "volumeIds vol-2: Volume (AWS::EC2::Volume) is replaced",
    ])
  })
})
