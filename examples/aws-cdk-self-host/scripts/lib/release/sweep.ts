import {
  type CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation"
import {
  type CloudWatchLogsClient,
  DeleteLogGroupCommand,
  paginateDescribeLogGroups,
} from "@aws-sdk/client-cloudwatch-logs"
import {
  DescribeAddressesCommand,
  type EC2Client,
  type Filter,
  paginateDescribeInstances,
  paginateDescribeNetworkInterfaces,
  paginateDescribeSnapshots,
  paginateDescribeVolumes,
  paginateDescribeVpcs,
} from "@aws-sdk/client-ec2"
import {
  type EFSClient,
  paginateDescribeFileSystems,
} from "@aws-sdk/client-efs"
import {
  type NeptuneClient,
  paginateDescribeDBClusterSnapshots as paginateNeptuneSnapshots,
  paginateDescribeDBClusters as paginateNeptuneClusters,
} from "@aws-sdk/client-neptune"
import {
  type RDSClient,
  paginateDescribeDBClusterSnapshots,
  paginateDescribeDBClusters,
} from "@aws-sdk/client-rds"
import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  type RRType,
  type ResourceRecordSet,
  type Route53Client,
} from "@aws-sdk/client-route-53"
import { HeadBucketCommand, type S3Client } from "@aws-sdk/client-s3"
import {
  type SecretsManagerClient,
  paginateListSecrets,
} from "@aws-sdk/client-secrets-manager"
import {
  GetEmailIdentityCommand,
  type SESv2Client,
} from "@aws-sdk/client-sesv2"

import { errorName } from "../aws"
import { volumeSnapshots } from "../knowledge-store"
import type { StackInventory } from "../stack"

/*
 * The leftover sweep after the teardown. Each deploy of the run tags the
 * stack (`cdk deploy --tags`), and CloudFormation passes the tag to each
 * resource that takes tags. The sweep looks for each resource that can stay
 * and cost money, by the tag and by the ids of the stack's own resources
 * (a snapshot of a delete does not always keep the tag). It returns one line
 * for each resource that is left; an empty list is a clean account.
 */

type SweepClients = {
  cfn: CloudFormationClient
  logs: CloudWatchLogsClient
  ec2: EC2Client
  efs: EFSClient
  rds: RDSClient
  neptune: NeptuneClient
  s3: S3Client
  secrets: SecretsManagerClient
  ses: SESv2Client
  route53: Route53Client
}

type SweepTarget = {
  tag: { key: string; value: string }
  stackName: string
  /** The start of the run (see `runLogGroups`). */
  since: Date
  inventory: StackInventory
  /** The SES identities of the run: the test addresses and the zone's domain. */
  identities: string[]
  /** The hosted zone that the runs share; it stays. */
  zone: { id: string }
  /** The domain of the run in the zone (`<run id>.<zone>`). No record at it or below it may stay. */
  domain: string
}

/** Each item of each page; the sweep reads every page of each listing. */
async function all<P, T>(
  pages: AsyncIterable<P>,
  items: (page: P) => T[] | undefined,
): Promise<T[]> {
  const out: T[] = []
  for await (const page of pages) out.push(...(items(page) ?? []))
  return out
}

