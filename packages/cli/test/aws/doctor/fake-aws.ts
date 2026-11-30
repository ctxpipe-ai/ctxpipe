// A fake AWS account for the doctor and deploy tests: msw handlers for each AWS API,
// public DNS and OpenRouter call that doctor makes, driven by one state
// object. The defaults are an account where each check passes.

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { HttpResponse, http } from "msw"

export const REGION = "us-east-1"
export const ACCOUNT = "111122223333"
export const ZONE_ID = "Z0FAKEZONE"
export const ZONE_NAME = "example.com"
export const DOMAIN = "ctxpipe.example.com"
export const NAME_SERVERS = [
  "ns-1.awsdns-01.org",
  "ns-2.awsdns-02.co.uk",
  "ns-3.awsdns-03.com",
  "ns-4.awsdns-04.net",
]
export const GOOD_KEY = "sk-or-good"

interface AwsError {
  status: number
  type: string
  message: string
}

export interface World {
  regionServices: string[]
  zones: {
    id: string
    name: string
    private?: boolean
    nameServers: string[]
  }[]
  /** The NS records of each name in public DNS. */
  publicNs: Record<string, string[]>
  records: { name: string; type: string }[]
  bootstrapVersion?: number
  stack?: { status: string; resources: { type: string; physicalId: string }[] }
  sesIdentities: string[]
  ses: { production: boolean; sending: boolean }
  /** The error of each Bedrock model; a model with none answers. */
  modelErrors: Record<string, AwsError>
  bedrockQuotas: { name: string; value: number }[]
  /** The applied value and the use of each quota code; no use: the quota has no usage metric. */
  quotas: Record<string, { value: number; use?: number }>
  auroraVersions: { version: string; status: string }[]
  secret?: { value: string; readable: boolean }
  describeSecretDenied?: boolean
  /** The credit left of each OpenRouter key that is valid. */
  openRouterKeys: Record<string, number | null>
  /** Each AWS operation, and each call to OpenRouter and public DNS. */
  calls: string[]
  /** The access key id that signed each Route 53 zone list. */
  zoneListKeys: string[]
}

export function healthyWorld(): World {
  return {
    regionServices: ["ses", "bedrock"],
    zones: [{ id: ZONE_ID, name: ZONE_NAME, nameServers: NAME_SERVERS }],
    publicNs: { [ZONE_NAME]: NAME_SERVERS },
    records: [],
    bootstrapVersion: 6,
    stack: undefined,
    sesIdentities: [],
    ses: { production: true, sending: true },
    modelErrors: {},
    bedrockQuotas: [
      {
        name: "Cross-region model inference requests per minute for Cohere Embed v4",
        value: 2000,
      },
      {
        name: "On-demand model inference requests per minute for Cohere Embed v4",
        value: 2000,
      },
    ],
    quotas: {
      "L-3032A538": { value: 1000, use: 0 },
      "L-1216C47A": { value: 1000, use: 0 },
      "L-F678F1CE": { value: 5, use: 1 },
      "L-0263D0A3": { value: 5, use: 0 },
    },
    auroraVersions: [{ version: "16.13", status: "available" }],
    secret: { value: GOOD_KEY, readable: true },
    openRouterKeys: { [GOOD_KEY]: 12.5 },
    calls: [],
    zoneListKeys: [],
  }
}

export const xml = (body: string, status = 200) =>
  new HttpResponse(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    status,
    headers: { "content-type": "text/xml" },
  })

export const queryError = (code: string, message: string) =>
  xml(
    `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>1</RequestId></ErrorResponse>`,
    400,
  )

export const jsonError = (error: AwsError, contentType: string) =>
  HttpResponse.json(
    { __type: error.type, message: error.message },
    {
      status: error.status,
      headers: { "content-type": contentType, "x-amzn-errortype": error.type },
    },
  )

export const json = (
  body: Record<string, unknown>,
  contentType = "application/x-amz-json-1.1",
) => HttpResponse.json(body, { headers: { "content-type": contentType } })

const denied = (action: string): AwsError => ({
  status: 400,
  type: "AccessDeniedException",
  message: `User: arn:aws:sts::${ACCOUNT}:assumed-role/Agent/run is not authorized to perform: ${action} because no identity-based policy allows the ${action} action`,
})

/** The account of each access key id of a test profile; any other key is of ACCOUNT. */
export const PROFILE_ACCOUNTS: Record<string, string> = {
  AKIASANDBOX: "444455556666",
}

/** The access key id that signed a request (SigV4 `Credential=<key id>/…`). */
const signingKey = (request: Request) =>
  /Credential=([^/]+)\//.exec(
    request.headers.get("authorization") ?? "",
  )?.[1] ?? ""

