#!/usr/bin/env npx tsx
/**
 * Delete the CloudFormation stack of the example app, then delete what the
 * removal policies of `CtxPipe` keep: the EFS file system (RETAIN), the final
 * Aurora and Neptune snapshots (SNAPSHOT), the snapshot of the ClickHouse
 * data volume (SNAPSHOT), the cold-parts S3 bucket (RETAIN), the secrets in
 * their recovery window, and the log groups.
 *
 * The script deletes only resources of the stacks with the given name: the
 * live stack and each deleted stack that CloudFormation still lists (90
 * days). It takes their ids from CloudFormation, never from a name pattern.
 *
 * Usage:
 *   pnpm --filter @ctxpipe/aws-cdk-self-host teardown
 *   pnpm --filter @ctxpipe/aws-cdk-self-host teardown -- --dry-run
 *   pnpm --filter @ctxpipe/aws-cdk-self-host teardown -- --purge-ses
 *   pnpm --filter @ctxpipe/aws-cdk-self-host teardown -- -c stackName=MyStack
 */
import {
  CloudFormationClient,
  DeleteStackCommand,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation"
import {
  CloudWatchLogsClient,
  DeleteLogGroupCommand,
} from "@aws-sdk/client-cloudwatch-logs"
import { DescribeNatGatewaysCommand, EC2Client } from "@aws-sdk/client-ec2"
import {
  DescribeServicesCommand,
  ECSClient,
  ListClustersCommand,
  ListServicesCommand,
} from "@aws-sdk/client-ecs"
import {
  DeleteFileSystemCommand,
  DeleteMountTargetCommand,
  DescribeMountTargetsCommand,
  EFSClient,
} from "@aws-sdk/client-efs"
import {
  DescribeLoadBalancersCommand,
  ElasticLoadBalancingV2Client,
} from "@aws-sdk/client-elastic-load-balancing-v2"
import {
  DeleteDBClusterSnapshotCommand as DeleteNeptuneSnapshotCommand,
  DescribeDBClusterSnapshotsCommand as DescribeNeptuneSnapshotsCommand,
  NeptuneClient,
} from "@aws-sdk/client-neptune"
import {
  DeleteDBClusterSnapshotCommand,
  DescribeDBClusterSnapshotsCommand,
  RDSClient,
} from "@aws-sdk/client-rds"
import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3"
import {
  DeleteSecretCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"
import { DeleteEmailIdentityCommand, SESv2Client } from "@aws-sdk/client-sesv2"

import { clientConfig } from "./lib/aws"
import { readContext } from "./lib/context"
import {
  deleteBucket,
  deleteVolumeSnapshots,
  volumeSnapshots,
} from "./lib/knowledge-store"
import { type StackInventory, stackInventory } from "./lib/stack"

const log = (message: string): void => console.log(message)
const errorName = (error: unknown) => (error as { name?: string }).name

function region(): string {
  return (
    process.env.AWS_REGION?.trim() ||
    process.env.AWS_DEFAULT_REGION?.trim() ||
    process.env.CDK_DEFAULT_REGION?.trim() ||
    "us-east-1"
  )
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForStackDeleted(
  cfn: CloudFormationClient,
  stackId: string,
): Promise<void> {
  for (;;) {
    // By id: a deleted stack stays visible as DELETE_COMPLETE.
    const out = await cfn.send(new DescribeStacksCommand({ StackName: stackId }))
    const status = out.Stacks?.[0]?.StackStatus ?? "UNKNOWN"
    if (status === "DELETE_COMPLETE") {
      log("Stack is gone.")
      return
    }
    if (status === "DELETE_FAILED")
      throw new Error(
        "The stack is DELETE_FAILED. Remove the blockers in the console, then run teardown again.",
      )
    log(`Waiting for the stack delete… ${status}`)
    await sleep(15_000)
  }
}

async function deleteEfs(
  efs: EFSClient,
  fileSystemId: string,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) {
    log(`[dry-run] would delete EFS ${fileSystemId}`)
    return
  }
  try {
    const mounts = await efs.send(
      new DescribeMountTargetsCommand({ FileSystemId: fileSystemId }),
    )
    for (const mount of mounts.MountTargets ?? []) {
      if (!mount.MountTargetId) continue
      log(`  deleting mount target ${mount.MountTargetId}`)
      await efs.send(
        new DeleteMountTargetCommand({ MountTargetId: mount.MountTargetId }),
      )
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      const remaining = await efs.send(
        new DescribeMountTargetsCommand({ FileSystemId: fileSystemId }),
      )
      if ((remaining.MountTargets ?? []).length === 0) break
      await sleep(5_000)
    }
    log(`Deleting EFS ${fileSystemId}…`)
    await efs.send(new DeleteFileSystemCommand({ FileSystemId: fileSystemId }))
  } catch (error) {
    if (errorName(error) === "FileSystemNotFound") return
    throw error
  }
}

/** The manual snapshots of the clusters (the final snapshots of a delete). */
async function deleteClusterSnapshots(
  label: string,
  clusterIds: string[],
  describe: (clusterId: string) => Promise<string[]>,
  remove: (snapshotId: string) => Promise<unknown>,
  dryRun: boolean,
): Promise<void> {
  for (const clusterId of clusterIds) {
    for (const snapshotId of await describe(clusterId)) {
      if (dryRun) {
        log(`[dry-run] would delete ${label} snapshot ${snapshotId}`)
        continue
      }
      log(`Deleting ${label} snapshot ${snapshotId}…`)
      await remove(snapshotId)
    }
  }
}

async function forceDeleteSecret(
  secrets: SecretsManagerClient,
  secretArn: string,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) {
    log(`[dry-run] would force-delete secret ${secretArn}`)
    return
  }
  try {
    await secrets.send(
      new DeleteSecretCommand({
        SecretId: secretArn,
        ForceDeleteWithoutRecovery: true,
      }),
    )
    log(`Force-deleted secret ${secretArn}`)
  } catch (error) {
    if (errorName(error) === "ResourceNotFoundException") return
    throw error
  }
}

async function deleteLogGroup(
  logs: CloudWatchLogsClient,
  logGroupName: string,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) {
    log(`[dry-run] would delete log group ${logGroupName}`)
    return
  }
  try {
    await logs.send(new DeleteLogGroupCommand({ logGroupName }))
    log(`Deleted log group ${logGroupName}`)
  } catch (error) {
    if (errorName(error) === "ResourceNotFoundException") return
    throw error
  }
}

