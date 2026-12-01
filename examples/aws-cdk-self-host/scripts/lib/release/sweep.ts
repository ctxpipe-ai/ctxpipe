import type { ACMClient } from "@aws-sdk/client-acm"
import {
  type CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation"
import {
  type CloudWatchLogsClient,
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
  paginateDescribeDBClusterAutomatedBackups,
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
import { certificatesOf } from "./certificate"
import type { CloudflareDns } from "./cloudflare-dns"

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
  acm: ACMClient
}

type SweepTarget = {
  tag: { key: string; value: string }
  inventory: StackInventory
  /** The SES identities of the run: the test addresses and the zone's domain. */
  identities: string[]
  /** The other stacks of the run (the network stack), by name. */
  otherStacks?: string[]
  /**
   * Where the records of the domain are: the hosted zone that the runs
   * share (it stays), or the Cloudflare zone of an external-DNS run.
   * Absent: the run did not get the name, so nothing at it is of the run.
   */
  dns?: { zoneId: string } | { cloudflare: CloudflareDns }
  /**
   * The domain of the run: `<run id>.<zone>`, or the name of an
   * external-DNS run. No record at it or below it may stay, and no
   * certificate of it.
   */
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

  for (const name of target.otherStacks ?? []) {
    try {
      const stack = (
        await clients.cfn.send(new DescribeStacksCommand({ StackName: name }))
      ).Stacks?.[0]
      if (stack && stack.StackStatus !== "DELETE_COMPLETE")
        left.push(`CloudFormation stack: ${name} (${stack.StackStatus})`)
    } catch (error) {
      // A stack name that no live stack has.
      if (errorName(error) !== "ValidationError") throw error
    }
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
  // The snapshots that the teardown deletes (of the volumes of the
  // inventory), and each other snapshot with the tag of the run.
  const snapshots = new Map<string, string>()
  for (const snapshot of [
    ...(await volumeSnapshots(clients.ec2, inventory.volumeIds)),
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
          // No type: the manual and the automated snapshots.
          paginateDescribeDBClusterSnapshots(rds, {}),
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
          paginateNeptuneSnapshots(neptune, {}),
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
        left.push(
          `${label} ${snapshot.SnapshotType ?? ""} snapshot: ${snapshot.DBClusterSnapshotIdentifier}`,
        )
  }

  // A retained automated backup of an Aurora cluster stays after the
  // delete of the cluster. Neptune keeps no automated backup.
  for (const backup of await all(
    paginateDescribeDBClusterAutomatedBackups(rds, {}),
    (page) => page.DBClusterAutomatedBackups,
  ))
    if (
      inventory.rdsClusterIds.includes(backup.DBClusterIdentifier ?? "") ||
      runTagged(backup)
    )
      left.push(
        `Aurora automated backup: ${backup.DBClusterIdentifier} (${backup.Status})`,
      )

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
  // The inventory names each log group of the stacks: the ones of the
  // stack, and the log group of each Lambda function that a stack had.
  for (const name of inventory.logGroupNames)
    for (const group of await all(
      paginateDescribeLogGroups(
        { client: clients.logs },
        { logGroupNamePrefix: name },
      ),
      (page) => page.logGroups,
    ))
      if (group.logGroupName === name) left.push(`Log group: ${name}`)
  if (!target.dns) return left
  if ("zoneId" in target.dns)
    for (const record of await runRecords(
      clients.route53,
      target.dns.zoneId,
      target.domain,
    ))
      left.push(`DNS record: ${record.Name} ${record.Type}`)
  else
    for (const record of await target.dns.cloudflare.records())
      left.push(`Cloudflare record: ${record.name} ${record.type}`)
  for (const arn of await certificatesOf(clients.acm, target.domain))
    left.push(`ACM certificate: ${arn}`)
  return left
}

/** Each record of the hosted zone (Route53 has no paginator for them). */
async function records(
  route53: Route53Client,
  zoneId: string,
): Promise<ResourceRecordSet[]> {
  const out: ResourceRecordSet[] = []
  let start: { name?: string; type?: RRType; identifier?: string } = {}
  for (;;) {
    const page = await route53.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: zoneId,
        StartRecordName: start.name,
        StartRecordType: start.type,
        StartRecordIdentifier: start.identifier,
      }),
    )
    out.push(...(page.ResourceRecordSets ?? []))
    if (!page.IsTruncated) return out
    start = {
      name: page.NextRecordName,
      type: page.NextRecordType,
      identifier: page.NextRecordIdentifier,
    }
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
