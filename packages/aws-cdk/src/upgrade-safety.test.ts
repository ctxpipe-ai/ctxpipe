import { isDeepStrictEqual } from "node:util"

import { CtxPipe as ReleasedCtxPipe } from "@ctxpipe/aws-cdk-baseline"
import type { CtxPipeProps as ReleasedCtxPipeProps } from "@ctxpipe/aws-cdk-baseline"
import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import type * as rds from "aws-cdk-lib/aws-rds"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import type { CtxPipeProps } from "./types"

// An upgrade from the construct that operators run now (npm `latest`, the
// dev dependency @ctxpipe/aws-cdk-baseline) to this construct must not replace
// or delete a resource that holds data. CloudFormation deletes the old
// resource after it creates the new one, so the data is gone.
//
// After each release, move the baseline to it, together with
// previousRelease.ref in scripts/ci/service-pins.json:
//   pnpm --filter @ctxpipe/aws-cdk add -D @ctxpipe/aws-cdk-baseline@npm:@ctxpipe/aws-cdk@<version>
// pnpm installs a version only when it is 7 days old (minimumReleaseAge in
// pnpm-workspace.yaml).

// The properties that make CloudFormation replace a resource of each type that
// holds data: "Update requires: Replacement" in the CloudFormation template
// reference of the type, read on 2026-11-28. A property whose text says that a
// change replaces the resource only in some cases is in the list too, with a
// comment. Only these types are compared.
const REPLACEMENT_PROPERTIES: Record<string, readonly string[]> = {
  "AWS::RDS::DBCluster": [
    "ClusterScalabilityType",
    "DBClusterIdentifier",
    "DBSubnetGroupName",
    "DBSystemId",
    "DatabaseName",
    "EngineMode",
    "KmsKeyId",
    "PubliclyAccessible",
    "RestoreToTime",
    "RestoreType",
    "SnapshotIdentifier",
    "SourceDBClusterIdentifier",
    "SourceDbClusterResourceId",
    "SourceRegion",
    "StorageEncrypted",
    "UseLatestRestorableTime",
    "WithExpressConfiguration",
  ],
  "AWS::RDS::DBInstance": [
    "BackupTarget",
    "CharacterSetName",
    "CustomIAMInstanceProfile",
    "DBClusterIdentifier",
    "DBInstanceIdentifier",
    "DBName",
    "DBSubnetGroupName",
    "DBSystemId",
    "KmsKeyId",
    // Replacement when the instance has DBSecurityGroups.
    "LicenseModel",
    "MasterUsername",
    "NcharCharacterSetName",
    // Replacement when the value is a different KMS key.
    "PerformanceInsightsKMSKeyId",
    "SourceRegion",
    "StorageEncrypted",
    "Timezone",
  ],
  "AWS::Neptune::DBCluster": [
    "AvailabilityZones",
    "DBClusterIdentifier",
    "DBSubnetGroupName",
    "GlobalClusterIdentifier",
    "KmsKeyId",
    "RestoreToTime",
    "RestoreType",
    "SnapshotIdentifier",
    "SourceDBClusterIdentifier",
    "StorageEncrypted",
    "UseLatestRestorableTime",
  ],
  "AWS::Neptune::DBInstance": [
    // A change replaces the DB cluster.
    "AllowMajorVersionUpgrade",
    "AvailabilityZone",
    "DBClusterIdentifier",
    "DBInstanceIdentifier",
    "DBSubnetGroupName",
  ],
  "AWS::EFS::FileSystem": [
    "AvailabilityZoneName",
    "Encrypted",
    "KmsKeyId",
    "PerformanceMode",
  ],
  // The ClickHouse data volume. No property replaces it: a change of
  // AvailabilityZone, Encrypted, KmsKeyId or SnapshotId makes the update fail.
  "AWS::EC2::Volume": [],
  "AWS::S3::Bucket": ["BucketName", "BucketNamePrefix", "BucketNamespace"],
  "AWS::SecretsManager::Secret": ["Name"],
  "AWS::KMS::Key": ["KeySpec", "KeyUsage", "MultiRegion"],
}

type UpgradeCase = {
  props: CtxPipeProps & ReleasedCtxPipeProps
  context?: Record<string, unknown>
}

// The smallest set of props.
const REQUIRED_PROPS: UpgradeCase = {
  props: {
    orgSlug: "acme",
    customDomain: {
      domainName: "app.example.com",
      hostedZoneId: "Z0123456789ABCDEF",
    },
    modelProvider: { kind: "bedrock", models: { fast: "openai.gpt-5.5" } },
  },
}

