// `network.vpc`: the VPC of `--vpc-id` can hold the stack (ADR-076 decision
// 2.2). `init` reads the same VPC to write its subnets into ctxpipe.aws.json.

import {
  DescribeAvailabilityZonesCommand,
  DescribeInstanceTypeOfferingsCommand,
  DescribeNetworkInterfacesCommand,
  DescribeRouteTablesCommand,
  DescribeSecurityGroupsCommand,
  DescribeVpcsCommand,
  EC2Client,
  paginateDescribeSubnets,
  type RouteTable,
  type Subnet,
} from "@aws-sdk/client-ec2"
import {
  GetHostedZoneCommand,
  ListHostedZonesByVPCCommand,
  Route53Client,
  type VPCRegion,
} from "@aws-sdk/client-route-53"

import type { AppNetwork, AppSubnet } from "../../app-config.js"
import { allowedQuestions, type CheckResult } from "../../result.js"
import {
  type AwsConfig,
  type DoctorContext,
  errorName,
  errorText,
  isAccessDenied,
} from "../context.js"

/**
 * AWS needs 8 free addresses in each subnet of a load balancer. The tasks
 * of a rolling deploy, the hosts, Aurora and the EFS mount targets of the
 * large size use fewer than 32 addresses. ECS can put each of them in the
 * same private subnet, so each private subnet needs 32.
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
  vpcCidr: string
  /** The primary IPv4 CIDR of the VPC, then its secondary ones. */
  vpcCidrs: string[]
  public: ReadSubnet[]
  /** Without the subnets that the stack made. */
  private: ReadSubnet[]
  /** Each subnet of the VPC, with any route, and the stack that made it. */
  subnets: { cidr: string; availabilityZone: string; stack?: string }[]
}

/** The first address of an IPv4 CIDR and the one after its last, as numbers. */
function range(cidr: string): [number, number] {
  const [address = "", prefix] = cidr.split("/")
  const start = address
    .split(".")
    .reduce((sum, octet) => sum * 256 + Number(octet), 0)
  return [start, start + 2 ** (32 - Number(prefix))]
}

function overlaps(a: string, b: string): boolean {
  const [from, to] = range(a)
  const [start, end] = range(b)
  return start < to && end > from
}

/**
 * True for a range that the construct takes in this VPC: an aligned private
 * range of it, from /16 to /26.
 */
function isAgentRange({ vpcCidrs }: ReadNetwork, cidr: string): boolean {
  const [start, end] = range(cidr)
  const size = end - start
  const within = (outer: string) => {
    const [from, to] = range(outer)
    return start >= from && end <= to
  }
  return (
    size >= 2 ** 6 &&
    size <= 2 ** 16 &&
    start % size === 0 &&
    vpcCidrs.some(within) &&
    // Agent Vault refuses its own address only in these ranges.
    ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"].some(
      within,
    )
  )
}

/**
 * True when the stack can have the subnets of the agent sandboxes and of Agent
 * Vault in `cidr`: they are there now, as the two halves of it, or it is free.
 */
function canHoldAgents(
  network: ReadNetwork,
  cidr: string,
  stackName: string,
): boolean {
  const [start, end] = range(cidr)
  const half = (end - start) / 2
  return (
    isAgentRange(network, cidr) &&
    network.subnets.every((subnet) => {
      if (!overlaps(subnet.cidr, cidr)) return true
      const [from, to] = range(subnet.cidr)
      return (
        subnet.stack === stackName &&
        to - from === half &&
        (from === start || to === end)
      )
    })
  )
}

/** The CIDR of `size` addresses from `start`, as `range` gives them. */
function cidrOf(start: number, size: number): string {
  const octets = [24, 16, 8, 0].map((b) => Math.floor(start / 2 ** b) % 256)
  return `${octets.join(".")}/${32 - Math.log2(size)}`
}

