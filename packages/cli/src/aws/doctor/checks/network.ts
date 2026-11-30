// `network.vpc`: the VPC of `--vpc-id` can hold the stack (ADR-076 decision
// 2.2). `init` reads the same VPC to write its subnets into ctxpipe.aws.json.

import {
  DescribeRouteTablesCommand,
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  EC2Client,
  type RouteTable,
} from "@aws-sdk/client-ec2"
import {
  ListHostedZonesByVPCCommand,
  Route53Client,
  type VPCRegion,
} from "@aws-sdk/client-route-53"
import type { fromNodeProviderChain } from "@aws-sdk/credential-providers"

import type { AppNetwork, AppSubnet } from "../../app-config.js"
import type { CheckResult } from "../../result.js"
import {
  type DoctorContext,
  errorName,
  errorText,
  isAccessDenied,
} from "../context.js"

/** The AWS SDK config of the run: a region and the credentials. */
interface AwsConfig {
  region: string
  credentials: ReturnType<typeof fromNodeProviderChain>
}

/**
 * AWS needs 8 free addresses in each subnet of a load balancer. The tasks
 * of a rolling deploy, the hosts, Aurora and the EFS mount targets of the
 * large size use fewer than 32 addresses.
 */
const freePublic = 8
const freePrivate = 32

/** The Cloud Map namespace of the stack; one stack fits in a VPC. */
const namespaceName = "ctxpipe.local"

interface ReadSubnet extends AppSubnet {
  free: number
}

/** The subnets of a VPC by their default route. */
interface ReadNetwork {
  vpcId: string
  vpcCidr: string
  public: ReadSubnet[]
  private: ReadSubnet[]
}

/** The route table of a subnet: its own association, else the main table of the VPC. */
function routeTableOf(
  subnetId: string,
  tables: RouteTable[],
): RouteTable | undefined {
  return (
    tables.find((table) =>
      table.Associations?.some((a) => a.SubnetId === subnetId),
    ) ?? tables.find((table) => table.Associations?.some((a) => a.Main))
  )
}

/** `public` for a default route to an internet gateway, `private` for another active default route. */
function kindOf(table: RouteTable | undefined): "public" | "private" | "none" {
  const route = table?.Routes?.find(
    (r) => r.DestinationCidrBlock === "0.0.0.0/0" && r.State !== "blackhole",
  )
  if (!route) return "none"
  return route.GatewayId?.startsWith("igw-") ? "public" : "private"
}

/**
 * Reads the VPC, its subnets and their routes. Gives undefined when the
 * region has no VPC with the id.
 */
async function readNetwork(
  aws: AwsConfig,
  vpcId: string,
): Promise<ReadNetwork | undefined> {
  const ec2 = new EC2Client(aws)
  const filter = [{ Name: "vpc-id", Values: [vpcId] }]
  let cidr: string | undefined
  try {
    const { Vpcs = [] } = await ec2.send(
      new DescribeVpcsCommand({ VpcIds: [vpcId] }),
    )
    cidr = Vpcs[0]?.CidrBlock
  } catch (error) {
    if (errorName(error) === "InvalidVpcID.NotFound") return undefined
    throw error
  }
  if (!cidr) return undefined
  const [{ Subnets = [] }, { RouteTables = [] }] = await Promise.all([
    ec2.send(new DescribeSubnetsCommand({ Filters: filter })),
    ec2.send(new DescribeRouteTablesCommand({ Filters: filter })),
  ])
  const network: ReadNetwork = {
    vpcId,
    vpcCidr: cidr,
    public: [],
    private: [],
  }
  for (const subnet of Subnets) {
    const table = routeTableOf(subnet.SubnetId ?? "", RouteTables)
    const kind = kindOf(table)
    if (kind === "none" || !subnet.SubnetId || !table?.RouteTableId) continue
    network[kind].push({
      id: subnet.SubnetId,
      availabilityZone: subnet.AvailabilityZone ?? "",
      routeTableId: table.RouteTableId,
      free: subnet.AvailableIpAddressCount ?? 0,
    })
  }
  const byId = (a: ReadSubnet, b: ReadSubnet) => a.id.localeCompare(b.id)
  network.public.sort(byId)
  network.private.sort(byId)
  return network
}

/** The problems of a network for the stack; empty when it can hold it. */
function problemsOf(
  network: Pick<ReadNetwork, "public" | "private">,
): string[] {
  const zones = (subnets: ReadSubnet[]) =>
    new Set(subnets.map((s) => s.availabilityZone)).size
  const problems: string[] = []
  if (zones(network.public) < 2)
    problems.push(
      "public subnets (a route 0.0.0.0/0 to an internet gateway) in two Availability Zones or more",
    )
  if (zones(network.private) < 2)
    problems.push(
      "private subnets with an egress route (0.0.0.0/0 to a NAT gateway or a transit gateway) in two Availability Zones or more",
    )
  for (const subnet of network.public.filter((s) => s.free < freePublic))
    problems.push(
      `${freePublic} free addresses in the public subnet ${subnet.id} (it has ${subnet.free})`,
    )
  const free = network.private.reduce((sum, s) => sum + s.free, 0)
  if (free < freePrivate)
    problems.push(
      `${freePrivate} free addresses in the private subnets (they have ${free})`,
    )
  return problems
}