/** The operation of a JSON protocol call, from its X-Amz-Target header. */
export const target = (request: Request) =>
  request.headers.get("x-amz-target")?.split(".").pop() ?? ""

export function awsHandlers(world: World) {
  const host = (service: string) => `https://${service}.${REGION}.amazonaws.com`
  const zoneXml = (zone: World["zones"][number]) =>
    `<HostedZone><Id>/hostedzone/${zone.id}</Id><Name>${zone.name}.</Name><CallerReference>x</CallerReference><Config><PrivateZone>${!!zone.private}</PrivateZone></Config></HostedZone>`

  return [
    http.post(`${host("sts")}/`, async ({ request }) => {
      const action = new URLSearchParams(await request.text()).get("Action")
      world.calls.push(`sts:${action}`)
      // Each access key id has its own account, as in AWS.
      const account = PROFILE_ACCOUNTS[signingKey(request)] ?? ACCOUNT
      return xml(
        `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::${account}:assumed-role/Admin/person</Arn><UserId>AROAFAKE:person</UserId><Account>${account}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
      )
    }),

    http.post(`${host("ssm")}/`, async ({ request }) => {
      const operation = target(request)
      world.calls.push(`ssm:${operation}`)
      const body = (await request.json()) as { Name?: string; Names?: string[] }
      if (operation === "GetParameters") {
        const names = body.Names ?? []
        const present = (name: string) =>
          world.regionServices.includes(name.split("/").pop() ?? "")
        return json({
          Parameters: names
            .filter(present)
            .map((Name) => ({ Name, Value: Name.split("/").pop() })),
          InvalidParameters: names.filter((name) => !present(name)),
        })
      }
      if (world.bootstrapVersion === undefined)
        return jsonError(
          { status: 400, type: "ParameterNotFound", message: "not found" },
          "application/x-amz-json-1.1",
        )
      return json({
        Parameter: { Name: body.Name, Value: String(world.bootstrapVersion) },
      })
    }),

    http.get(
      "https://route53.amazonaws.com/2013-04-01/hostedzone",
      ({ request }) => {
        world.calls.push("route53:ListHostedZones")
        world.zoneListKeys.push(signingKey(request))
        return xml(
          `<ListHostedZonesResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><HostedZones>${world.zones.map(zoneXml).join("")}</HostedZones><IsTruncated>false</IsTruncated><MaxItems>100</MaxItems></ListHostedZonesResponse>`,
        )
      },
    ),
    http.get(
      "https://route53.amazonaws.com/2013-04-01/hostedzone/:id",
      ({ params }) => {
        world.calls.push("route53:GetHostedZone")
        const zone = world.zones.find((candidate) => candidate.id === params.id)
        if (!zone)
          return xml(
            `<ErrorResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><Error><Type>Sender</Type><Code>NoSuchHostedZone</Code><Message>No hosted zone found with ID: ${String(params.id)}</Message></Error><RequestId>1</RequestId></ErrorResponse>`,
            404,
          )
        return xml(
          `<GetHostedZoneResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/">${zoneXml(zone)}<DelegationSet><NameServers>${zone.nameServers.map((server) => `<NameServer>${server}</NameServer>`).join("")}</NameServers></DelegationSet></GetHostedZoneResponse>`,
        )
      },
    ),
    http.get(
      "https://route53.amazonaws.com/2013-04-01/hostedzone/:id/rrset",
      () => {
        world.calls.push("route53:ListResourceRecordSets")
        return xml(
          `<ListResourceRecordSetsResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ResourceRecordSets>${world.records.map((record) => `<ResourceRecordSet><Name>${record.name}.</Name><Type>${record.type}</Type></ResourceRecordSet>`).join("")}</ResourceRecordSets><IsTruncated>false</IsTruncated><MaxItems>20</MaxItems></ListResourceRecordSetsResponse>`,
        )
      },
    ),

    http.get("https://cloudflare-dns.com/dns-query", ({ request }) => {
      const name = new URL(request.url).searchParams.get("name") ?? ""
      world.calls.push(`dns:NS ${name}`)
      const servers = world.publicNs[name] ?? []
      return HttpResponse.json({
        Status: 0,
        Answer: servers.map((data) => ({
          name,
          type: 2,
          TTL: 300,
          data: `${data}.`,
        })),
      })
    }),

    http.post(`${host("cloudformation")}/`, async ({ request }) => {
      const action = new URLSearchParams(await request.text()).get("Action")
      world.calls.push(`cloudformation:${action}`)
      const { stack } = world
      if (!stack)
        return queryError(
          "ValidationError",
          "Stack with id Ctxpipe does not exist",
        )
      if (action === "DescribeStacks")
        return xml(
          `<DescribeStacksResponse><DescribeStacksResult><Stacks><member><StackName>Ctxpipe</StackName><StackStatus>${stack.status}</StackStatus><CreationTime>2026-11-01T00:00:00Z</CreationTime></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`,
        )
      return xml(
        `<ListStackResourcesResponse><ListStackResourcesResult><StackResourceSummaries>${stack.resources.map((resource, index) => `<member><LogicalResourceId>R${index}</LogicalResourceId><PhysicalResourceId>${resource.physicalId}</PhysicalResourceId><ResourceType>${resource.type}</ResourceType><LastUpdatedTimestamp>2026-11-01T00:00:00Z</LastUpdatedTimestamp><ResourceStatus>CREATE_COMPLETE</ResourceStatus></member>`).join("")}</StackResourceSummaries></ListStackResourcesResult></ListStackResourcesResponse>`,
      )
    }),

    http.get(`${host("email")}/v2/email/account`, () => {
      world.calls.push("sesv2:GetAccount")
      return HttpResponse.json({
        ProductionAccessEnabled: world.ses.production,
        SendingEnabled: world.ses.sending,
      })
    }),
    http.get(`${host("email")}/v2/email/identities/:identity`, ({ params }) => {
      world.calls.push("sesv2:GetEmailIdentity")
      if (!world.sesIdentities.includes(String(params.identity)))
        return jsonError(
          { status: 404, type: "NotFoundException", message: "not found" },
          "application/json",
        )
      return HttpResponse.json({
        IdentityType: "DOMAIN",
        VerifiedForSendingStatus: true,
      })
    }),

    http.post(
      `${host("bedrock-runtime")}/model/:model/:operation`,
      ({ params }) => {
        const modelId = decodeURIComponent(String(params.model))
        world.calls.push(`bedrock:${params.operation} ${modelId}`)
        const error = world.modelErrors[modelId]
        if (error) return jsonError(error, "application/json")
        if (params.operation === "invoke")
          return HttpResponse.json({ embeddings: [[0.1]] })
        return HttpResponse.json({
          output: { message: { role: "assistant", content: [{ text: "o" }] } },
          stopReason: "max_tokens",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          metrics: { latencyMs: 1 },
        })
      },
    ),

    http.post(`${host("servicequotas")}/`, async ({ request }) => {
      const operation = target(request)
      world.calls.push(`servicequotas:${operation}`)
      const body = (await request.json()) as {
        ServiceCode: string
        QuotaCode?: string
      }
      if (operation === "ListServiceQuotas")
        return json({
          Quotas: world.bedrockQuotas.map((quota, index) => ({
            ServiceCode: "bedrock",
            QuotaCode: `L-BEDROCK${index}`,
            QuotaName: quota.name,
            Value: quota.value,
          })),
        })
      const quota = world.quotas[body.QuotaCode ?? ""]
      if (!quota) throw new Error(`No fake quota ${body.QuotaCode}`)
      return json({
        Quota: {
          ServiceCode: body.ServiceCode,
          QuotaCode: body.QuotaCode,
          Value: quota.value,
          ...(quota.use === undefined
            ? {}
            : {
                UsageMetric: {
                  MetricNamespace: "AWS/Usage",
                  MetricName: "ResourceCount",
                  MetricDimensions: { Resource: body.QuotaCode },
                  MetricStatisticRecommendation: "Maximum",
                },
              }),
        },
      })
    }),

    http.post(`${host("monitoring")}/`, async ({ request }) => {
      world.calls.push(`cloudwatch:${target(request)}`)
      const body = (await request.json()) as {
        Dimensions: { Name: string; Value: string }[]
      }
      const code =
        body.Dimensions.find((d) => d.Name === "Resource")?.Value ?? ""
      const use = world.quotas[code]?.use ?? 0
      return json(
        {
          Label: "ResourceCount",
          Datapoints: use
            ? [{ Timestamp: Date.now() / 1000, Maximum: use }]
            : [],
        },
        "application/x-amz-json-1.0",
      )
    }),

    http.post(`${host("rds")}/`, async ({ request }) => {
      const params = new URLSearchParams(await request.text())
      world.calls.push(`rds:${params.get("Action")}`)
      const wanted = params.get("EngineVersion")
      const found = world.auroraVersions.filter((v) => v.version === wanted)
      return xml(
        `<DescribeDBEngineVersionsResponse><DescribeDBEngineVersionsResult><DBEngineVersions>${found.map((v) => `<DBEngineVersion><Engine>aurora-postgresql</Engine><EngineVersion>${v.version}</EngineVersion><Status>${v.status}</Status></DBEngineVersion>`).join("")}</DBEngineVersions></DescribeDBEngineVersionsResult></DescribeDBEngineVersionsResponse>`,
      )
    }),

    http.post(`${host("secretsmanager")}/`, async ({ request }) => {
      const operation = target(request)
      world.calls.push(`secretsmanager:${operation}`)
      const { SecretId } = (await request.json()) as { SecretId: string }
      if (operation === "DescribeSecret" && world.describeSecretDenied)
        return jsonError(
          denied("secretsmanager:DescribeSecret"),
          "application/x-amz-json-1.1",
        )
      if (!world.secret)
        return jsonError(
          {
            status: 400,
            type: "ResourceNotFoundException",
            message: "not found",
          },
          "application/x-amz-json-1.1",
        )
      if (operation === "DescribeSecret") return json({ Name: SecretId })
      if (!world.secret.readable)
        return jsonError(
          denied("secretsmanager:GetSecretValue"),
          "application/x-amz-json-1.1",
        )
      return json({ Name: SecretId, SecretString: world.secret.value })
    }),

    http.get("https://openrouter.ai/api/v1/key", ({ request }) => {
      world.calls.push("openrouter:key")
      const key =
        request.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
      if (!(key in world.openRouterKeys))
        return HttpResponse.json({ error: { code: 401 } }, { status: 401 })
      return HttpResponse.json({
        data: {
          label: "k",
          limit: 20,
          limit_remaining: world.openRouterKeys[key],
        },
      })
    }),
  ]
}

