// A fake AWS account for the doctor and deploy tests: msw handlers for each AWS API,
// and each public DNS lookup that doctor makes, driven by one state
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
export const VPC_ID = "vpc-0b1e"
export const CERT_ARN = `arn:aws:acm:us-east-1:111122223333:certificate/0f0f0f0f-1111-2222-3333-444455556666`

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
  /** Each AWS operation, and each public DNS lookup. */
  calls: string[]
  /** The access key id that signed each Route 53 zone list. */
  zoneListKeys: string[]
  vpcs: FakeVpc[]
  /** The zones that offer the instances of the agent tasks. */
  agentZones: string[]
  /** The most subnets in one answer of DescribeSubnets. */
  subnetPage: number
  /** The network interfaces of each VPC. */
  interfaces: FakeInterface[]
  certificates: FakeCertificate[]
}

export interface FakeVpc {
  id: string
  cidr: string
  secondaryCidrs?: string[]
  isDefault?: boolean
  subnets: {
    id: string
    zone: string
    cidr: string
    free: number
    /** The stack that made the subnet (its tag aws:cloudformation:stack-name). */
    stack?: string
  }[]
  /** Each route table: its default route (`igw-…`, `nat-…`, or none), and its subnets. */
  routeTables: {
    id: string
    main?: boolean
    defaultRoute?: string
    blackhole?: boolean
    subnets: string[]
  }[]
  /** The names of the private hosted zones of the VPC. */
  privateZones: {
    name: string
    /** The Cloud Map namespace that the zone is of, as `LinkedService` names it. */
    namespace?: string
  }[]
}

export interface FakeInterface {
  id: string
  subnet: string
  description: string
  /** The security group of the interface. */
  group: string
  /** The stack that made the security group (its tag aws:cloudformation:stack-name). */
  stack?: string
}

export interface FakeCertificate {
  arn: string
  domain: string
  names?: string[]
  status: "ISSUED" | "PENDING_VALIDATION" | "EXPIRED"
  /** Default RSA_2048. */
  keyType?: string
  tags?: { Key: string; Value: string }[]
}