export async function sweep(
  clients: SweepClients,
  target: SweepTarget,
): Promise<string[]> {
  const { tag, inventory } = target
  const left: string[] = []
  const tagFilter: Filter = { Name: `tag:${tag.key}`, Values: [tag.value] }

  if (inventory.liveStackId) {
    const stack = (
      await clients.cfn.send(
        new DescribeStacksCommand({ StackName: inventory.liveStackId }),
      )
    ).Stacks?.[0]
    if (stack && stack.StackStatus !== "DELETE_COMPLETE")
      left.push(
        `CloudFormation stack: ${stack.StackName} (${stack.StackStatus})`,
      )
  }

  const ec2 = { client: clients.ec2 }
  for (const instance of await all(
    paginateDescribeInstances(ec2, {
      Filters: [
        tagFilter,
        {
          Name: "instance-state-name",
          Values: ["pending", "running", "stopping", "stopped"],
        },
      ],
    }),
    (page) => page.Reservations?.flatMap((r) => r.Instances ?? []),
  ))
    left.push(`EC2 instance: ${instance.InstanceId} (${instance.State?.Name})`)

  const volumes = new Set<string>()
  for (const filter of [
    tagFilter,
    { Name: "volume-id", Values: inventory.volumeIds },
  ]) {
    if (filter.Values?.length === 0) continue
    try {
      for (const volume of await all(
        paginateDescribeVolumes(ec2, { Filters: [filter] }),
        (page) => page.Volumes,
      ))
        volumes.add(`EBS volume: ${volume.VolumeId} (${volume.State})`)
    } catch (error) {
      // A filter by the id of a deleted volume can fail with NotFound.
      if (errorName(error) !== "InvalidVolume.NotFound") throw error
    }
  }
  // The snapshots that the teardown deletes (by volume and by stack id),
  // and each other snapshot with the tag of the run.
  const snapshots = new Map<string, string>()
  for (const snapshot of [
    ...(await volumeSnapshots(clients.ec2, inventory)),
    ...(await all(
      paginateDescribeSnapshots(ec2, {
        OwnerIds: ["self"],
        Filters: [tagFilter],
      }),
      (page) => page.Snapshots,
    )),
  ])
    if (snapshot.SnapshotId)
      snapshots.set(
        snapshot.SnapshotId,
        `EBS snapshot: ${snapshot.SnapshotId} (${snapshot.State})`,
      )
  left.push(...volumes, ...snapshots.values())

  // DescribeAddresses has no pages.
  for (const address of (
    await clients.ec2.send(
      new DescribeAddressesCommand({ Filters: [tagFilter] }),
    )
  ).Addresses ?? [])
    left.push(`Elastic IP: ${address.PublicIp} (${address.AllocationId})`)

  const vpcs = await all(
    paginateDescribeVpcs(ec2, { Filters: [tagFilter] }),
    (page) => page.Vpcs,
  )
  for (const vpc of vpcs) left.push(`VPC: ${vpc.VpcId}`)
  const vpcIds = [
    ...new Set([...inventory.vpcIds, ...vpcs.flatMap((v) => v.VpcId ?? [])]),
  ]
  if (vpcIds.length > 0)
    for (const eni of await all(
      paginateDescribeNetworkInterfaces(ec2, {
        Filters: [{ Name: "vpc-id", Values: vpcIds }],
      }),
      (page) => page.NetworkInterfaces,
    ))
      left.push(`Network interface: ${eni.NetworkInterfaceId} (${eni.Status})`)

  for (const fs of await all(
    paginateDescribeFileSystems({ client: clients.efs }, {}),
    (page) => page.FileSystems,
  ))
    if (
      (fs.Tags ?? []).some((t) => t.Key === tag.key && t.Value === tag.value) ||
      inventory.efsIds.includes(fs.FileSystemId ?? "")
    )
      left.push(`EFS: ${fs.FileSystemId} (${fs.LifeCycleState})`)

  // Aurora lists the tags of a cluster and a snapshot; Neptune does not.
  const runTagged = (item: object) =>
    "TagList" in item &&
    Array.isArray(item.TagList) &&
    item.TagList.some(
      (t: { Key?: string; Value?: string }) =>
        t.Key === tag.key && t.Value === tag.value,
    )
  const rds = { client: clients.rds }
  const neptune = { client: clients.neptune }
  for (const [label, clusters, snaps, ids] of [
    [
      "Aurora",
      () => all(paginateDescribeDBClusters(rds, {}), (page) => page.DBClusters),
      () =>
        all(
          paginateDescribeDBClusterSnapshots(rds, { SnapshotType: "manual" }),
          (page) => page.DBClusterSnapshots,
        ),
      inventory.rdsClusterIds,
    ],
    [
      "Neptune",
      () =>
        all(paginateNeptuneClusters(neptune, {}), (page) => page.DBClusters),
      () =>
        all(
          paginateNeptuneSnapshots(neptune, { SnapshotType: "manual" }),
          (page) => page.DBClusterSnapshots,
        ),
      inventory.neptuneClusterIds,
    ],
  ] as const) {
    for (const cluster of await clusters())
      if (ids.includes(cluster.DBClusterIdentifier ?? "") || runTagged(cluster))
        left.push(
          `${label} cluster: ${cluster.DBClusterIdentifier} (${cluster.Status})`,
        )
    for (const snapshot of await snaps())
      if (
        ids.includes(snapshot.DBClusterIdentifier ?? "") ||
        runTagged(snapshot)
      )
        left.push(`${label} snapshot: ${snapshot.DBClusterSnapshotIdentifier}`)
  }

  for (const bucket of inventory.bucketNames) {
    try {
      await clients.s3.send(new HeadBucketCommand({ Bucket: bucket }))
      left.push(`S3 bucket: ${bucket}`)
    } catch (error) {
      if (
        errorName(error) !== "NotFound" &&
        errorName(error) !== "NoSuchBucket"
      )
        throw error
    }
  }

  for (const secret of await all(
    paginateListSecrets(
      { client: clients.secrets },
      {
        IncludePlannedDeletion: true,
        Filters: [
          { Key: "tag-key", Values: [tag.key] },
          { Key: "tag-value", Values: [tag.value] },
        ],
      },
    ),
    (page) => page.SecretList,
  ))
    left.push(`Secret: ${secret.Name}`)

  for (const identity of target.identities) {
    try {
      await clients.ses.send(
        new GetEmailIdentityCommand({ EmailIdentity: identity }),
      )
      left.push(`SES identity: ${identity}`)
    } catch (error) {
      if (errorName(error) !== "NotFoundException") throw error
    }
  }
  for (const name of await runLogGroups(
    clients.logs,
    target.stackName,
    target.since,
  ))
    left.push(`Log group: ${name}`)
  for (const record of await runRecords(
    clients.route53,
    target.zone.id,
    target.domain,
  ))
    left.push(`DNS record: ${record.Name} ${record.Type}`)
  return left
}

