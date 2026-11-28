import {
  type CloudFormationClient,
  ListStackResourcesCommand,
  ListStacksCommand,
} from "@aws-sdk/client-cloudformation"

/**
 * The physical ids of the resources of each stack with the given name: the
 * live stack, and each deleted stack that CloudFormation still lists (90
 * days). The teardown deletes only these resources, so it never touches a
 * resource of another stack in the account. A deleted stack keeps the ids of
 * its retained resources (the cold-parts bucket, EFS) and of the resources
 * that left a snapshot (the ClickHouse volume, Aurora, Neptune).
 */
export type StackInventory = {
  /** The id of the live stack, if one exists. */
  liveStackId: string | undefined
  efsIds: string[]
  rdsClusterIds: string[]
  neptuneClusterIds: string[]
  volumeIds: string[]
  bucketNames: string[]
  secretArns: string[]
  logGroupNames: string[]
  vpcIds: string[]
}

export async function stackInventory(
  cfn: CloudFormationClient,
  stackName: string,
): Promise<StackInventory> {
  const stacks: { id: string; live: boolean }[] = []
  let nextToken: string | undefined
  do {
    const page = await cfn.send(new ListStacksCommand({ NextToken: nextToken }))
    for (const stack of page.StackSummaries ?? []) {
      if (stack.StackName !== stackName || !stack.StackId) continue
      stacks.push({
        id: stack.StackId,
        live: stack.StackStatus !== "DELETE_COMPLETE",
      })
    }
    nextToken = page.NextToken
  } while (nextToken)

  const ids: Record<string, Set<string>> = {}
  const add = (key: string, id: string) =>
    (ids[key] ??= new Set()).add(id)
  for (const stack of stacks) {
    let token: string | undefined
    do {
      // A deleted stack is found only by its id, not by its name.
      const page = await cfn.send(
        new ListStackResourcesCommand({ StackName: stack.id, NextToken: token }),
      )
      for (const resource of page.StackResourceSummaries ?? []) {
        const id = resource.PhysicalResourceId
        if (!id) continue
        switch (resource.ResourceType) {
          case "AWS::Lambda::Function":
            add("AWS::Logs::LogGroup", `/aws/lambda/${id}`)
            break
          case "AWS::SecretsManager::Secret":
          case "AWS::EFS::FileSystem":
          case "AWS::RDS::DBCluster":
          case "AWS::Neptune::DBCluster":
          case "AWS::EC2::Volume":
          case "AWS::S3::Bucket":
          case "AWS::Logs::LogGroup":
          case "AWS::EC2::VPC":
            add(resource.ResourceType, id)
            break
          default:
            break
        }
      }
      token = page.NextToken
    } while (token)
  }
  const list = (key: string) => [...(ids[key] ?? [])]
  return {
    liveStackId: stacks.find((stack) => stack.live)?.id,
    efsIds: list("AWS::EFS::FileSystem"),
    rdsClusterIds: list("AWS::RDS::DBCluster"),
    neptuneClusterIds: list("AWS::Neptune::DBCluster"),
    volumeIds: list("AWS::EC2::Volume"),
    bucketNames: list("AWS::S3::Bucket"),
    secretArns: list("AWS::SecretsManager::Secret"),
    logGroupNames: list("AWS::Logs::LogGroup"),
    vpcIds: list("AWS::EC2::VPC"),
  }
}