/** A VPC of the user that can hold the stack: public and private subnets in two zones. */
export function userVpc(): FakeVpc {
  return {
    id: VPC_ID,
    cidr: "10.20.0.0/16",
    subnets: [
      { id: "subnet-0a1", zone: "us-east-1a", cidr: "10.20.0.0/24", free: 250 },
      { id: "subnet-0b1", zone: "us-east-1b", cidr: "10.20.1.0/24", free: 250 },
      {
        id: "subnet-0a2",
        zone: "us-east-1a",
        cidr: "10.20.16.0/20",
        free: 4000,
      },
      {
        id: "subnet-0b2",
        zone: "us-east-1b",
        cidr: "10.20.32.0/20",
        free: 4000,
      },
      { id: "subnet-0c3", zone: "us-east-1c", cidr: "10.20.2.0/25", free: 100 },
    ],
    routeTables: [
      { id: "rtb-0a0a", main: true, subnets: [] },
      {
        id: "rtb-0b0b",
        defaultRoute: "igw-0a",
        subnets: ["subnet-0a1", "subnet-0b1"],
      },
      {
        id: "rtb-0c0c",
        defaultRoute: "nat-0a",
        subnets: ["subnet-0a2", "subnet-0b2"],
      },
    ],
    privateZones: [],
  }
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
    calls: [],
    zoneListKeys: [],
    subnetPage: 1000,
    agentZones: [
      "us-east-1d",
      "us-east-1b",
      "us-east-1f",
      "us-east-1c",
      "us-east-1a",
    ],
    vpcs: [
      {
        id: "vpc-0default",
        cidr: "172.31.0.0/16",
        isDefault: true,
        subnets: [],
        routeTables: [],
        privateZones: [],
      },
    ],
    interfaces: [],
    certificates: [],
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
        const privateZone = world.vpcs
          .flatMap((vpc) => vpc.privateZones)
          .find((_, index) => params.id === `ZPRIV${index}`)
        if (privateZone)
          return xml(
            `<GetHostedZoneResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><HostedZone><Id>/hostedzone/${String(params.id)}</Id><Name>${privateZone.name}.</Name><CallerReference>x</CallerReference><Config><PrivateZone>true</PrivateZone></Config>${privateZone.namespace ? `<LinkedService><ServicePrincipal>servicediscovery.amazonaws.com</ServicePrincipal><Description>arn:aws:servicediscovery:us-east-1:111122223333:namespace/${privateZone.namespace}</Description></LinkedService>` : ""}</HostedZone></GetHostedZoneResponse>`,
          )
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

    http.get(
      "https://route53.amazonaws.com/2013-04-01/hostedzonesbyvpc",
      ({ request }) => {
        world.calls.push("route53:ListHostedZonesByVPC")
        const vpcId = new URL(request.url).searchParams.get("vpcid")
        const vpc = world.vpcs.find((candidate) => candidate.id === vpcId)
        return xml(
          `<ListHostedZonesByVPCResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><HostedZoneSummaries>${(vpc?.privateZones ?? []).map(({ name }, index) => `<HostedZoneSummary><HostedZoneId>ZPRIV${index}</HostedZoneId><Name>${name}.</Name><Owner><OwningService>servicediscovery.amazonaws.com</OwningService></Owner></HostedZoneSummary>`).join("")}</HostedZoneSummaries><MaxItems>100</MaxItems></ListHostedZonesByVPCResponse>`,
        )
      },
    ),

    http.post(`${host("ec2")}/`, async ({ request }) => {
      const params = new URLSearchParams(await request.text())
      const action = params.get("Action")
      world.calls.push(`ec2:${action}`)
      const ec2Xml = (body: string) =>
        xml(
          `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>1</requestId>${body}</${action}Response>`,
        )
      const filter = (name: string): string[] => {
        for (let n = 1; params.has(`Filter.${n}.Name`); n++) {
          if (params.get(`Filter.${n}.Name`) !== name) continue
          const values: string[] = []
          for (let i = 1; params.has(`Filter.${n}.Value.${i}`); i++)
            values.push(params.get(`Filter.${n}.Value.${i}`) ?? "")
          return values
        }
        return []
      }
      if (action === "DescribeNetworkInterfaces")
        return ec2Xml(
          `<networkInterfaceSet>${world.interfaces
            .filter((i) => filter("subnet-id").includes(i.subnet))
            .map(
              (i) =>
                `<item><networkInterfaceId>${i.id}</networkInterfaceId><subnetId>${i.subnet}</subnetId><description>${i.description}</description><interfaceType>interface</interfaceType><groupSet><item><groupId>${i.group}</groupId><groupName>${i.group}</groupName></item></groupSet></item>`,
            )
            .join("")}</networkInterfaceSet>`,
        )
      if (action === "DescribeSecurityGroups") {
        const stacks = filter("tag:aws:cloudformation:stack-name")
        const groups = world.interfaces.filter(
          (i) =>
            filter("group-id").includes(i.group) &&
            i.stack !== undefined &&
            stacks.includes(i.stack),
        )
        return ec2Xml(
          `<securityGroupInfo>${[...new Set(groups.map((i) => i.group))]
            .map(
              (group) =>
                `<item><groupId>${group}</groupId><groupName>${group}</groupName></item>`,
            )
            .join("")}</securityGroupInfo>`,
        )
      }
      // The two zone answers have the form and the values of the answers of
      // us-east-1, read on 2026-12-22. A test changes `agentZones`.
      if (action === "DescribeAvailabilityZones")
        return ec2Xml(
          `<availabilityZoneInfo>${["a", "b", "c", "d", "e", "f"].map((zone) => `<item><zoneName>us-east-1${zone}</zoneName><zoneState>available</zoneState><zoneType>availability-zone</zoneType></item>`).join("")}</availabilityZoneInfo>`,
        )
      if (action === "DescribeInstanceTypeOfferings")
        return ec2Xml(
          `<instanceTypeOfferingSet>${world.agentZones.map((zone) => `<item><instanceType>${filter("instance-type")[0]}</instanceType><locationType>availability-zone</locationType><location>${zone}</location></item>`).join("")}</instanceTypeOfferingSet>`,
        )
      if (action === "DescribeVpcs") {
        const wanted = params.get("VpcId.1")
        const vpcs = wanted
          ? world.vpcs.filter((vpc) => vpc.id === wanted)
          : world.vpcs
        if (wanted && vpcs.length === 0)
          return xml(
            `<Response><Errors><Error><Code>InvalidVpcID.NotFound</Code><Message>The vpc ID '${wanted}' does not exist</Message></Error></Errors><RequestID>1</RequestID></Response>`,
            400,
          )
        return ec2Xml(
          `<vpcSet>${vpcs.map((vpc) => `<item><vpcId>${vpc.id}</vpcId><cidrBlock>${vpc.cidr}</cidrBlock><cidrBlockAssociationSet>${[vpc.cidr, ...(vpc.secondaryCidrs ?? [])].map((cidr) => `<item><cidrBlock>${cidr}</cidrBlock><cidrBlockState><state>associated</state></cidrBlockState></item>`).join("")}</cidrBlockAssociationSet><isDefault>${!!vpc.isDefault}</isDefault></item>`).join("")}</vpcSet>`,
        )
      }
      const vpc = world.vpcs.find(
        (candidate) => candidate.id === params.get("Filter.1.Value.1"),
      )
      if (action === "DescribeSubnets") {
        // As EC2: a page has `subnetPage` subnets at most.
        const start = Number(params.get("NextToken") ?? 0)
        const end = start + world.subnetPage
        const more = end < (vpc?.subnets.length ?? 0)
        return ec2Xml(
          `<subnetSet>${(vpc?.subnets ?? [])
            .slice(start, end)
            .map(
              (subnet) =>
                `<item><subnetId>${subnet.id}</subnetId><vpcId>${vpc?.id}</vpcId><availabilityZone>${subnet.zone}</availabilityZone><cidrBlock>${subnet.cidr}</cidrBlock><availableIpAddressCount>${subnet.free}</availableIpAddressCount>${subnet.stack ? `<tagSet><item><key>aws:cloudformation:stack-name</key><value>${subnet.stack}</value></item></tagSet>` : ""}</item>`,
            )
            .join(
              "",
            )}</subnetSet>${more ? `<nextToken>${end}</nextToken>` : ""}`,
        )
      }
      return ec2Xml(
        `<routeTableSet>${(vpc?.routeTables ?? [])
          .map(
            (table) =>
              `<item><routeTableId>${table.id}</routeTableId><vpcId>${vpc?.id}</vpcId><routeSet><item><destinationCidrBlock>${vpc?.cidr}</destinationCidrBlock><gatewayId>local</gatewayId><state>active</state></item>${
                table.defaultRoute
                  ? `<item><destinationCidrBlock>0.0.0.0/0</destinationCidrBlock><${table.defaultRoute.startsWith("igw-") ? "gatewayId" : "natGatewayId"}>${table.defaultRoute}</${table.defaultRoute.startsWith("igw-") ? "gatewayId" : "natGatewayId"}><state>${table.blackhole ? "blackhole" : "active"}</state></item>`
                  : ""
              }</routeSet><associationSet>${table.main ? `<item><routeTableAssociationId>rtbassoc-main</routeTableAssociationId><routeTableId>${table.id}</routeTableId><main>true</main></item>` : ""}${table.subnets.map((subnet) => `<item><routeTableAssociationId>rtbassoc-${subnet}</routeTableAssociationId><routeTableId>${table.id}</routeTableId><subnetId>${subnet}</subnetId><main>false</main></item>`).join("")}</associationSet></item>`,
          )
          .join("")}</routeTableSet>`,
      )
    }),

    http.post(`${host("acm")}/`, async ({ request }) => {
      const operation = target(request)
      world.calls.push(`acm:${operation}`)
      const body = (await request.json()) as {
        CertificateArn?: string
        CertificateStatuses?: string[]
        Includes?: { keyTypes?: string[] }
      }
      const names = (certificate: FakeCertificate) =>
        certificate.names ?? [certificate.domain]
      if (operation === "ListCertificates")
        return json({
          CertificateSummaryList: world.certificates
            .filter((c) => body.CertificateStatuses?.includes(c.status) ?? true)
            // As ACM: with no Includes, only RSA_1024 and RSA_2048 keys.
            .filter((c) =>
              (body.Includes?.keyTypes ?? ["RSA_1024", "RSA_2048"]).includes(
                c.keyType ?? "RSA_2048",
              ),
            )
            .map((c) => ({
              CertificateArn: c.arn,
              DomainName: c.domain,
              SubjectAlternativeNameSummaries: names(c),
              HasAdditionalSubjectAlternativeNames: false,
              Status: c.status,
            })),
        })
      const certificate = world.certificates.find(
        (c) => c.arn === body.CertificateArn,
      )
      if (!certificate)
        return jsonError(
          {
            status: 400,
            type: "ResourceNotFoundException",
            message: `Could not find certificate ${body.CertificateArn}.`,
          },
          "application/x-amz-json-1.1",
        )
      return json({
        Certificate: {
          CertificateArn: certificate.arn,
          DomainName: certificate.domain,
          SubjectAlternativeNames: names(certificate),
          Status: certificate.status,
          DomainValidationOptions: [
            {
              DomainName: certificate.domain,
              ValidationStatus:
                certificate.status === "ISSUED"
                  ? "SUCCESS"
                  : "PENDING_VALIDATION",
              ResourceRecord: {
                Name: `_0a1b2c.${certificate.domain}.`,
                Type: "CNAME",
                Value: "_9f8e7d.abcdefgh.acm-validations.aws.",
              },
            },
          ],
        },
      })
    }),
  ]
}

