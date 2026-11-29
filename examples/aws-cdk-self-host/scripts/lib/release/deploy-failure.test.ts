import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { CloudFormationClient } from "@aws-sdk/client-cloudformation"
import { ECSClient } from "@aws-sdk/client-ecs"
import { ElasticLoadBalancingV2Client } from "@aws-sdk/client-elastic-load-balancing-v2"
import { HttpResponse, http } from "msw"

import { clientConfig } from "../aws"
import { setupFetchMocks } from "../test-msw"
import { deployFailure } from "./deploy-failure"

/*
 * A fake account after a rolled-back upgrade, at the HTTP level: the backend
 * service stopped its new tasks on the ALB health check.
 */

const region = "us-east-1"
const stackName = "CtxpipeRelease-r1"
const cluster = "CtxpipeRelease-r1-Cluster-AB12"
const service = `arn:aws:ecs:${region}:111111111111:service/${cluster}/CtxpipeRelease-r1-BackendService-CD34`
const targetGroup = `arn:aws:elasticloadbalancing:${region}:111111111111:targetgroup/Ctxpi-Backe-EF56/0123456789abcdef`

const xml = (body: string) =>
  new HttpResponse(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    headers: { "content-type": "text/xml" },
  })
const ecsJson = (value: object) =>
  HttpResponse.json(value, {
    headers: { "content-type": "application/x-amz-json-1.1" },
  })

const server = setupFetchMocks(
  http.post(
    `https://cloudformation.${region}.amazonaws.com/`,
    async ({ request }) => {
      const form = new URLSearchParams(await request.text())
      const action = form.get("Action")
      expect(form.get("StackName")).toBe(stackName)
      if (action === "ListStackResources")
        return xml(
          `<ListStackResourcesResponse><ListStackResourcesResult><StackResourceSummaries>${[
            ["AWS::ECS::Cluster", cluster],
            ["AWS::ECS::Service", service],
            ["AWS::ElasticLoadBalancingV2::TargetGroup", targetGroup],
            ["AWS::S3::Bucket", "cold-run"],
          ]
            .map(
              ([type, id]) =>
                `<member><LogicalResourceId>R</LogicalResourceId><PhysicalResourceId>${id}</PhysicalResourceId><ResourceType>${type}</ResourceType><ResourceStatus>UPDATE_COMPLETE</ResourceStatus><LastUpdatedTimestamp>2026-11-29T04:00:00Z</LastUpdatedTimestamp></member>`,
            )
            .join(
              "",
            )}</StackResourceSummaries></ListStackResourcesResult></ListStackResourcesResponse>`,
        )
      if (action === "DescribeStackEvents")
        return xml(
          `<DescribeStackEventsResponse><DescribeStackEventsResult><StackEvents>${[
            ["BackendService", "UPDATE_COMPLETE", ""],
            [
              "BackendService",
              "UPDATE_FAILED",
              "ECS Deployment Circuit Breaker was triggered",
            ],
          ]
            .map(
              ([id, status, reason]) =>
                `<member><StackId>s</StackId><EventId>e</EventId><StackName>${stackName}</StackName><LogicalResourceId>${id}</LogicalResourceId><ResourceStatus>${status}</ResourceStatus><ResourceStatusReason>${reason}</ResourceStatusReason><Timestamp>2026-11-29T04:52:01Z</Timestamp></member>`,
            )
            .join(
              "",
            )}</StackEvents></DescribeStackEventsResult></DescribeStackEventsResponse>`,
        )
      throw new Error(`unexpected CloudFormation action ${action}`)
    },
  ),
  http.post(`https://ecs.${region}.amazonaws.com/`, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1]
    const body = (await request.json()) as Record<string, unknown>
    expect(body.cluster).toBe(cluster)
    if (action === "DescribeServices")
      return ecsJson({
        services: [
          {
            serviceName: "BackendService",
            events: [
              {
                createdAt: 1795926244,
                message:
                  "(service BackendService) has started 1 tasks: (task t1).",
              },
            ],
          },
        ],
      })
    if (action === "ListTasks") {
      expect(body.desiredStatus).toBe("STOPPED")
      return ecsJson({ taskArns: ["t1"] })
    }
    if (action === "DescribeTasks")
      return ecsJson({
        tasks: [
          {
            stoppedReason: "Task failed ELB health checks",
            containers: [
              { name: "backend", exitCode: 137 },
              { name: "docker-tls", exitCode: 0 },
            ],
          },
        ],
      })
    throw new Error(`unexpected ECS action ${action}`)
  }),
  http.post(
    `https://elasticloadbalancing.${region}.amazonaws.com/`,
    async ({ request }) => {
      const form = new URLSearchParams(await request.text())
      expect(form.get("TargetGroupArn")).toBe(targetGroup)
      return xml(
        `<DescribeTargetHealthResponse><DescribeTargetHealthResult><TargetHealthDescriptions><member><Target><Id>10.0.1.5</Id><Port>3000</Port></Target><TargetHealth><State>unhealthy</State><Reason>Target.FailedHealthChecks</Reason><Description>Health checks failed</Description></TargetHealth></member></TargetHealthDescriptions></DescribeTargetHealthResult></DescribeTargetHealthResponse>`,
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
afterAll(() => {
  server.disable()
  process.env = previous
})

describe("the record of a failed deploy", () => {
  test("holds the failed stack events, the service events, the stopped tasks and the target health", async () => {
    const config = clientConfig(region)
    expect(
      await deployFailure(
        {
          cfn: new CloudFormationClient(config),
          ecs: new ECSClient(config),
          elb: new ElasticLoadBalancingV2Client(config),
        },
        stackName,
      ),
    ).toEqual({
      stackEvents: [
        "2026-11-29T04:52:01.000Z BackendService UPDATE_FAILED: ECS Deployment Circuit Breaker was triggered",
      ],
      services: [
        {
          service: "BackendService",
          events: [
            "2026-11-29T04:24:04.000Z (service BackendService) has started 1 tasks: (task t1).",
          ],
          stoppedTasks: [
            {
              reason: "Task failed ELB health checks",
              containers: ["backend exit 137", "docker-tls exit 0"],
            },
          ],
        },
      ],
      targets: [
        "targetgroup/Ctxpi-Backe-EF56/0123456789abcdef 10.0.1.5:3000 unhealthy Target.FailedHealthChecks Health checks failed",
      ],
    })
  })
})
