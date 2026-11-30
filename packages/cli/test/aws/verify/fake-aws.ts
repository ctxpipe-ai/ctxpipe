// A fake AWS account with a deployed ctxpipe stack, for the verify tests:
// msw handlers for each AWS API that verify calls, driven by one state
// object. The answers have the shape of the recorded AWS answers (query XML
// for STS, CloudFormation and Auto Scaling; JSON 1.1 for ECS; REST JSON for
// SES v2). The defaults are a working deploy with SES in the sandbox.

import { HttpResponse, http } from "msw"

export const REGION = "us-east-1"
export const ACCOUNT = "111122223333"
export const ORIGIN = "https://ctxpipe.example.com"
export const ADMIN = "admin@person.test"
const CLUSTER = `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/Ctxpipe-CtxPipeCluster-AbC123`
const SANDBOX_GROUP = "Ctxpipe-CtxPipeSandboxHostAutoScalingGroup-Def456"
const KNOWLEDGE_GROUP = "Ctxpipe-CtxPipeKnowledgeStoreAutoScalingGroup-Ghi789"

type Instance = { id: string; state: string; health: string }

export interface World {
  /** The STS error code, for credentials that do not work. */
  credentialsError?: string
  stack?: {
    status: string
    reason?: string
    outputs: Record<string, string>
  }
  services: {
    name: string
    running: number
    desired: number
    deployments: number
  }[]
  groups: Record<string, { desired: number; instances: Instance[] }>
  ses: { production: boolean }
  /** The verification status of each SES identity. */
  identities: Record<string, "SUCCESS" | "PENDING" | "FAILED">
  /** Each AWS operation. */
  calls: string[]
}

export function deployedWorld(): World {
  return {
    stack: {
      status: "CREATE_COMPLETE",
      outputs: {
        AppUrl: ORIGIN,
        AlbDnsName:
          "Ctxpi-CtxPi-1AbCdEfGh-123456789.us-east-1.elb.amazonaws.com",
        SandboxHostAutoScalingGroupName: SANDBOX_GROUP,
        KnowledgeStoreAutoScalingGroupName: KNOWLEDGE_GROUP,
      },
    },
    services: ["backend", "worker", "ui", "codesearch"].map((name) => ({
      name: `Ctxpipe-CtxPipe${name}Service-${name.length}Xy`,
      running: 1,
      desired: 1,
      deployments: 1,
    })),
    groups: {
      [SANDBOX_GROUP]: {
        desired: 1,
        instances: [
          { id: "i-0sandbox", state: "InService", health: "Healthy" },
        ],
      },
      [KNOWLEDGE_GROUP]: {
        desired: 1,
        instances: [
          { id: "i-0knowledge", state: "InService", health: "Healthy" },
        ],
      },
    },
    ses: { production: false },
    identities: { [ADMIN]: "SUCCESS", "example.com": "SUCCESS" },
    calls: [],
  }
}

export function knowledgeGroup(world: World) {
  const group = world.groups[KNOWLEDGE_GROUP]
  if (!group) throw new Error("no knowledge store group")
  return group
}

const xml = (body: string, status = 200) =>
  new HttpResponse(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    status,
    headers: { "content-type": "text/xml" },
  })

const queryError = (code: string, message: string, status = 400) =>
  xml(
    `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>1</RequestId></ErrorResponse>`,
    status,
  )

const member = (fields: string) => `<member>${fields}</member>`