// The props cases. Each one uses only props that both constructs accept. The
// typecheck skips test files, and the released construct ignores a prop that
// it does not know, so keep a new prop out of these cases.
const CASES: UpgradeCase[] = [
  REQUIRED_PROPS,
  // The props and the feature flags of examples/aws-cdk-self-host.
  {
    props: {
      orgSlug: "acme",
      size: "small",
      modelProvider: {
        kind: "bedrock",
        models: {
          fast: "openai.gpt-5.5?reasoning.effort=low",
          medium: "openai.gpt-5.5?reasoning.effort=medium",
          high: "openai.gpt-5.5?reasoning.effort=high",
          embedding: "cohere.embed-v4:0",
        },
      },
      customDomain: {
        domainName: "app.example.com",
        hostedZoneId: "Z0123456789ABCDEF",
      },
    },
    context: {
      "@aws-cdk/aws-iam:minimizePolicies": true,
      "@aws-cdk/core:newStyleStackSynthesis": true,
      "@aws-cdk/aws-ecs:disableExplicitDeploymentControllerForCircuitBreaker": true,
    },
  },
]

// Each replacement or deletion that an upgrade from the released construct
// does in one of the cases, with its reason. The key is the finding, as
// `replacements` writes it. A reviewer accepts each entry, and the release
// notes of the next release tell operators about it. Remove the entries when
// you move the baseline to a new release.
const EXPECTED_REPLACEMENTS: Record<string, string> = {}

type CfnResource = { Type: string; Properties?: Record<string, unknown> }

function resources(
  stackOf: (stack: cdk.Stack) => void,
  context?: Record<string, unknown>,
): Record<string, CfnResource> {
  const app = new cdk.App({ context })
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  stackOf(stack)
  return Template.fromStack(stack).toJSON().Resources
}

/** The resources of `REPLACEMENT_PROPERTIES` that the upgrade replaces or deletes. */
function replacements(
  released: Record<string, CfnResource>,
  candidate: Record<string, CfnResource>,
): string[] {
  return Object.entries(released).flatMap(([logicalId, before]) => {
    const fields = REPLACEMENT_PROPERTIES[before.Type]
    if (!fields) return []
    const after = candidate[logicalId]
    if (!after) return [`${logicalId} (${before.Type}) is deleted`]
    if (after.Type !== before.Type)
      return [`${logicalId} (${before.Type}) becomes ${after.Type}`]
    const changed = fields.filter(
      (field) =>
        !isDeepStrictEqual(
          before.Properties?.[field],
          after.Properties?.[field],
        ),
    )
    return changed.length
      ? [`${logicalId} (${before.Type}) is replaced: ${changed.join(", ")}`]
      : []
  })
}

function upgrade(
  { props, context }: UpgradeCase,
  customize?: (ctxpipe: CtxPipe) => void,
): string[] {
  return replacements(
    resources((stack) => new ReleasedCtxPipe(stack, "CtxPipe", props), context),
    resources((stack) => {
      const ctxpipe = new CtxPipe(stack, "CtxPipe", props)
      customize?.(ctxpipe)
    }, context),
  )
}

function auroraCluster(ctxpipe: CtxPipe): rds.CfnDBCluster {
  return ctxpipe.node.findChild("DataPlane").node.findChild("Database").node
    .defaultChild as rds.CfnDBCluster
}

describe("upgrade from the released construct", () => {
  it("replaces or deletes only the reviewed resources", () => {
    const found = new Set(CASES.flatMap((upgradeCase) => upgrade(upgradeCase)))

    expect([...found].sort()).toEqual(Object.keys(EXPECTED_REPLACEMENTS).sort())
  })

  it("finds a changed logical id of a resource that holds data", () => {
    const found = upgrade(REQUIRED_PROPS, (ctxpipe) =>
      auroraCluster(ctxpipe).overrideLogicalId("RenamedDatabase"),
    )

    expect(found).toContain(
      "CtxPipeDataPlaneDatabaseF6608C64 (AWS::RDS::DBCluster) is deleted",
    )
  })

  it("finds a changed property that replaces a resource that holds data", () => {
    const found = upgrade(REQUIRED_PROPS, (ctxpipe) => {
      auroraCluster(ctxpipe).databaseName = "renamed"
    })

    expect(found).toEqual([
      "CtxPipeDataPlaneDatabaseF6608C64 (AWS::RDS::DBCluster) is replaced: DatabaseName",
    ])
  })
})
