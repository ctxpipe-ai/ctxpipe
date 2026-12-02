import * as cdk from "aws-cdk-lib"
import * as ecs from "aws-cdk-lib/aws-ecs"
import type * as efs from "aws-cdk-lib/aws-efs"
import * as iam from "aws-cdk-lib/aws-iam"
import { Construct } from "constructs"

import type { NetworkingResources } from "./contracts"
import { runTaskProvider } from "./run-task-provider"

/**
 * Removes the codesearch data of the older layout, in the EFS root
 * `/codesearch`, once (CTX-1898). Codesearch uses the new root
 * `/codesearch-v3` and indexes each repository again. A Fargate task
 * empties the old root through its own access point, and the deploy waits
 * for it. It starts after the codesearch service is stable, so no task of
 * the older release still mounts the old root. No codesearch task can mount
 * this access point. It runs at create only. The deploy waits up to 45
 * minutes for it; then the task goes on alone.
 *
 * Remove this construct in the next major release of `@ctxpipe/aws-cdk`:
 * each stack that upgrades through this release has run it once.
 */
export class CodesearchOldDataConstruct extends Construct {
  /** The role of the task that empties the old root. */
  public readonly taskRole: iam.IRole
  /** The resource that runs the task. */
  public readonly run: cdk.CustomResource

  public constructor(
    scope: Construct,
    id: string,
    props: {
      networking: NetworkingResources
      fileSystem: efs.FileSystem
      image: string
    },
  ) {
    super(scope, id)

    const accessPoint = props.fileSystem.addAccessPoint("OldRoot", {
      path: "/codesearch",
      // A new stack has no old root: the folder is made empty.
      createAcl: { ownerUid: "0", ownerGid: "0", permissions: "755" },
    })
    const task = new ecs.FargateTaskDefinition(this, "Task", {
      cpu: 256,
      memoryLimitMiB: 512,
    })
    this.taskRole = task.taskRole
    task.addVolume({
      name: "old-data",
      efsVolumeConfiguration: {
        fileSystemId: props.fileSystem.fileSystemId,
        transitEncryption: "ENABLED",
        authorizationConfig: {
          accessPointId: accessPoint.accessPointId,
          iam: "ENABLED",
        },
      },
    })
    task.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        // Root removes the files of each owner, also of the old job uids.
        actions: [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite",
          "elasticfilesystem:ClientRootAccess",
        ],
        resources: [props.fileSystem.fileSystemArn],
        conditions: {
          StringEquals: {
            "elasticfilesystem:AccessPointArn": accessPoint.accessPointArn,
          },
        },
      }),
    )
    task
      .addContainer("remove", {
        image: ecs.ContainerImage.fromRegistry(props.image),
        user: "0",
        // One `rm` for each repository folder at a time, 32 at once: EFS
        // removes files faster in parallel. Then the rest.
        entryPoint: [
          "sh",
          "-c",
          "find /old -mindepth 3 -maxdepth 3 -print0 | xargs -0 -r -P 32 rm -rf && find /old -mindepth 1 -delete",
        ],
        logging: ecs.LogDrivers.awsLogs({
          streamPrefix: "ctxpipe-codesearch-old-data",
        }),
      })
      .addMountPoints({
        sourceVolume: "old-data",
        containerPath: "/old",
        readOnly: false,
      })

    // The deploy waits until the task has emptied the old root, and fails
    // when the task fails.
    const provider = runTaskProvider(this, "Remove", {
      name: "codesearch-old-data",
      taskDefinition: task,
      timeout: cdk.Duration.hours(1),
      stopOnDelete: { clusterArn: props.networking.cluster.clusterArn },
    })
    const run = (this.run = new cdk.CustomResource(this, "Run", {
      serviceToken: provider.serviceToken,
      serviceTimeout: cdk.Duration.hours(1),
      properties: {
        ClusterArn: props.networking.cluster.clusterArn,
        TaskDefinitionArn: task.taskDefinitionArn,
        SubnetIds: props.networking.vpc.selectSubnets(
          props.networking.privateSubnets,
        ).subnetIds,
        SecurityGroupIds: [props.networking.appSecurityGroup.securityGroupId],
        // Once: a later deploy with a new image does not run it again.
        RunAt: "create",
        // A large old root must not fail the upgrade: nothing mounts it, so
        // the task can end after the deploy.
        StopWaitingAfterSeconds: 45 * 60,
        // A rollback deletes the resource: the older codesearch mounts the
        // old root again, so the task stops.
        StopOnDelete: "true",
      },
    }))
  }
}