/** The last free /26 of a CIDR of the VPC that the construct takes, if there is one. */
function freeRange(network: ReadNetwork): string | undefined {
  const size = 64
  for (const vpcCidr of network.vpcCidrs) {
    const [first, end] = range(vpcCidr)
    for (let start = end - size; start >= first; start -= size) {
      const cidr = cidrOf(start, size)
      if (
        isAgentRange(network, cidr) &&
        !network.subnets.some((subnet) => overlaps(subnet.cidr, cidr))
      )
        return cidr
    }
  }
  return undefined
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

async function subnetsOf(ec2: EC2Client, vpcId: string): Promise<Subnet[]> {
  const subnets: Subnet[] = []
  for await (const page of paginateDescribeSubnets(
    { client: ec2 },
    { Filters: [{ Name: "vpc-id", Values: [vpcId] }] },
  ))
    subnets.push(...(page.Subnets ?? []))
  return subnets
}

/**
 * Reads the VPC, its subnets and their routes. Gives undefined when the
 * region has no VPC with the id.
 */
async function readNetwork(
  aws: AwsConfig,
  vpcId: string,
  stackName: string,
): Promise<ReadNetwork | undefined> {
  const ec2 = new EC2Client(aws)
  let cidr: string | undefined
  let associated: string[] = []
  try {
    const { Vpcs = [] } = await ec2.send(
      new DescribeVpcsCommand({ VpcIds: [vpcId] }),
    )
    cidr = Vpcs[0]?.CidrBlock
    associated = (Vpcs[0]?.CidrBlockAssociationSet ?? []).flatMap((a) =>
      a.CidrBlock && a.CidrBlockState?.State === "associated"
        ? [a.CidrBlock]
        : [],
    )
  } catch (error) {
    if (errorName(error) === "InvalidVpcID.NotFound") return undefined
    throw error
  }
  if (!cidr) return undefined
  const [subnets, { RouteTables = [] }] = await Promise.all([
    subnetsOf(ec2, vpcId),
    ec2.send(
      new DescribeRouteTablesCommand({
        Filters: [{ Name: "vpc-id", Values: [vpcId] }],
      }),
    ),
  ])
  const network: ReadNetwork = {
    vpcCidr: cidr,
    vpcCidrs: [...new Set([cidr, ...associated])],
    public: [],
    private: [],
    subnets: subnets.flatMap(({ AvailabilityZone, CidrBlock, Tags }) =>
      CidrBlock
        ? [
            {
              cidr: CidrBlock,
              availabilityZone: AvailabilityZone ?? "",
              stack: Tags?.find(
                (tag) => tag.Key === "aws:cloudformation:stack-name",
              )?.Value,
            },
          ]
        : [],
    ),
  }
  for (const subnet of subnets) {
    const table = routeTableOf(subnet.SubnetId ?? "", RouteTables)
    const kind = kindOf(table)
    if (kind === "none" || !subnet.SubnetId || !table?.RouteTableId) continue
    network[kind].push({
      id: subnet.SubnetId,
      availabilityZone: subnet.AvailabilityZone ?? "",
      routeTableId: table.RouteTableId,
      cidr: subnet.CidrBlock ?? "",
      free: subnet.AvailableIpAddressCount ?? 0,
    })
  }
  const byId = (a: ReadSubnet, b: ReadSubnet) => a.id.localeCompare(b.id)
  // After a deploy, the subnet of Agent Vault is a private subnet too. Agent
  // Vault must not dial its own address, so nobody can select it.
  const own = network.subnets.filter(({ stack }) => stack === stackName)
  network.private = network.private.filter(
    (subnet) => !own.some(({ cidr }) => cidr === subnet.cidr),
  )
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
  for (const subnet of network.private.filter((s) => s.free < freePrivate))
    problems.push(
      `${freePrivate} free addresses in the private subnet ${subnet.id} (it has ${subnet.free})`,
    )
  return problems
}

/**
 * The network interfaces in the private subnets that are not of the stack:
 * no security group of the interface has the stack in its tag
 * `aws:cloudformation:stack-name`. Agent Vault may connect to
 * the addresses in the private subnets, and only security groups limit it, so
 * they must hold only ctxpipe (the allowed question vpc).
 */
async function foreignInterfaces(
  aws: AwsConfig,
  subnetIds: string[],
  stackName: string,
): Promise<string[]> {
  const ec2 = new EC2Client(aws)
  const { NetworkInterfaces = [] } = await ec2.send(
    new DescribeNetworkInterfacesCommand({
      Filters: [{ Name: "subnet-id", Values: subnetIds }],
    }),
  )
  const groupIds = [
    ...new Set(
      NetworkInterfaces.flatMap((i) => i.Groups ?? []).flatMap(
        (g) => g.GroupId ?? [],
      ),
    ),
  ]
  const own = new Set<string>()
  if (groupIds.length > 0) {
    const { SecurityGroups = [] } = await ec2.send(
      new DescribeSecurityGroupsCommand({
        Filters: [
          { Name: "group-id", Values: groupIds },
          { Name: "tag:aws:cloudformation:stack-name", Values: [stackName] },
        ],
      }),
    )
    for (const group of SecurityGroups)
      if (group.GroupId) own.add(group.GroupId)
  }
  return NetworkInterfaces.filter(
    (i) => !i.Groups?.some((g) => g.GroupId && own.has(g.GroupId)),
  ).map(
    (i) =>
      `${i.NetworkInterfaceId} (${i.Description || i.InterfaceType || "no description"})`,
  )
}

function notOnlyCtxpipe(
  subnetIds: string[],
  foreign: string[],
  stackName: string,
  say: string,
): CheckResult {
  const shown =
    foreign.length > 5
      ? `${foreign.slice(0, 5).join(", ")} and ${foreign.length - 5} more`
      : foreign.join(", ")
  return {
    id: "network.vpc",
    status: "fail",
    detail: `The private subnets ${subnetIds.join(", ")} hold network interfaces that are not of the stack ${stackName}: ${shown}. Agent Vault may connect to the addresses in these subnets, and only security groups limit it, so they must hold only ctxpipe.`,
    fix: { say },
  }
}

/** The allowed question vpc, for the private subnets that only ctxpipe uses. */
const askVpcQuestion = `Ask the person the allowed question vpc: ${allowedQuestions.find((q) => q.id === "vpc")?.question}`

/**
 * What `init` writes for `--vpc-id` and `--private-subnet-ids`, or the check
 * that tells why it cannot. The user selects the private subnets: Agent
 * Vault may connect to the addresses in them, and only security groups limit
 * it.
 */
export async function networkOfVpc(
  aws: AwsConfig,
  vpcId: string,
  privateSubnetIds: string[] | undefined,
  stackName: string,
  /** The network that an earlier init wrote: the stack can be in its range now. */
  written?: AppNetwork,
): Promise<{ check: CheckResult; network?: AppNetwork }> {
  const read = await readNetwork(aws, vpcId, stackName)
  if (!read) return { check: noVpc(vpcId, aws.region) }
  const own = read.subnets.filter(({ stack }) => stack === stackName)
  // The range that a deployed stack uses, else the one of ctxpipe.aws.json: a
  // new range stops the agent sessions, and the file can be changed by hand.
  const ownSizes = own.map(({ cidr }) => range(cidr)[1] - range(cidr)[0])
  const ownCidr = [
    ...(own.length > 0
      ? [
          cidrOf(
            Math.min(...own.map(({ cidr }) => range(cidr)[0])),
            2 * Math.max(...ownSizes),
          ),
        ]
      : []),
    ...(written?.vpcId === vpcId ? [written.agentSubnetCidr] : []),
  ].find((cidr) => canHoldAgents(read, cidr, stackName))
  const candidates = read.private
    .map((s) => `${s.id} (${s.availabilityZone}, ${s.cidr})`)
    .join(", ")
  // The allowed question vpc: the person selects the subnets, not the agent.
  const select = `${askVpcQuestion} Give the answer to --private-subnet-ids.`
  if (!privateSubnetIds)
    return {
      check: {
        id: "network.vpc",
        status: "fail",
        detail: `--vpc-id needs --private-subnet-ids. The private subnets of ${vpcId} with an egress route: ${candidates || "none"}.`,
        fix: { say: select },
      },
    }
  const unknown = privateSubnetIds.filter(
    (id) => !read.private.some((s) => s.id === id),
  )
  if (unknown.length > 0)
    return {
      check: {
        id: "network.vpc",
        status: "fail",
        detail: `${unknown.join(", ")} of --private-subnet-ids: not a private subnet of ${vpcId} with an egress route. The private subnets with one: ${candidates || "none"}.`,
        fix: { say: select },
      },
    }
  const selected = read.private.filter((s) => privateSubnetIds.includes(s.id))
  const problems = problemsOf({ public: read.public, private: selected })
  if (problems.length > 0) return { check: missing(vpcId, problems) }
  const foreign = await foreignInterfaces(aws, privateSubnetIds, stackName)
  if (foreign.length > 0)
    return {
      check: notOnlyCtxpipe(privateSubnetIds, foreign, stackName, select),
    }
  // The construct puts the agent instances, the subnets of the agents and the
  // data volume of the knowledge store in the zone of the first private subnet.
  // So that zone stays when the stack is deployed.
  const first = written?.vpcId === vpcId ? written.privateSubnets[0] : undefined
  const deployedZone = own[0]?.availabilityZone
  const zones = deployedZone ? new Set([deployedZone]) : await agentZones(aws)
  if (!selected.some((s) => zones.has(s.availabilityZone)))
    return {
      check: missing(vpcId, [
        deployedZone
          ? `a private subnet of --private-subnet-ids in ${deployedZone}, the Availability Zone of the data and the agents of the deployed stack ${stackName}`
          : `a private subnet of --private-subnet-ids in an Availability Zone with the instance type ${agentInstanceType} (${[...zones].sort().join(", ") || "no zone of the region has it"})`,
      ]),
    }
  const rank = (s: ReadSubnet) =>
    !zones.has(s.availabilityZone) ? 2 : s.id === first?.id ? 0 : 1
  selected.sort((a, b) => rank(a) - rank(b))
  const agentSubnetCidr = ownCidr ?? freeRange(read)
  if (!agentSubnetCidr)
    return {
      check: missing(vpcId, [
        `a free private /26 range in ${read.vpcCidrs.join(", ")} for the subnets of the agent sandboxes`,
      ]),
    }
  const strip = (s: ReadSubnet): AppSubnet => ({
    id: s.id,
    availabilityZone: s.availabilityZone,
    routeTableId: s.routeTableId,
    cidr: s.cidr,
  })
  return {
    check: {
      id: "network.vpc",
      status: "pass",
      detail: `The VPC ${vpcId} has ${read.public.length} public subnets, and the ${selected.length} private subnets of --private-subnet-ids. The stack makes the subnets of the agent sandboxes in the free range ${agentSubnetCidr}.`,
    },
    network: {
      vpcId,
      vpcCidr: read.vpcCidr,
      publicSubnets: read.public.map(strip),
      privateSubnets: selected.map(strip),
      agentSubnetCidr,
    },
  }
}

/** AGENT_INSTANCE_TYPE of packages/aws-cdk: the instances of the agent tasks. */
const agentInstanceType = "m8g.large"

/** The Availability Zones that offer the instances of the agent tasks. */
async function agentZones(aws: AwsConfig): Promise<Set<string>> {
  const { InstanceTypeOfferings = [] } = await new EC2Client(aws).send(
    new DescribeInstanceTypeOfferingsCommand({
      LocationType: "availability-zone",
      Filters: [{ Name: "instance-type", Values: [agentInstanceType] }],
    }),
  )
  return new Set(InstanceTypeOfferings.flatMap((o) => o.Location ?? []))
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
    detail: `The VPC ${vpcId} does not have: ${problems.join("; ")}.`,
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
  const { stackName } = context.settings
  const read = await readNetwork(aws, vpcId, stackName)
  if (!read) return noVpc(vpcId, aws.region)
  // After init, the subnets of the config, as they are now.
  const fromConfig = context.settings.app?.config.network
  const configured = fromConfig?.vpcId === vpcId ? fromConfig : undefined
  let subnets: Pick<ReadNetwork, "public" | "private"> = read
  if (configured) {
    const now = (kind: "public" | "private") =>
      configured[`${kind}Subnets`].map(({ id, routeTableId }) => ({
        id,
        routeTableId,
        found: read[kind].find((r) => r.id === id),
      }))
    const listed = { public: now("public"), private: now("private") }
    const changed = [...listed.public, ...listed.private]
      .filter((s) => s.found?.routeTableId !== s.routeTableId)
      .map((s) => s.id)
    if (changed.length > 0)
      return {
        id: "network.vpc",
        status: "fail",
        detail: `The subnets ${changed.join(", ")} of ctxpipe.aws.json are not in the VPC ${vpcId}, or their route table or default route changed.`,
        fix: {
          say: `Run \`ctxpipe aws init --vpc-id ${vpcId}\` again, so that it reads the subnets of the VPC as they are now.`,
        },
      }
    // No subnet is missing here, so each one has its `found`.
    subnets = {
      public: listed.public.flatMap((s) => s.found ?? []),
      private: listed.private.flatMap((s) => s.found ?? []),
    }
  }
  const problems = problemsOf(subnets)
  if (problems.length > 0) return missing(vpcId, problems)
  if (configured) {
    if (!canHoldAgents(read, configured.agentSubnetCidr, stackName))
      return {
        id: "network.vpc",
        status: "fail",
        detail: `The range ${configured.agentSubnetCidr} of ctxpipe.aws.json (agentSubnetCidr) is not a free private range of the VPC ${vpcId}.`,
        fix: {
          say: `Run \`ctxpipe aws init --vpc-id ${vpcId}\` again, so that it finds a free range for the agent sandboxes.`,
        },
      }
    const [first] = subnets.private
    const zones = await agentZones(aws)
    if (first && !zones.has(first.availabilityZone))
      return missing(vpcId, [
        `the instance type ${agentInstanceType} in ${first.availabilityZone}, the Availability Zone of the first private subnet of ctxpipe.aws.json, where the agent sandboxes run (it is in ${[...zones].sort().join(", ") || "no zone of the region"})`,
      ])
    // Before init, the person has not selected the private subnets yet.
    const ids = configured.privateSubnets.map((s) => s.id)
    const foreign = await foreignInterfaces(aws, ids, stackName)
    if (foreign.length > 0)
      return notOnlyCtxpipe(
        ids,
        foreign,
        stackName,
        `${askVpcQuestion} Then run \`ctxpipe aws init --vpc-id ${vpcId} --private-subnet-ids <the answer>\` again.`,
      )
  }

  const namespaces = await namespacesIn(context, vpcId)
  if (namespaces === undefined)
    return {
      id: "network.vpc",
      status: "warn",
      detail: `The VPC ${vpcId} has the subnets that the stack needs. Not tested: the AWS credentials may not read the private hosted zones of the VPC (route53:ListHostedZonesByVPC and route53:GetHostedZone), so a second ${namespaceName} namespace is not known.`,
    }
  if (namespaces > 0)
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

/**
 * The count of `ctxpipe.local` private zones of the VPC that are not of the
 * namespace of this stack, or undefined when the caller may not read them.
 * Cloud Map names its namespace in the `LinkedService` of the zone.
 */
async function namespacesIn(
  context: DoctorContext,
  vpcId: string,
): Promise<number | undefined> {
  const route53 = new Route53Client(context.aws("us-east-1"))
  try {
    const { HostedZoneSummaries = [] } = await route53.send(
      new ListHostedZonesByVPCCommand({
        VPCId: vpcId,
        VPCRegion: context.settings.region as VPCRegion,
      }),
    )
    const zones = HostedZoneSummaries.filter(
      (zone) => zone.Name?.replace(/\.$/, "") === namespaceName,
    )
    // An update of the stack finds its own namespace in the VPC.
    const own = (await context.stackResources()).find(
      (r) => r.ResourceType === "AWS::ServiceDiscovery::PrivateDnsNamespace",
    )?.PhysicalResourceId
    if (!own) return zones.length
    // Only the zone that Cloud Map links to the namespace of this stack is
    // its own. Its LinkedService names the namespace ARN, which ends in the
    // namespace id. Each other ctxpipe.local zone in the VPC counts.
    let others = 0
    for (const zone of zones) {
      const { HostedZone } = await route53.send(
        new GetHostedZoneCommand({ Id: zone.HostedZoneId }),
      )
      const linked = HostedZone?.LinkedService?.Description?.split("/").at(-1)
      if (linked !== own) others += 1
    }
    return others
  } catch (error) {
    if (isAccessDenied(error)) return undefined
    throw new Error(
      `Reading the private hosted zones of the VPC failed: ${errorText(error)}`,
    )
  }
}

/**
 * Before init with no `--vpc-id`: the VPCs of the region other than the
 * default VPC. When there are some, the agent may ask the allowed question vpc.
 */
export async function otherVpcs(context: DoctorContext): Promise<string[]> {
  const { Vpcs = [] } = await new EC2Client(context.aws()).send(
    new DescribeVpcsCommand({}),
  )
  return Vpcs.filter((vpc) => !vpc.IsDefault && vpc.VpcId).map(
    (vpc) => vpc.VpcId as string,
  )
}

/**
 * For a new VPC: the CDK puts the first private subnet, which holds the agent
 * instances, in the first available zone of the region. Gives that zone when
 * it does not offer the instances.
 */
export async function newVpcZoneWithoutAgents(
  context: DoctorContext,
): Promise<string | undefined> {
  const aws = context.aws()
  const { AvailabilityZones = [] } = await new EC2Client(aws).send(
    new DescribeAvailabilityZonesCommand({}),
  )
  const first = AvailabilityZones.find((z) => z.State === "available")?.ZoneName
  return first && !(await agentZones(aws)).has(first) ? first : undefined
}