/** What `init` writes for `--vpc-id`, or the check that tells why it cannot. */
export async function networkOfVpc(
  aws: AwsConfig,
  vpcId: string,
): Promise<{ check: CheckResult; network?: AppNetwork }> {
  const read = await readNetwork(aws, vpcId)
  if (!read) return { check: noVpc(vpcId, aws.region) }
  const problems = problemsOf(read)
  if (problems.length > 0) return { check: missing(vpcId, problems) }
  const strip = ({ free: _, ...subnet }: ReadSubnet): AppSubnet => subnet
  return {
    check: {
      id: "network.vpc",
      status: "pass",
      detail: `The VPC ${vpcId} has ${read.public.length} public and ${read.private.length} private subnets.`,
    },
    network: {
      vpcId,
      vpcCidr: read.vpcCidr,
      publicSubnets: read.public.map(strip),
      privateSubnets: read.private.map(strip),
    },
  }
}

function noVpc(vpcId: string, region: string): CheckResult {
  return {
    id: "network.vpc",
    status: "fail",
    detail: `The region ${region} has no VPC ${vpcId}.`,
    fix: {
      say: `Give the id of a VPC in ${region}, or no --vpc-id for a new VPC.`,
    },
  }
}

function missing(vpcId: string, problems: string[]): CheckResult {
  return {
    id: "network.vpc",
    status: "fail",
    detail: `The VPC ${vpcId} has not: ${problems.join("; ")}.`,
    fix: {
      say: `The VPC ${vpcId} cannot hold ctxpipe. Ask your network admin for: ${problems.join("; ")}. Or deploy ctxpipe into a new VPC (no --vpc-id).`,
    },
  }
}

/**
 * The VPC of ctxpipe.aws.json (or of `--vpc-id` before init) can hold the
 * stack, and holds no namespace of another ctxpipe stack.
 */
export async function checkNetwork(
  context: DoctorContext,
  vpcId: string,
): Promise<CheckResult> {
  const aws = context.aws()
  const read = await readNetwork(aws, vpcId)
  if (!read) return noVpc(vpcId, aws.region)
  // After init, the subnets of the config, as they are now.
  const fromConfig = context.settings.app?.config.network
  const configured = fromConfig?.vpcId === vpcId ? fromConfig : undefined
  let subnets: Pick<ReadNetwork, "public" | "private"> = read
  if (configured) {
    const now = (kind: "public" | "private", list: AppSubnet[]) =>
      list.map(({ id }) => ({ id, found: read[kind].find((r) => r.id === id) }))
    const listed = [
      ...now("public", configured.publicSubnets),
      ...now("private", configured.privateSubnets),
    ]
    const changed = listed.filter((s) => !s.found).map((s) => s.id)
    if (changed.length > 0)
      return {
        id: "network.vpc",
        status: "fail",
        detail: `The subnets ${changed.join(", ")} of ctxpipe.aws.json are not in the VPC ${vpcId}, or their default route changed.`,
        fix: {
          say: `Run \`ctxpipe aws init --vpc-id ${vpcId}\` again, so that it reads the subnets of the VPC as they are now.`,
        },
      }
    const found = (kind: "public" | "private", list: AppSubnet[]) =>
      now(kind, list).flatMap((s) => (s.found ? [s.found] : []))
    subnets = {
      public: found("public", configured.publicSubnets),
      private: found("private", configured.privateSubnets),
    }
  }
  const problems = problemsOf(subnets)
  if (problems.length > 0) return missing(vpcId, problems)

  const namespaces = await namespacesIn(context, vpcId)
  if (namespaces === undefined)
    return {
      id: "network.vpc",
      status: "warn",
      detail: `The VPC ${vpcId} has the subnets that the stack needs. Not tested: the AWS credentials may not list the private hosted zones of the VPC (route53:ListHostedZonesByVPC), so a second ${namespaceName} namespace is not known.`,
    }
  // An update of the stack finds its own namespace in the VPC.
  const own = (await context.stackResources()).some(
    (r) => r.ResourceType === "AWS::ServiceDiscovery::PrivateDnsNamespace",
  )
  if (namespaces > (own ? 1 : 0))
    return {
      id: "network.vpc",
      status: "fail",
      detail: `The VPC ${vpcId} has a ${namespaceName} namespace of another stack already.`,
      fix: {
        say: `Only one ctxpipe stack fits in a VPC. Deploy into another VPC, or into a new VPC (no --vpc-id).`,
      },
    }
  return {
    id: "network.vpc",
    status: "pass",
    detail: `The VPC ${vpcId} has public and private subnets in two Availability Zones or more, free addresses, and no other ${namespaceName} namespace.`,
  }
}

/** The count of `ctxpipe.local` private zones of the VPC, or undefined when the caller may not list them. */
async function namespacesIn(
  context: DoctorContext,
  vpcId: string,
): Promise<number | undefined> {
  try {
    const { HostedZoneSummaries = [] } = await new Route53Client(
      context.aws("us-east-1"),
    ).send(
      new ListHostedZonesByVPCCommand({
        VPCId: vpcId,
        VPCRegion: context.settings.region as VPCRegion,
      }),
    )
    return HostedZoneSummaries.filter(
      (zone) => zone.Name?.replace(/\.$/, "") === namespaceName,
    ).length
  } catch (error) {
    if (isAccessDenied(error)) return undefined
    throw new Error(`route53:ListHostedZonesByVPC failed: ${errorText(error)}`)
  }
}

/**
 * Before init with no `--vpc-id`: the VPCs of the region other than the
 * default VPC. When there are some, the agent may ask question 8.
 */
export async function otherVpcs(context: DoctorContext): Promise<string[]> {
  const { Vpcs = [] } = await new EC2Client(context.aws()).send(
    new DescribeVpcsCommand({}),
  )
  return Vpcs.filter((vpc) => !vpc.IsDefault && vpc.VpcId).map(
    (vpc) => vpc.VpcId as string,
  )
}
