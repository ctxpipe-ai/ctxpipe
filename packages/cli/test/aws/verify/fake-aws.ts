// A fake AWS account with a deployed ctxpipe stack, for the verify tests:
// msw handlers for each AWS API that verify calls, driven by one state
// object. The answers are written by hand in the wire format of each API
// (query XML for STS, CloudFormation and Auto Scaling; JSON 1.1 for ECS,
// Cloud Map and SSM; REST JSON for SES v2). The output keys and the logical
// ids are those of a synthesized `CtxPipe` with the id "CtxPipe". The
// defaults are a working deploy with SES in the sandbox.

import { HttpResponse, http } from "msw"

import { queryError, target, xml } from "../doctor/fake-aws.js"

export const REGION = "us-east-1"
const ACCOUNT = "111122223333"
export const ORIGIN = "https://ctxpipe.example.com"
export const ADMIN = "admin@person.test"
const CLUSTER = `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/Ctxpipe-CtxPipeCluster-AbC123`
const SANDBOX_GROUP = "Ctxpipe-CtxPipeSandboxHostAutoScalingGroup-Def456"
const KNOWLEDGE_GROUP = "Ctxpipe-CtxPipeKnowledgeStoreAutoScalingGroup-Ghi789"
export const SANDBOX_OUTPUT =
  "CtxPipeOutputsSandboxHostAutoScalingGroupName28465E46"

interface Instance {
  id: string
  state: string
  health: string
  /** The private IP; no IP: the SSM agent has not registered the instance. */
  ip?: string
}

interface Host {
  instances: Instance[]
  /** The address at the Cloud Map name of the host; none: it never registered. */
  registered?: string
}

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
  /** The AWS operations that answer AccessDenied. */
  denied: string[]
  sandbox: Host
  knowledge: Host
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
        CtxPipeOutputsAppUrlD312BE55: ORIGIN,
        CtxPipeOutputsAlbDnsName5ABC31AE:
          "Ctxpi-CtxPi-1AbCdEfGh-123456789.us-east-1.elb.amazonaws.com",
        [SANDBOX_OUTPUT]: SANDBOX_GROUP,
        CtxPipeOutputsKnowledgeStoreAutoScalingGroupNameE5958FBD:
          KNOWLEDGE_GROUP,
      },
    },
    services: ["backend", "worker", "ui", "codesearch"].map((name) => ({
      name: `Ctxpipe-CtxPipe${name}Service-${name.length}Xy`,
      running: 1,
      desired: 1,
      deployments: 1,
    })),
    denied: [],
    sandbox: {
      instances: [
        {
          id: "i-0sandbox",
          state: "InService",
          health: "Healthy",
          ip: "10.0.1.10",
        },
      ],
      registered: "10.0.1.10",
    },
    knowledge: {
      instances: [
        {
          id: "i-0knowledge",
          state: "InService",
          health: "Healthy",
          ip: "10.0.2.20",
        },
      ],
      registered: "10.0.2.20",
    },
    ses: { production: false },
    identities: { [ADMIN]: "SUCCESS", "example.com": "SUCCESS" },
    calls: [],
  }
}

/**
 * The service and the operation of an AWS request, from its X-Amz-Target,
 * its Action or its REST path, for example `ecs:DescribeServices`. The
 * recorder of the answers (record-answers.ts) uses it too.
 */
export function awsCall(request: Request, body: string): string {
  const url = new URL(request.url)
  const service = url.hostname.split(".")[0] ?? url.hostname
  const operation = request.headers.get("x-amz-target")?.split(".").pop()
  if (operation) return `${service}:${operation}`
  const action = new URLSearchParams(body).get("Action")
  if (action) return `${service}:${action}`
  if (url.pathname === "/v2/email/account") return `${service}:GetAccount`
  if (url.pathname.startsWith("/v2/email/identities/"))
    return `${service}:GetEmailIdentity ${decodeURIComponent(url.pathname.split("/").pop() ?? "")}`
  return `${service}:${request.method} ${url.pathname}`
}

const member = (fields: string) => `<member>${fields}</member>`

const denied = (operation: string) =>
  HttpResponse.json(
    {
      __type: "AccessDeniedException",
      message: `User: arn:aws:sts::${ACCOUNT}:assumed-role/Reader/run is not authorized to perform: ${operation}`,
    },
    {
      status: 400,
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amzn-errortype": "AccessDeniedException",
      },
    },
  )