/** The `@ctxpipe/aws-cdk` of the app folder: a release with `deploymentNeeds`. */
const FAKE_CONSTRUCT = `
exports.deploymentNeeds = (props, target) => ({
  size: props.size,
  models: {
    provider: "bedrock",
    region: target.region,
    fast: "openai.gpt-oss-120b-1:0",
    medium: "openai.gpt-oss-120b-1:0",
    high: "openai.gpt-oss-120b-1:0",
    embedding: "us.cohere.embed-v4:0",
    vision: "us.amazon.nova-2-lite-v1:0",
    knowledgeEmbedding: "us.cohere.embed-v4:0",
    bedrockModelIds: ["openai.gpt-oss-120b-1:0", "us.cohere.embed-v4:0", "us.amazon.nova-2-lite-v1:0"],
  },
  decisionModel: { provider: props.decisionModel.provider },
  auroraPostgresVersion: "16.13",
  cdkBootstrapVersion: 6,
  quotas: [
    { serviceCode: "fargate", quotaCode: "L-3032A538", name: "Fargate On-Demand vCPU resource count", need: 12 },
    { serviceCode: "ec2", quotaCode: "L-1216C47A", name: "Running On-Demand Standard instances", need: 4 },
    { serviceCode: "vpc", quotaCode: "L-F678F1CE", name: "VPCs per Region", need: 1 },
    { serviceCode: "ec2", quotaCode: "L-0263D0A3", name: "EC2-VPC Elastic IPs", need: 1 },
  ],
  ses: { senderDomain: sender(props), senderAddress: "ctxpipe-noreply@" + sender(props) },
  monthlyCostUsd: { total: 286 },
})
const sender = (props) =>
  props.email?.domain ?? props.customDomain.hostedZone?.zoneName ?? props.customDomain.domainName
`

/** Writes the app folder of `ctxpipe aws init`, with the fake construct installed. */
export function writeApp(dir: string, config: Record<string, string> = {}) {
  mkdirSync(join(dir, "node_modules/@ctxpipe/aws-cdk"), { recursive: true })
  writeFileSync(
    join(dir, "ctxpipe.aws.json"),
    JSON.stringify({
      stackName: "Ctxpipe",
      region: REGION,
      domain: DOMAIN,
      adminEmail: "admin@person.test",
      size: "small",
      hostedZoneId: ZONE_ID,
      hostedZoneName: ZONE_NAME,
      ...config,
    }),
  )
  writeFileSync(join(dir, "package.json"), '{"name":"app","private":true}')
  writeFileSync(
    join(dir, "node_modules/@ctxpipe/aws-cdk/package.json"),
    '{"name":"@ctxpipe/aws-cdk","version":"4.0.0","main":"index.js"}',
  )
  writeFileSync(
    join(dir, "node_modules/@ctxpipe/aws-cdk/index.js"),
    FAKE_CONSTRUCT,
  )
}
