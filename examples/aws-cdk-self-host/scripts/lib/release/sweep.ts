import {
  type CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation"
import {
  DescribeAddressesCommand,
  DescribeInstancesCommand,
  DescribeNetworkInterfacesCommand,
  DescribeSnapshotsCommand,
  DescribeVolumesCommand,
  DescribeVpcsCommand,
  type EC2Client,
  type Filter,
} from "@aws-sdk/client-ec2"
import { DescribeFileSystemsCommand, type EFSClient } from "@aws-sdk/client-efs"
import {
  DescribeDBClusterSnapshotsCommand as DescribeNeptuneSnapshotsCommand,
  DescribeDBClustersCommand as DescribeNeptuneClustersCommand,
  type NeptuneClient,
} from "@aws-sdk/client-neptune"
import {
  DescribeDBClusterSnapshotsCommand,
  DescribeDBClustersCommand,
  type RDSClient,
} from "@aws-sdk/client-rds"
import {
  ListResourceRecordSetsCommand,
  type Route53Client,
} from "@aws-sdk/client-route-53"
import { HeadBucketCommand, type S3Client } from "@aws-sdk/client-s3"
import {
  ListSecretsCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"
import {
  GetEmailIdentityCommand,
  type SESv2Client,
} from "@aws-sdk/client-sesv2"

import { errorName } from "../aws"
import type { StackInventory } from "../stack"

/*
 * The leftover sweep after the teardown. Each deploy of the run tags the
 * stack (`cdk deploy --tags`), and CloudFormation passes the tag to each
 * resource that takes tags. The sweep looks for each resource that can stay
 * and cost money, by the tag and by the ids of the stack's own resources
 * (a snapshot of a delete does not always keep the tag). It returns one line
 * for each resource that is left; an empty list is a clean account.
 */

export type SweepClients = {
  cfn: CloudFormationClient
  ec2: EC2Client
  efs: EFSClient
  rds: RDSClient
  neptune: NeptuneClient
  s3: S3Client
  secrets: SecretsManagerClient
  ses: SESv2Client
  route53: Route53Client
}

export type SweepTarget = {
  tag: { key: string; value: string }
  inventory: StackInventory
  /** The SES identities of the run: the test addresses and the zone's domain. */
  identities: string[]
  /** The hosted zone of the runs. It stays; only its NS and SOA records may stay in it. */
  zone: { id: string; name: string }
}

const hasTag = (
  tags: { Key?: string; Value?: string }[] | undefined,
  tag: SweepTarget["tag"],
) => (tags ?? []).some((t) => t.Key === tag.key && t.Value === tag.value)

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

  const ec2 = clients.ec2
  for (const reservation of (
    await ec2.send(
      new DescribeInstancesCommand({
        Filters: [
          tagFilter,
          {
            Name: "instance-state-name",
            Values: ["pending", "running", "stopping", "stopped"],
          },
        ],
      }),
    )
  ).Reservations ?? [])
    for (const instance of reservation.Instances ?? [])
      left.push(
        `EC2 instance: ${instance.InstanceId} (${instance.State?.Name})`,
      )

  const volumes = new Set<string>()
  for (const filter of [
    tagFilter,
    { Name: "volume-id", Values: inventory.volumeIds },
  ]) {
    if (filter.Values?.length === 0) continue
    try {
      for (const volume of (
        await ec2.send(new DescribeVolumesCommand({ Filters: [filter] }))
      ).Volumes ?? [])
        if (volume.VolumeId)
          volumes.add(`EBS volume: ${volume.VolumeId} (${volume.State})`)
    } catch (error) {
      // A filter by the id of a deleted volume can fail with NotFound.
      if (errorName(error) !== "InvalidVolume.NotFound") throw error
    }
  }
  left.push(...volumes)

  const snapshots = new Set<string>()
  for (const filter of [
    tagFilter,
    { Name: "volume-id", Values: inventory.volumeIds },
  ]) {
    if (filter.Values?.length === 0) continue
    for (const snapshot of (
      await ec2.send(
        new DescribeSnapshotsCommand({ OwnerIds: ["self"], Filters: [filter] }),
      )
    ).Snapshots ?? [])
      snapshots.add(`EBS snapshot: ${snapshot.SnapshotId} (${snapshot.State})`)
  }
  left.push(...snapshots)

  for (const address of (
    await ec2.send(new DescribeAddressesCommand({ Filters: [tagFilter] }))
  ).Addresses ?? [])
    left.push(`Elastic IP: ${address.PublicIp} (${address.AllocationId})`)

  const vpcs =
    (await ec2.send(new DescribeVpcsCommand({ Filters: [tagFilter] }))).Vpcs ??
    []
  for (const vpc of vpcs) left.push(`VPC: ${vpc.VpcId}`)
  const vpcIds = [
    ...new Set([...inventory.vpcIds, ...vpcs.flatMap((v) => v.VpcId ?? [])]),
  ]
  if (vpcIds.length > 0)
    for (const eni of (
      await ec2.send(
        new DescribeNetworkInterfacesCommand({
          Filters: [{ Name: "vpc-id", Values: vpcIds }],
        }),
      )
    ).NetworkInterfaces ?? [])
      left.push(`Network interface: ${eni.NetworkInterfaceId} (${eni.Status})`)

  for (const fs of (await clients.efs.send(new DescribeFileSystemsCommand({})))
    .FileSystems ?? [])
    if (
      hasTag(fs.Tags, tag) ||
      inventory.efsIds.includes(fs.FileSystemId ?? "")
    )
      left.push(`EFS: ${fs.FileSystemId} (${fs.LifeCycleState})`)

  for (const [label, clusters, snaps, ids] of [
    [
      "Aurora",
      () => clients.rds.send(new DescribeDBClustersCommand({})),
      () =>
        clients.rds.send(
          new DescribeDBClusterSnapshotsCommand({ SnapshotType: "manual" }),
        ),
      inventory.rdsClusterIds,
    ],
    [
      "Neptune",
      () => clients.neptune.send(new DescribeNeptuneClustersCommand({})),
      () =>
        clients.neptune.send(
          new DescribeNeptuneSnapshotsCommand({ SnapshotType: "manual" }),
        ),
      inventory.neptuneClusterIds,
    ],
  ] as const) {
    for (const cluster of (await clusters()).DBClusters ?? [])
      if (ids.includes(cluster.DBClusterIdentifier ?? ""))
        left.push(
          `${label} cluster: ${cluster.DBClusterIdentifier} (${cluster.Status})`,
        )
    for (const snapshot of (await snaps()).DBClusterSnapshots ?? [])
      if (ids.includes(snapshot.DBClusterIdentifier ?? ""))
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

  for (const secret of (
    await clients.secrets.send(
      new ListSecretsCommand({
        IncludePlannedDeletion: true,
        Filters: [
          { Key: "tag-key", Values: [tag.key] },
          { Key: "tag-value", Values: [tag.value] },
        ],
      }),
    )
  ).SecretList ?? [])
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
  const apex = `${target.zone.name.replace(/\.$/, "")}.`
  let start: { name?: string; type?: string } = {}
  for (;;) {
    const page = await clients.route53.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: target.zone.id,
        StartRecordName: start.name,
        StartRecordType: start.type as never,
      }),
    )
    for (const record of page.ResourceRecordSets ?? [])
      if (
        !(
          record.Name === apex &&
          (record.Type === "NS" || record.Type === "SOA")
        )
      )
        left.push(`DNS record: ${record.Name} ${record.Type}`)
    if (!page.IsTruncated) break
    start = { name: page.NextRecordName, type: page.NextRecordType }
  }
  return left
}