async function purgeSesIdentity(
  ses: SESv2Client,
  domainName: string | undefined,
  dryRun: boolean,
): Promise<void> {
  if (!domainName) {
    log("Skipping SES purge: no domainName configured.")
    return
  }
  // The SES identity is the parent zone (example.com for app.example.com).
  const parts = domainName.split(".")
  const identity = parts.length > 2 ? parts.slice(1).join(".") : domainName
  if (dryRun) {
    log(`[dry-run] would delete SES email identity ${identity}`)
    return
  }
  log(`Deleting SES email identity ${identity}…`)
  try {
    await ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: identity }))
  } catch (error) {
    if (errorName(error) === "NotFoundException") return
    throw error
  }
}

/** The resources of the inventory that still cost money. */
async function remainingCosts(
  stackName: string,
  inventory: StackInventory,
): Promise<string[]> {
  const config = clientConfig(region())
  const ec2 = new EC2Client(config)
  const elbv2 = new ElasticLoadBalancingV2Client(config)
  const ecs = new ECSClient(config)
  const s3 = new S3Client(config)
  const problems: string[] = []

  if (inventory.vpcIds.length > 0) {
    const nats = await ec2.send(
      new DescribeNatGatewaysCommand({
        Filter: [
          { Name: "vpc-id", Values: inventory.vpcIds },
          { Name: "state", Values: ["available", "pending", "deleting"] },
        ],
      }),
    )
    for (const nat of nats.NatGateways ?? [])
      problems.push(`NAT gateway: ${nat.NatGatewayId} (${nat.State})`)
    const lbs = await elbv2.send(new DescribeLoadBalancersCommand({}))
    for (const lb of lbs.LoadBalancers ?? [])
      if (lb.VpcId && inventory.vpcIds.includes(lb.VpcId))
        problems.push(`ALB: ${lb.LoadBalancerName}`)
  }

  for (const snapshot of await volumeSnapshots(ec2, inventory.volumeIds))
    problems.push(`EBS snapshot: ${snapshot.SnapshotId} (${snapshot.State})`)

  for (const bucket of inventory.bucketNames) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }))
      problems.push(`S3 bucket: ${bucket}`)
    } catch (error) {
      if (errorName(error) !== "NotFound" && errorName(error) !== "NoSuchBucket")
        throw error
    }
  }

  const clusters = await ecs.send(new ListClustersCommand({}))
  for (const clusterArn of clusters.clusterArns ?? []) {
    if (!clusterArn.includes(stackName)) continue
    const services = await ecs.send(new ListServicesCommand({ cluster: clusterArn }))
    if ((services.serviceArns ?? []).length === 0) continue
    const described = await ecs.send(
      new DescribeServicesCommand({
        cluster: clusterArn,
        services: services.serviceArns,
      }),
    )
    for (const service of described.services ?? [])
      if ((service.desiredCount ?? 0) > 0 || (service.runningCount ?? 0) > 0)
        problems.push(
          `ECS service: ${service.serviceName} (desired=${service.desiredCount}, running=${service.runningCount})`,
        )
  }
  return problems
}