export function awsHandlers(world: World) {
  const host = (service: string) => `https://${service}.${REGION}.amazonaws.com`
  const serviceArn = (name: string) =>
    `arn:aws:ecs:${REGION}:${ACCOUNT}:service/Ctxpipe-CtxPipeCluster-AbC123/${name}`
  const groups: Record<string, Host> = {
    [SANDBOX_GROUP]: world.sandbox,
    [KNOWLEDGE_GROUP]: world.knowledge,
  }
  // The Cloud Map service of each host, by its id, with its fixed instance id.
  const discovery: Record<string, { host: Host; instanceId: string }> = {
    "srv-sandbox": { host: world.sandbox, instanceId: "sandbox-host" },
    "srv-clickhouse": { host: world.knowledge, instanceId: "clickhouse-node" },
  }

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
        {
          type: "AWS::ECS::Cluster",
          logical: "CtxPipeCluster1A2B3C4D",
          id: CLUSTER,
        },
        ...world.services.map((s, index) => ({
          type: "AWS::ECS::Service",
          logical: `CtxPipeService${index}`,
          id: serviceArn(s.name),
        })),
        // The Cloud Map names of an ECS service and of the two hosts.
        {
          type: "AWS::ServiceDiscovery::Service",
          logical: "CtxPipeServicesBackendCloudmapService5E6F7A8B",
          id: "srv-backend",
        },
        {
          type: "AWS::ServiceDiscovery::Service",
          logical: "CtxPipeSandboxHostDiscovery9C0D1E2F",
          id: "srv-sandbox",
        },
        {
          type: "AWS::ServiceDiscovery::Service",
          logical: "CtxPipeKnowledgeStoreDiscovery3A4B5C6D",
          id: "srv-clickhouse",
        },
        {
          type: "Custom::AWS",
          logical: "CtxPipeSandboxHostDiscoveryDeregistration7E8F9A0B",
          id: "deregistration",
        },
      ]
      return xml(
        `<ListStackResourcesResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><ListStackResourcesResult><StackResourceSummaries>${resources
          .map((r) =>
            member(
              `<LogicalResourceId>${r.logical}</LogicalResourceId><PhysicalResourceId>${r.id}</PhysicalResourceId><ResourceType>${r.type}</ResourceType><LastUpdatedTimestamp>2026-11-30T01:00:00.000Z</LastUpdatedTimestamp><ResourceStatus>CREATE_COMPLETE</ResourceStatus>`,
            ),
          )
          .join(
            "",
          )}</StackResourceSummaries></ListStackResourcesResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></ListStackResourcesResponse>`,
      )
    }),

    http.post(`${host("ecs")}/`, async ({ request }) => {
      const operation = target(request)
      world.calls.push(`ecs:${operation}`)
      if (world.denied.includes(`ecs:${operation}`))
        return denied(`ecs:${operation}`)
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
      const group = groups[name]
      return xml(
        `<DescribeAutoScalingGroupsResponse xmlns="http://autoscaling.amazonaws.com/doc/2011-01-01/"><DescribeAutoScalingGroupsResult><AutoScalingGroups>${
          group
            ? member(
                `<AutoScalingGroupName>${name}</AutoScalingGroupName><MinSize>1</MinSize><MaxSize>1</MaxSize><DesiredCapacity>1</DesiredCapacity><Instances>${group.instances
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

    http.post(`${host("servicediscovery")}/`, async ({ request }) => {
      world.calls.push(`servicediscovery:${target(request)}`)
      const { ServiceId } = (await request.json()) as { ServiceId: string }
      const entry = discovery[ServiceId]
      return HttpResponse.json(
        {
          Instances:
            entry?.host.registered === undefined
              ? []
              : [
                  {
                    Id: entry.instanceId,
                    Attributes: { AWS_INSTANCE_IPV4: entry.host.registered },
                  },
                ],
        },
        { headers: { "content-type": "application/x-amz-json-1.1" } },
      )
    }),

    http.post(`${host("ssm")}/`, async ({ request }) => {
      world.calls.push(`ssm:${target(request)}`)
      const { Filters } = (await request.json()) as {
        Filters: { Key: string; Values: string[] }[]
      }
      const wanted = Filters.find((f) => f.Key === "InstanceIds")?.Values ?? []
      const instances = [
        ...world.sandbox.instances,
        ...world.knowledge.instances,
      ].filter((i) => wanted.includes(i.id) && i.ip)
      return HttpResponse.json(
        {
          InstanceInformationList: instances.map((i) => ({
            InstanceId: i.id,
            PingStatus: "Online",
            PlatformName: "Amazon Linux",
            ResourceType: "EC2Instance",
            IPAddress: i.ip,
          })),
        },
        { headers: { "content-type": "application/x-amz-json-1.1" } },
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
