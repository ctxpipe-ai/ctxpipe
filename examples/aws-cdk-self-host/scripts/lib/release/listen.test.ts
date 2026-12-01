import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { CloudFormationClient } from "@aws-sdk/client-cloudformation"
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs"
import { HttpResponse, http } from "msw"

import { clientConfig } from "../aws"
import { setupFetchMocks } from "../test-msw"
import { backendStarts } from "./listen"

/*
 * A fake account at the HTTP level after an upgrade: the backend log group
 * holds the stream of the task before the upgrade, a new task that
 * listened, and a new task that never listened.
 */

const region = "us-east-1"
const stackName = "CtxpipeRelease-r1"
const logGroup = "CtxpipeRelease-r1-BackendTaskbackendLogGroupBE14764C-Ab12"
const since = new Date("2026-11-29T04:13:00Z")
const at = (time: string) => new Date(`2026-11-29T${time}Z`).getTime()
const streams = [
  // The task of the version before: its first line is older than `since`.
  { name: "backend/old", first: at("04:10:06"), listen: at("04:10:09") },
  { name: "backend/new-1", first: at("04:21:09"), listen: at("04:21:43") },
  { name: "backend/new-2", first: at("04:31:47"), listen: undefined },
]

const json = (value: object) =>
  HttpResponse.json(value, {
    headers: { "content-type": "application/x-amz-json-1.1" },
  })

const server = setupFetchMocks(
  http.post(
    `https://cloudformation.${region}.amazonaws.com/`,
    async ({ request }) => {
      const form = new URLSearchParams(await request.text())
      expect(form.get("Action")).toBe("ListStackResources")
      expect(form.get("StackName")).toBe(stackName)
      const member = (logicalId: string, id: string) =>
        `<member><LogicalResourceId>${logicalId}</LogicalResourceId><PhysicalResourceId>${id}</PhysicalResourceId><ResourceType>AWS::Logs::LogGroup</ResourceType><ResourceStatus>UPDATE_COMPLETE</ResourceStatus><LastUpdatedTimestamp>2026-11-29T04:00:00Z</LastUpdatedTimestamp></member>`
      return new HttpResponse(
        `<?xml version="1.0" encoding="UTF-8"?><ListStackResourcesResponse><ListStackResourcesResult><StackResourceSummaries>${member(
          "CtxPipeTaskDefinitionsUiTaskuiLogGroup422D59FA",
          "ui-group",
        )}${member(
          "CtxPipeTaskDefinitionsBackendTaskbackendLogGroupBE14764C",
          logGroup,
        )}</StackResourceSummaries></ListStackResourcesResult></ListStackResourcesResponse>`,
        { headers: { "content-type": "text/xml" } },
      )
    },
  ),
  http.post(`https://logs.${region}.amazonaws.com/`, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1]
    const body = (await request.json()) as {
      logGroupName: string
      startTime?: number
      filterPattern?: string
    }
    expect(body.logGroupName).toBe(logGroup)
    if (action === "FilterLogEvents") {
      expect(body.filterPattern).toBe('"Started server"')
      return json({
        events: streams
          .filter(
            (s) => s.listen !== undefined && s.listen >= (body.startTime ?? 0),
          )
          .map((s) => ({
            logStreamName: s.name,
            timestamp: s.listen,
            message: "Started server: http://localhost:3000",
          })),
      })
    }
    if (action === "DescribeLogStreams")
      return json({
        logStreams: streams.map((s) => ({
          logStreamName: s.name,
          firstEventTimestamp: s.first,
        })),
      })
    throw new Error(`unexpected CloudWatch Logs action ${action}`)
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

describe("the backend start of an upgrade", () => {
  test("gives each new task's time from its process start to its listen, and a task that never listened", async () => {
    const config = clientConfig(region)
    expect(
      await backendStarts(
        {
          cfn: new CloudFormationClient(config),
          logs: new CloudWatchLogsClient(config),
        },
        stackName,
        since,
      ),
    ).toEqual([
      {
        processStart: "2026-11-29T04:21:09.000Z",
        listen: "2026-11-29T04:21:43.000Z",
        seconds: 34,
      },
      {
        processStart: "2026-11-29T04:31:47.000Z",
        listen: undefined,
        seconds: undefined,
      },
    ])
  })
})
