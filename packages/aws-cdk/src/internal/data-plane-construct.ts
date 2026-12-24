import * as cdk from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as efs from "aws-cdk-lib/aws-efs"
import * as rds from "aws-cdk-lib/aws-rds"
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import { Construct } from "constructs"

import type { DataPlaneConstructProps, DataPlaneResources } from "./contracts"

/**
 * The version for new clusters, and the target when CloudFormation upgrades
 * an existing cluster. It does not cap automatic minor upgrades.
 * CloudFormation cannot move a cluster to a lower minor, so a cluster already
 * on a newer 16.x minor needs its version set in the CDK app (see README).
 * Never change the major.
 */
export const AURORA_POSTGRES_ENGINE_VERSION =
  rds.AuroraPostgresEngineVersion.VER_16_13

export class DataPlaneConstruct extends Construct {
  public readonly resources: DataPlaneResources

  public constructor(
    scope: Construct,
    id: string,
    props: DataPlaneConstructProps,
  ) {
    super(scope, id)

    const dbCredentialsSecret = new secretsmanager.Secret(
      this,
      "DatabaseCredentialsSecret",
      {
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username: "ctxpipe" }),
          generateStringKey: "password",
          excludePunctuation: true,
        },
      },
    )

    const dbCluster = new rds.DatabaseCluster(this, "Database", {
      engine: rds.DatabaseClusterEngine.auroraPostgres({
        version: AURORA_POSTGRES_ENGINE_VERSION,
      }),
      credentials: rds.Credentials.fromSecret(dbCredentialsSecret),
      defaultDatabaseName: props.defaults.databaseName,
      writer: rds.ClusterInstance.provisioned("writer", {
        instanceType: ec2.InstanceType.of(
          props.sizeProfile.database.auroraInstanceClass,
          props.sizeProfile.database.auroraInstanceSize,
        ),
      }),
      backup: {
        retention: cdk.Duration.days(props.defaults.backupRetentionDays),
      },
      vpc: props.networking.vpc,
      vpcSubnets: props.networking.privateSubnets,
      securityGroups: [props.networking.dbSecurityGroup],
      storageEncrypted: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
    })

    const codesearchFileSystem = new efs.FileSystem(this, "CodesearchEfs", {
      vpc: props.networking.vpc,
      vpcSubnets: props.networking.privateSubnets,
      encrypted: true,
      securityGroup: props.networking.efsSecurityGroup,
      allowAnonymousAccess: false,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecyclePolicy: efs.LifecyclePolicy.AFTER_14_DAYS,
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
    })

    const codesearchAccessPoint = codesearchFileSystem.addAccessPoint(
      "CodesearchAccessPoint",
      {
        // A new root for each data layout that must start empty: no task of
        // an older release mounts it (layout 3, CTX-1898). The file system
        // stays, with the data of the older root.
        path: "/codesearch-v3",
        // codesearch runs as root: a new root folder belongs to root.
        createAcl: {
          ownerUid: "0",
          ownerGid: "0",
          permissions: "755",
        },
        // No fixed POSIX user: the access point keeps the uids of the
        // client, so that the file owners of the checkout sandbox stay
        // distinct on EFS (ADR-079, decision 2).
      },
    )

    this.resources = {
      dbCluster,
      dbCredentialsSecret,
      codesearchFileSystem,
      codesearchAccessPoint,
    }
  }
}