/** The `@ctxpipe/aws-cdk` of the app folder: a release with `deploymentNeeds`. */
const FAKE_CONSTRUCT = `
exports.deploymentNeeds = (props, target) => {
  // As 4.0.0: a VPC of the customer needs the selected private subnets, each with its IPv4 CIDR.
  const privateSubnets = props.network && props.network.privateSubnets
  if (props.network && !(privateSubnets && privateSubnets.subnets.every((s) => s.ipv4CidrBlock)))
    throw new Error("network.privateSubnets: select the subnets of the stack")
  return needs(props, target)
}
const needs = (props, target) => ({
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
  auroraPostgresVersion: "16.13",
  cdkBootstrapVersion: 6,
  quotas: [
    { serviceCode: "fargate", quotaCode: "L-3032A538", name: "Fargate On-Demand vCPU resource count", need: 12 },
    { serviceCode: "ec2", quotaCode: "L-1216C47A", name: "Running On-Demand Standard instances", need: 4 },
    // As 4.0.0: only a new VPC needs a VPC and the Elastic IP of its NAT gateway.
    ...(props.network
      ? []
      : [
          { serviceCode: "vpc", quotaCode: "L-F678F1CE", name: "VPCs per Region", need: 1 },
          { serviceCode: "ec2", quotaCode: "L-0263D0A3", name: "EC2-VPC Elastic IPs", need: 1 },
        ]),
  ],
  ses: { senderDomain: sender(props), senderAddress: "ctxpipe-noreply@" + sender(props) },
  monthlyCostUsd: { total: 286 },
  dns: {
    hostedZone: props.customDomain.hostedZone ? props.customDomain.hostedZone.zoneName : undefined,
    createsCertificate: !props.customDomain.certificate,
  },
})
const sender = (props) =>
  props.email?.domain ?? props.customDomain.hostedZone?.zoneName ?? props.customDomain.domainName
`

/** Writes the app folder of `ctxpipe aws init`, with the fake construct installed. */
export function writeApp(dir: string, config: Record<string, unknown> = {}) {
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
      decisionModel: {
        provider: "openrouter",
      },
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
