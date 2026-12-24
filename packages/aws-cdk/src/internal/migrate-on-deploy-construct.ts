import * as cdk from "aws-cdk-lib"
import { Construct } from "constructs"

import type {
  MigrateOnDeployConstructProps,
  MigrateOnDeployResources,
} from "./contracts"
import { runTaskProvider } from "./run-task-provider"

const PROVIDER_FUNCTION_TIMEOUT_SECONDS = 900

export class MigrateOnDeployConstruct extends Construct {
  public readonly resources: MigrateOnDeployResources

  public constructor(
    scope: Construct,
    id: string,
    props: MigrateOnDeployConstructProps,
  ) {
    super(scope, id)

    const provider = runTaskProvider(this, "Migrate", {
      name: "migrate",
      taskDefinition: props.tasks.migrateTask,
      timeout: cdk.Duration.seconds(PROVIDER_FUNCTION_TIMEOUT_SECONDS),
    })

    const migrateResource = new cdk.CustomResource(this, "RunMigrations", {
      serviceToken: provider.serviceToken,
      serviceTimeout: cdk.Duration.seconds(PROVIDER_FUNCTION_TIMEOUT_SECONDS),
      properties: {
        ClusterArn: props.networking.cluster.clusterArn,
        TaskDefinitionArn: props.tasks.migrateTask.taskDefinitionArn,
        SubnetIds: props.networking.vpc.selectSubnets(
          props.networking.privateSubnets,
        ).subnetIds,
        SecurityGroupIds: [
          props.networking.appSecurityGroup.securityGroupId,
          props.knowledgeStore.clientSecurityGroup.securityGroupId,
        ],
        // A new, empty volume (a replaced one) changes this property, so
        // migrate runs again and makes the tables and the users on it.
        DataVolumeId: props.knowledgeStore.dataVolumeId,
      },
    })

    migrateResource.node.addDependency(props.dataPlane.dbCluster)
    migrateResource.node.addDependency(props.secrets.databaseUrlWriter)
    // ClickHouse answers, and its URLs exist, before migrate makes its tables
    // and users. The services start after migrate, so they get the URLs too.
    migrateResource.node.addDependency(props.knowledgeStore.autoScalingGroup)
    for (const writer of props.secrets.clickhouseUrlWriters)
      migrateResource.node.addDependency(writer)
    // The services start after migrate, so they get the token keys too.
    migrateResource.node.addDependency(props.secrets.codesearchTokenKeysWriter)
    props.secrets.runtimeDatabaseUrlWriter.node.addDependency(migrateResource)

    this.resources = {
      migrateResource,
    }
  }
}
