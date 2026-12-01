import {
  type CloudFormationClient,
  paginateDescribeStackEvents,
  paginateListStackResources,
} from "@aws-sdk/client-cloudformation"
import type { EC2Client } from "@aws-sdk/client-ec2"
import {
  paginateDescribeDBClusterSnapshots,
  type RDSClient,
} from "@aws-sdk/client-rds"

import { volumeSnapshots } from "../knowledge-store"

/*
 * A release can remove a resource that holds data, for example 4.0.0
 * removes Neptune (CTX-1713). The upgrade-safety test of the package lists
 * each such change with its reason (packages/aws-cdk/src/
 * upgrade-exceptions.json), and the release test reads the same list. It
 * accepts a lost resource only when the release declares its delete, and a
 * final snapshot of it exists: complete, and made after the upgrade started.
 * A replacement, an undeclared delete, and a delete with no such snapshot
 * fail.
 */

type LostResource = { field: string; id: string }

/**
 * The lost resources that the release declares (`<field> <id>`), and the
 * ones that it does not accept, each with why.
 */
export async function lostResources(
  clients: { cfn: CloudFormationClient; rds: RDSClient; ec2: EC2Client },
  stackName: string,
  lost: readonly LostResource[],
  declared: Readonly<Record<string, string>>,
  upgradeStart: Date,
): Promise<{ declared: string[]; undeclared: string[] }> {
  const result = { declared: [] as string[], undeclared: [] as string[] }
  if (lost.length === 0) return result
  const named = new Map<string, { logical: string; type: string }>()
  for await (const page of paginateDescribeStackEvents(
    { client: clients.cfn },
    { StackName: stackName },
  ))
    for (const event of page.StackEvents ?? [])
      if (
        event.PhysicalResourceId &&
        event.LogicalResourceId &&
        event.ResourceType
      )
        named.set(event.PhysicalResourceId, {
          logical: event.LogicalResourceId,
          type: event.ResourceType,
        })
  const live = new Set<string>()
  for await (const page of paginateListStackResources(
    { client: clients.cfn },
    { StackName: stackName },
  ))
    for (const resource of page.StackResourceSummaries ?? [])
      if (resource.LogicalResourceId) live.add(resource.LogicalResourceId)

  const left = result.undeclared
  for (const { field, id } of lost) {
    const resource = named.get(id)
    if (!resource) {
      left.push(`${field} ${id}: no stack event names it`)
      continue
    }
    const name = `${resource.logical} (${resource.type})`
    if (live.has(resource.logical))
      left.push(`${field} ${id}: ${name} is replaced`)
    else if (!Object.hasOwn(declared, `${name} is deleted`))
      left.push(
        `${field} ${id}: ${name} is deleted, and the release declares no such removal`,
      )
    else if (
      !(await hasFinalSnapshot(clients, resource.type, id, upgradeStart))
    )
      left.push(`${field} ${id}: ${name} is deleted with no final snapshot`)
    else result.declared.push(`${field} ${id}`)
  }
  return result
}

async function hasFinalSnapshot(
  clients: { rds: RDSClient; ec2: EC2Client },
  type: string,
  id: string,
  upgradeStart: Date,
): Promise<boolean> {
  const fromUpgrade = (at: Date | undefined) =>
    at !== undefined && at.getTime() >= upgradeStart.getTime()
  if (type === "AWS::EC2::Volume")
    return (await volumeSnapshots(clients.ec2, [id])).some(
      (snapshot) =>
        snapshot.State === "completed" && fromUpgrade(snapshot.StartTime),
    )
  if (type !== "AWS::RDS::DBCluster" && type !== "AWS::Neptune::DBCluster")
    return false
  // The RDS API lists Neptune cluster snapshots too. CloudFormation makes the
  // final snapshot of a delete as a manual one; an automated backup during
  // the upgrade is not it.
  for await (const page of paginateDescribeDBClusterSnapshots(
    { client: clients.rds },
    { DBClusterIdentifier: id, SnapshotType: "manual" },
  ))
    if (
      (page.DBClusterSnapshots ?? []).some(
        (snapshot) =>
          snapshot.SnapshotType === "manual" &&
          snapshot.Status === "available" &&
          fromUpgrade(snapshot.SnapshotCreateTime),
      )
    )
      return true
  return false
}
