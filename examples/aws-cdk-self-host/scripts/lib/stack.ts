import {
  type CloudFormationClient,
  ListStackResourcesCommand,
  ListStacksCommand,
  paginateDescribeStackEvents,
} from "@aws-sdk/client-cloudformation"

/**
 * The physical ids of the resources of each stack with the given name: the
 * live stack, and each deleted stack that CloudFormation still lists (90
 * days). The teardown deletes only these resources, so it never touches a
 * resource of another stack in the account. A deleted stack keeps the ids of
 * its retained resources (the cold-parts bucket, EFS) and of the resources
 * that left a snapshot (the ClickHouse volume, Aurora, Neptune). The events
 * of a stack also name each resource that a rollback removed from it: a
 * rollback of an update keeps the retained resources of that update (the
 * cold-parts bucket, a log group) and the snapshot of its volume, and the
 * stack no longer lists them. The inventory reads only the events that show
 * that the stack made or held a resource, and a create that a rollback
 * canceled. Each delete of the teardown accepts a
 * resource that is already gone. With `history: false`, the inventory holds
 * only the resources that the stacks list now, for example to see that an
 * update replaced or deleted a resource.
 */
const resourceTypes = {
  efsIds: "AWS::EFS::FileSystem",
  rdsClusterIds: "AWS::RDS::DBCluster",
  neptuneClusterIds: "AWS::Neptune::DBCluster",
  volumeIds: "AWS::EC2::Volume",
  bucketNames: "AWS::S3::Bucket",
  secretArns: "AWS::SecretsManager::Secret",
  logGroupNames: "AWS::Logs::LogGroup",
  vpcIds: "AWS::EC2::VPC",
  ecsClusterArns: "AWS::ECS::Cluster",
  instanceProfileNames: "AWS::IAM::InstanceProfile",
} as const

export type StackInventory = { [K in keyof typeof resourceTypes]: string[] } & {
  /** The id of the live stack, if one exists. */
  liveStackId: string | undefined
}

export async function stackInventory(
  cfn: CloudFormationClient,
  stackName: string,
  { history = true }: { history?: boolean } = {},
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

  const heldStatuses = new Set([
    "CREATE_COMPLETE",
    "UPDATE_COMPLETE",
    "IMPORT_COMPLETE",
  ])
  const ids = new Map<string, Set<string>>()
  const add = (type: string, id: string) =>
    ids.set(type, (ids.get(type) ?? new Set()).add(id))
  const addResource = (type: string, id: string) => {
    // Lambda makes the log group of a function outside CloudFormation.
    if (type === "AWS::Lambda::Function")
      add(resourceTypes.logGroupNames, `/aws/lambda/${id}`)
    else add(type, id)
  }
  for (const stack of stacks) {
    if (history)
      for await (const page of paginateDescribeStackEvents(
        { client: cfn },
        { StackName: stack.id },
      ))
        for (const event of page.StackEvents ?? [])
          // Only an event that shows that the stack made or held the
          // resource. A CREATE_FAILED event ("already exists") can name a
          // resource of another owner, but a create that a rollback
          // canceled made the resource, and the rollback can keep it.
          if (
            event.PhysicalResourceId &&
            event.ResourceType &&
            (heldStatuses.has(event.ResourceStatus ?? "") ||
              (event.ResourceStatus === "CREATE_FAILED" &&
                event.ResourceStatusReason === "Resource creation cancelled"))
          )
            addResource(event.ResourceType, event.PhysicalResourceId)
    let token: string | undefined
    do {
      // A deleted stack is found only by its id, not by its name.
      const page = await cfn.send(
        new ListStackResourcesCommand({
          StackName: stack.id,
          NextToken: token,
        }),
      )
      for (const resource of page.StackResourceSummaries ?? []) {
        const id = resource.PhysicalResourceId
        if (id && resource.ResourceType) addResource(resource.ResourceType, id)
      }
      token = page.NextToken
    } while (token)
  }
  const inventory = Object.fromEntries(
    Object.entries(resourceTypes).map(([field, type]) => [
      field,
      [...(ids.get(type) ?? [])],
    ]),
  ) as { [K in keyof typeof resourceTypes]: string[] }
  return {
    ...inventory,
    liveStackId: stacks.find((stack) => stack.live)?.id,
  }
}