async function main(): Promise<void> {
  // pnpm may forward a literal `--` before the script flags.
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  const dryRun = args.includes("--dry-run")
  const { stackName, domainName } = readContext(args)
  const config = clientConfig(region())
  log(`Teardown target stack=${stackName} region=${config.region} dryRun=${dryRun}`)

  const cfn = new CloudFormationClient(config)
  const rds = new RDSClient(config)
  const neptune = new NeptuneClient(config)

  const inventory = await stackInventory(cfn, stackName)
  log("Inventory (the live stack and each deleted stack with this name):")
  log(`  live stack: ${inventory.liveStackId ?? "(none)"}`)
  log(`  EFS: ${inventory.efsIds.join(", ") || "(none)"}`)
  log(`  Aurora clusters: ${inventory.rdsClusterIds.join(", ") || "(none)"}`)
  log(`  Neptune clusters: ${inventory.neptuneClusterIds.join(", ") || "(none)"}`)
  log(`  ClickHouse volumes: ${inventory.volumeIds.join(", ") || "(none)"}`)
  log(`  S3 buckets: ${inventory.bucketNames.join(", ") || "(none)"}`)
  log(`  Secrets: ${inventory.secretArns.length}`)
  log(`  Log groups: ${inventory.logGroupNames.length}`)

  if (inventory.liveStackId && args.includes("--skip-destroy")) {
    log("Skipping stack delete (--skip-destroy).")
  } else if (inventory.liveStackId) {
    // DeleteStack, not `cdk destroy`: it works when the app no longer synths.
    if (dryRun) log(`[dry-run] would DeleteStack ${stackName}`)
    else {
      log(`Deleting CloudFormation stack ${stackName}…`)
      await cfn.send(new DeleteStackCommand({ StackName: inventory.liveStackId }))
      await waitForStackDeleted(cfn, inventory.liveStackId)
    }
  }

  const efs = new EFSClient(config)
  for (const id of inventory.efsIds) await deleteEfs(efs, id, dryRun)

  await deleteClusterSnapshots(
    "Aurora",
    inventory.rdsClusterIds,
    async (clusterId) =>
      (
        await rds.send(
          new DescribeDBClusterSnapshotsCommand({
            DBClusterIdentifier: clusterId,
            SnapshotType: "manual",
          }),
        )
      ).DBClusterSnapshots?.flatMap((snap) =>
        snap.DBClusterSnapshotIdentifier ? [snap.DBClusterSnapshotIdentifier] : [],
      ) ?? [],
    (id) =>
      rds.send(new DeleteDBClusterSnapshotCommand({ DBClusterSnapshotIdentifier: id })),
    dryRun,
  )
  await deleteClusterSnapshots(
    "Neptune",
    inventory.neptuneClusterIds,
    async (clusterId) =>
      (
        await neptune.send(
          new DescribeNeptuneSnapshotsCommand({
            DBClusterIdentifier: clusterId,
            SnapshotType: "manual",
          }),
        )
      ).DBClusterSnapshots?.flatMap((snap) =>
        snap.DBClusterSnapshotIdentifier ? [snap.DBClusterSnapshotIdentifier] : [],
      ) ?? [],
    (id) =>
      neptune.send(
        new DeleteNeptuneSnapshotCommand({ DBClusterSnapshotIdentifier: id }),
      ),
    dryRun,
  )

  const options = { dryRun, log }
  await deleteVolumeSnapshots(new EC2Client(config), inventory.volumeIds, options)
  const s3 = new S3Client(config)
  for (const bucket of inventory.bucketNames) await deleteBucket(s3, bucket, options)

  const secrets = new SecretsManagerClient(config)
  for (const arn of inventory.secretArns) await forceDeleteSecret(secrets, arn, dryRun)
  const logs = new CloudWatchLogsClient(config)
  for (const name of inventory.logGroupNames) await deleteLogGroup(logs, name, dryRun)

  if (args.includes("--purge-ses"))
    await purgeSesIdentity(new SESv2Client(config), domainName, dryRun)
  else log("Keeping SES identity (pass --purge-ses to remove).")

  if (dryRun) {
    log("Dry-run complete. Re-run without --dry-run to apply.")
    return
  }
  const problems = await remainingCosts(stackName, inventory)
  if (problems.length > 0) {
    for (const problem of problems) log(`VERIFY FAIL: ${problem}`)
    process.exitCode = 1
    return
  }
  log("Teardown complete. No resource of the stack is left that costs money.")
  log("Kept: CDKToolkit bootstrap stack, Route53 hosted zone, SES identity (unless --purge-ses).")
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