/**
 * The log groups of the run, also the ones that its stack no longer lists:
 * a rollback keeps the log groups of the update (a CDK log group is
 * retained), and the log group of each Lambda function that it deletes.
 * CloudFormation names a log group of the stack `<stack name>-<id>-<suffix>`.
 * Lambda names the log group of a function `/aws/lambda/<function name>`,
 * and the name of a function starts with the first 25 characters of the
 * stack name. Each run that starts in the same 10 minutes has those 25
 * characters, so a Lambda log group counts only when the run made it.
 */
async function runLogGroups(
  logs: CloudWatchLogsClient,
  stackName: string,
  since: Date,
): Promise<string[]> {
  const names: string[] = []
  for (const [prefix, from] of [
    [`${stackName}-`, 0],
    [`/aws/lambda/${stackName.slice(0, 25)}-`, since.getTime()],
  ] as const)
    for (const group of await all(
      paginateDescribeLogGroups(
        { client: logs },
        { logGroupNamePrefix: prefix },
      ),
      (page) => page.logGroups,
    ))
      if (group.logGroupName && (group.creationTime ?? 0) >= from)
        names.push(group.logGroupName)
  return names
}

/** Deletes each log group of the run (see `runLogGroups`). */
export async function deleteRunLogGroups(
  logs: CloudWatchLogsClient,
  stackName: string,
  since: Date,
): Promise<void> {
  for (const logGroupName of await runLogGroups(logs, stackName, since))
    await logs
      .send(new DeleteLogGroupCommand({ logGroupName }))
      .catch((error) => {
        if (errorName(error) !== "ResourceNotFoundException") throw error
      })
}

/** Each record of the hosted zone (Route53 has no paginator for them). */
async function records(
  route53: Route53Client,
  zoneId: string,
): Promise<ResourceRecordSet[]> {
  const out: ResourceRecordSet[] = []
  let start: { name?: string; type?: RRType } = {}
  for (;;) {
    const page = await route53.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: zoneId,
        StartRecordName: start.name,
        StartRecordType: start.type,
      }),
    )
    out.push(...(page.ResourceRecordSets ?? []))
    if (!page.IsTruncated) return out
    start = { name: page.NextRecordName, type: page.NextRecordType }
  }
}

/** The records of the zone at `domain` or below it. */
async function runRecords(
  route53: Route53Client,
  zoneId: string,
  domain: string,
): Promise<ResourceRecordSet[]> {
  const name = `${domain.replace(/\.$/, "")}.`
  return (await records(route53, zoneId)).filter(
    (record) => record.Name === name || record.Name?.endsWith(`.${name}`),
  )
}

/**
 * Deletes each record of the zone at `domain` or below it: the records of
 * one run (its domain is `<run id>.<zone>`). The stack delete keeps the DNS
 * validation record of its certificate.
 */
export async function deleteRecordsUnder(
  route53: Route53Client,
  zoneId: string,
  domain: string,
): Promise<void> {
  const mine = await runRecords(route53, zoneId, domain)
  if (mine.length === 0) return
  await route53.send(
    new ChangeResourceRecordSetsCommand({
      HostedZoneId: zoneId,
      ChangeBatch: {
        Changes: mine.map((record) => ({
          Action: "DELETE",
          ResourceRecordSet: record,
        })),
      },
    }),
  )
}
