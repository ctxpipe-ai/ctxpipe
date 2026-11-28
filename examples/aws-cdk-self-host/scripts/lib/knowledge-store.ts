import {
  DeleteSnapshotCommand,
  DescribeSnapshotsCommand,
  type EC2Client,
  type Snapshot,
} from "@aws-sdk/client-ec2"
import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  type S3Client,
} from "@aws-sdk/client-s3"

/*
 * The two leftovers of the ClickHouse knowledge store after a stack delete:
 * the snapshot of the data volume (RemovalPolicy.SNAPSHOT) and the cold-parts
 * bucket (RemovalPolicy.RETAIN). The caller gives the ids from the stack's
 * own resources (stack.ts), so these functions touch nothing else.
 */

type Options = {
  dryRun: boolean
  log: (message: string) => void
  /** The wait between two checks of a pending snapshot. */
  pollMs?: number
  /** The longest wait for a pending snapshot. */
  timeoutMs?: number
}

/** The snapshots in this account of the given volumes. */
export async function volumeSnapshots(
  ec2: EC2Client,
  volumeIds: string[],
): Promise<Snapshot[]> {
  if (volumeIds.length === 0) return []
  const snapshots: Snapshot[] = []
  let nextToken: string | undefined
  do {
    const page = await ec2.send(
      new DescribeSnapshotsCommand({
        OwnerIds: ["self"],
        Filters: [{ Name: "volume-id", Values: volumeIds }],
        NextToken: nextToken,
      }),
    )
    snapshots.push(...(page.Snapshots ?? []))
    nextToken = page.NextToken
  } while (nextToken)
  return snapshots
}

/**
 * Deletes each snapshot of the given volumes. CloudFormation starts the
 * snapshot on the stack delete, so it can still be pending: wait until it
 * is complete, then delete it.
 */
export async function deleteVolumeSnapshots(
  ec2: EC2Client,
  volumeIds: string[],
  { dryRun, log, pollMs = 15_000, timeoutMs = 30 * 60_000 }: Options,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const snapshots = await volumeSnapshots(ec2, volumeIds)
    const pending = snapshots.filter((snapshot) => snapshot.State === "pending")
    if (pending.length === 0 || dryRun) {
      for (const { SnapshotId: id, VolumeId: volume } of snapshots) {
        if (!id) continue
        if (dryRun) {
          log(`[dry-run] would delete EBS snapshot ${id} of ${volume}`)
          continue
        }
        log(`Deleting EBS snapshot ${id} of ${volume}…`)
        await ec2.send(new DeleteSnapshotCommand({ SnapshotId: id }))
      }
      return
    }
    if (Date.now() > deadline)
      throw new Error(
        `EBS snapshots still pending after ${timeoutMs / 60_000} min: ${pending.map((snapshot) => snapshot.SnapshotId).join(", ")}`,
      )
    log(`Waiting for pending EBS snapshots: ${pending.length}`)
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/** Empties the bucket (each object version and delete marker), then deletes it. */
export async function deleteBucket(
  s3: S3Client,
  bucket: string,
  { dryRun, log }: Options,
): Promise<void> {
  if (dryRun) {
    log(`[dry-run] would empty and delete S3 bucket ${bucket}`)
    return
  }
  try {
    let keyMarker: string | undefined
    let versionIdMarker: string | undefined
    let truncated = true
    while (truncated) {
      const page = await s3.send(
        new ListObjectVersionsCommand({
          Bucket: bucket,
          KeyMarker: keyMarker,
          VersionIdMarker: versionIdMarker,
        }),
      )
      const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
        .filter((object) => object.Key)
        .map((object) => ({ Key: object.Key, VersionId: object.VersionId }))
      if (objects.length > 0) {
        log(`  deleting ${objects.length} objects from ${bucket}`)
        const out = await s3.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: objects, Quiet: true },
          }),
        )
        if (out.Errors?.length)
          throw new Error(
            `S3 bucket ${bucket}: ${out.Errors.length} objects not deleted (${out.Errors[0]?.Code})`,
          )
      }
      truncated = page.IsTruncated === true
      keyMarker = page.NextKeyMarker
      versionIdMarker = page.NextVersionIdMarker
    }
    log(`Deleting S3 bucket ${bucket}…`)
    await s3.send(new DeleteBucketCommand({ Bucket: bucket }))
  } catch (error) {
    if ((error as { name?: string }).name === "NoSuchBucket") {
      log(`  S3 bucket already gone: ${bucket}`)
      return
    }
    throw error
  }
}