export function awsHandlers(world: World) {
  const host = (service: string) => `https://${service}.${REGION}.amazonaws.com`
  const serviceArn = (name: string) =>
    `arn:aws:ecs:${REGION}:${ACCOUNT}:service/Ctxpipe-CtxPipeCluster-AbC123/${name}`

  return [
    http.post(`${host("sts")}/`, async ({ request }) => {
      const action = new URLSearchParams(await request.text()).get("Action")
      world.calls.push(`sts:${action}`)
      if (world.credentialsError)
        return queryError(
          world.credentialsError,
          "The security token included in the request is expired",
          403,
        )
      return xml(
        `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::${ACCOUNT}:assumed-role/Admin/person</Arn><UserId>AROAFAKE:person</UserId><Account>${ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
      )
    }),

    http.post(`${host("cloudformation")}/`, async ({ request }) => {
      const params = new URLSearchParams(await request.text())
      const action = params.get("Action")
      world.calls.push(`cloudformation:${action}`)
      const { stack } = world
      if (!stack)
        return queryError(
          "ValidationError",
          `Stack with id ${params.get("StackName")} does not exist`,
        )
      if (action === "DescribeStacks")
        return xml(
          `<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks>${member(
            `<StackId>arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/Ctxpipe/1</StackId><StackName>Ctxpipe</StackName><CreationTime>2026-11-30T01:00:00.000Z</CreationTime><StackStatus>${stack.status}</StackStatus>${stack.reason ? `<StackStatusReason>${stack.reason}</StackStatusReason>` : ""}<Outputs>${Object.entries(
              stack.outputs,
            )
              .map(([key, value]) =>
                member(
                  `<OutputKey>${key}</OutputKey><OutputValue>${value}</OutputValue>`,
                ),
              )
              .join("")}</Outputs>`,
          )}</Stacks></DescribeStacksResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></DescribeStacksResponse>`,
        )
      const resources = [
        { type: "AWS::ECS::Cluster", id: CLUSTER },
        ...world.services.map((s) => ({
          type: "AWS::ECS::Service",
          id: serviceArn(s.name),
        })),
        ...Object.keys(world.groups).map((id) => ({
          type: "AWS::AutoScaling::AutoScalingGroup",
          id,
        })),
      ]
      return xml(
        `<ListStackResourcesResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><ListStackResourcesResult><StackResourceSummaries>${resources
          .map((r, index) =>
            member(
              `<LogicalResourceId>R${index}</LogicalResourceId><PhysicalResourceId>${r.id}</PhysicalResourceId><ResourceType>${r.type}</ResourceType><LastUpdatedTimestamp>2026-11-30T01:00:00.000Z</LastUpdatedTimestamp><ResourceStatus>CREATE_COMPLETE</ResourceStatus>`,
            ),
          )
          .join(
            "",
          )}</StackResourceSummaries></ListStackResourcesResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></ListStackResourcesResponse>`,
      )
    }),

    http.post(`${host("ecs")}/`, async ({ request }) => {
      const operation =
        request.headers.get("x-amz-target")?.split(".").pop() ?? ""
      world.calls.push(`ecs:${operation}`)
      const body = (await request.json()) as {
        cluster: string
        services: string[]
      }
      const found = world.services.filter((s) =>
        body.services.includes(serviceArn(s.name)),
      )
      return HttpResponse.json(
        {
          services: found.map((s) => ({
            serviceArn: serviceArn(s.name),
            serviceName: s.name,
            clusterArn: body.cluster,
            status: "ACTIVE",
            desiredCount: s.desired,
            runningCount: s.running,
            pendingCount: s.desired - s.running,
            launchType: "FARGATE",
            deployments: Array.from({ length: s.deployments }, (_, i) => ({
              id: `ecs-svc/${i}`,
              status: i === 0 ? "PRIMARY" : "ACTIVE",
              desiredCount: s.desired,
              runningCount: s.running,
              rolloutState:
                s.deployments > 1 && i === 0 ? "IN_PROGRESS" : "COMPLETED",
            })),
            events: [],
          })),
          failures: [],
        },
        { headers: { "content-type": "application/x-amz-json-1.1" } },
      )
    }),

    http.post(`${host("autoscaling")}/`, async ({ request }) => {
      const params = new URLSearchParams(await request.text())
      world.calls.push(`autoscaling:${params.get("Action")}`)
      const name = params.get("AutoScalingGroupNames.member.1") ?? ""
      const group = world.groups[name]
      return xml(
        `<DescribeAutoScalingGroupsResponse xmlns="http://autoscaling.amazonaws.com/doc/2011-01-01/"><DescribeAutoScalingGroupsResult><AutoScalingGroups>${
          group
            ? member(
                `<AutoScalingGroupName>${name}</AutoScalingGroupName><MinSize>1</MinSize><MaxSize>1</MaxSize><DesiredCapacity>${group.desired}</DesiredCapacity><Instances>${group.instances
                  .map((i) =>
                    member(
                      `<InstanceId>${i.id}</InstanceId><InstanceType>t4g.large</InstanceType><AvailabilityZone>us-east-1a</AvailabilityZone><LifecycleState>${i.state}</LifecycleState><HealthStatus>${i.health}</HealthStatus><ProtectedFromScaleIn>false</ProtectedFromScaleIn>`,
                    ),
                  )
                  .join("")}</Instances>`,
              )
            : ""
        }</AutoScalingGroups></DescribeAutoScalingGroupsResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></DescribeAutoScalingGroupsResponse>`,
      )
    }),

    http.get(`${host("email")}/v2/email/account`, () => {
      world.calls.push("sesv2:GetAccount")
      return HttpResponse.json({
        DedicatedIpAutoWarmupEnabled: false,
        EnforcementStatus: "HEALTHY",
        ProductionAccessEnabled: world.ses.production,
        SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 0 },
        SendingEnabled: true,
      })
    }),
    http.get(`${host("email")}/v2/email/identities/:identity`, ({ params }) => {
      world.calls.push("sesv2:GetEmailIdentity")
      const name = decodeURIComponent(String(params.identity))
      const status = world.identities[name]
      if (!status)
        return HttpResponse.json(
          { message: `Email identity <${name}> does not exist.` },
          {
            status: 404,
            headers: { "x-amzn-errortype": "NotFoundException" },
          },
        )
      return HttpResponse.json({
        IdentityType: name.includes("@") ? "EMAIL_ADDRESS" : "DOMAIN",
        FeedbackForwardingStatus: true,
        VerifiedForSendingStatus: status === "SUCCESS",
        VerificationStatus: status,
        Tags: [],
      })
    }),
  ]
}
