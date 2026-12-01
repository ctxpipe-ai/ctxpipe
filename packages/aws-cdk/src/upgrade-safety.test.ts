import { readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"

import { CtxPipe as ReleasedCtxPipe } from "@ctxpipe/aws-cdk-baseline"
import type { CtxPipeProps as ReleasedCtxPipeProps } from "@ctxpipe/aws-cdk-baseline"
import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import type * as rds from "aws-cdk-lib/aws-rds"
import * as route53 from "aws-cdk-lib/aws-route53"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { TEST_DECISION_MODEL } from "./test-fixtures"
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

// The properties that make CloudFormation replace a resource of each type,
// read on 2026-11-28. Each list holds the properties that the CloudFormation
// template reference marks "Update requires: Replacement", and the properties
// that the resource schema marks create-only, also only in some cases
// (createOnlyProperties, conditionalCreateOnlyProperties). A property that
// only the text of the reference names is in the list too, with a comment.
const REPLACEMENT_PROPERTIES: Record<string, readonly string[]> = {
  "AWS::RDS::DBCluster": [
    "AvailabilityZones",
    "ClusterScalabilityType",
    "DBClusterIdentifier",
    "DBSubnetGroupName",
    "DBSystemId",
    "DatabaseName",
    "Engine",
    "EngineMode",
    "GlobalClusterIdentifier",
    "KmsKeyId",
    "MasterUsername",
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
    "AutoMinorVersionUpgrade",
    "AvailabilityZone",
    "BackupRetentionPeriod",
    "BackupTarget",
    "CharacterSetName",
    "CustomIAMInstanceProfile",
    "DBClusterIdentifier",
    "DBClusterSnapshotIdentifier",
    "DBInstanceIdentifier",
    "DBName",
    "DBParameterGroupName",
    "DBSnapshotIdentifier",
    "DBSubnetGroupName",
    "DBSystemId",
    "Engine",
    "KmsKeyId",
    // Replacement when the instance has DBSecurityGroups.
    "LicenseModel",
    "MasterUsername",
    "MultiAZ",
    "NcharCharacterSetName",
    "PerformanceInsightsKMSKeyId",
    "PreferredMaintenanceWindow",
    "RestoreTime",
    "SourceDBClusterIdentifier",
    "SourceDBInstanceAutomatedBackupsArn",
    "SourceDBInstanceIdentifier",
    "SourceDbiResourceId",
    "SourceRegion",
    "StorageEncrypted",
    "Timezone",
    "UseLatestRestorableTime",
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
    "AutoMinorVersionUpgrade",
    "AvailabilityZone",
    "DBClusterIdentifier",
    "DBInstanceIdentifier",
    "DBParameterGroupName",
    "DBSnapshotIdentifier",
    "DBSubnetGroupName",
    "PreferredMaintenanceWindow",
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
  // These hold no data, but DBSubnetGroupName of a database refers to them.
  "AWS::RDS::DBSubnetGroup": ["DBSubnetGroupName"],
  "AWS::Neptune::DBSubnetGroup": ["DBSubnetGroupName"],
}

// The types that hold data. The test reports only these.
const HOLDS_DATA = new Set([
  "AWS::RDS::DBCluster",
  "AWS::RDS::DBInstance",
  "AWS::Neptune::DBCluster",
  "AWS::Neptune::DBInstance",
  "AWS::EFS::FileSystem",
  "AWS::EC2::Volume",
  "AWS::S3::Bucket",
  "AWS::SecretsManager::Secret",
  "AWS::KMS::Key",
])

type UpgradeCase = {
  props: ReleasedCtxPipeProps
  context?: Record<string, unknown>
}

/**
 * The props of this construct for the props of a released app: the changes
 * of the release notes of 4.0.0. `hostedZoneId` becomes `hostedZone`, and a
 * Bedrock install sets `decisionModel`.
 */
function upgradedProps(
  stack: cdk.Stack,
  { customDomain, ...props }: ReleasedCtxPipeProps,
  zoneName = ZONE_NAME,
): CtxPipeProps {
  return {
    ...props,
    ...(props.modelProvider.kind === "bedrock" && {
      decisionModel: TEST_DECISION_MODEL,
    }),
    customDomain: {
      domainName: customDomain.domainName,
      hostedZone: route53.HostedZone.fromHostedZoneAttributes(
        stack,
        "HostedZone",
        { hostedZoneId: customDomain.hostedZoneId, zoneName },
      ),
    },
  }
}

// The name of the zone of the cases. The released construct finds it at
// deploy time with a lookup.
const ZONE_NAME = "example.com"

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

// The props cases, as the released construct takes them. upgradedProps gives
// them to this construct.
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
// does in one of the cases, with its reason (`upgrade-exceptions.json`, which
// the release test of examples/aws-cdk-self-host reads too).
const EXPECTED_REPLACEMENTS: Readonly<Record<string, string>> = (
  JSON.parse(
    readFileSync(new URL("./upgrade-exceptions.json", import.meta.url), "utf8"),
  ) as { findings: Record<string, string> }
).findings

/** The findings of an upgrade that `EXPECTED_REPLACEMENTS` does not hold. */
const unreviewed = (found: readonly string[]) =>
  found.filter((finding) => !Object.hasOwn(EXPECTED_REPLACEMENTS, finding))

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

/** The logical ids that a template value refers to (`Ref`, `Fn::GetAtt`). */
function references(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(references)
  if (!value || typeof value !== "object") return []
  return Object.entries(value).flatMap(([key, inner]) => {
    if (key === "Ref" && typeof inner === "string") return [inner]
    if (key === "Fn::GetAtt" && Array.isArray(inner)) return [String(inner[0])]
    return references(inner)
  })
}

/** The resources of `HOLDS_DATA` that the upgrade replaces or deletes. */
function replacements(
  released: Record<string, CfnResource>,
  candidate: Record<string, CfnResource>,
): string[] {
  const causes = new Map<string, string | undefined>()
  // Why the upgrade replaces or deletes the resource; undefined when it keeps
  // it. A replacement property that refers to a replaced resource gets a new
  // value at deploy, so it replaces this resource too.
  const cause = (logicalId: string): string | undefined => {
    if (causes.has(logicalId)) return causes.get(logicalId)
    causes.set(logicalId, undefined)
    const before = released[logicalId]
    const after = candidate[logicalId]
    if (!before) return undefined
    let found: string | undefined
    if (!after) found = "is deleted"
    else if (after.Type !== before.Type) found = `becomes ${after.Type}`
    else {
      const changed = (REPLACEMENT_PROPERTIES[before.Type] ?? []).filter(
        (field) => {
          const value = before.Properties?.[field]
          return (
            !isDeepStrictEqual(value, after.Properties?.[field]) ||
            references(value).some((id) => cause(id) !== undefined)
          )
        },
      )
      if (changed.length) found = `is replaced: ${changed.join(", ")}`
    }
    causes.set(logicalId, found)
    return found
  }
  return Object.entries(released).flatMap(([logicalId, resource]) => {
    const found = HOLDS_DATA.has(resource.Type) ? cause(logicalId) : undefined
    return found ? [`${logicalId} (${resource.Type}) ${found}`] : []
  })
}

function upgrade(
  { props, context }: UpgradeCase,
  customize?: (ctxpipe: CtxPipe) => void,
): string[] {
  return replacements(
    resources((stack) => new ReleasedCtxPipe(stack, "CtxPipe", props), context),
    resources((stack) => {
      const ctxpipe = new CtxPipe(stack, "CtxPipe", upgradedProps(stack, props))
      customize?.(ctxpipe)
    }, context),
  )
}

function auroraCluster(ctxpipe: CtxPipe): rds.CfnDBCluster {
  return ctxpipe.node.findChild("DataPlane").node.findChild("Database").node
    .defaultChild as rds.CfnDBCluster
}

// Each test synthesizes the released construct and this construct. That CPU work can take more than the default 5 s on a busy runner.
describe("upgrade from the released construct", { timeout: 60_000 }, () => {
  it("replaces or deletes only the reviewed resources", () => {
    const found = new Set(CASES.flatMap((upgradeCase) => upgrade(upgradeCase)))

    expect([...found].sort()).toEqual(Object.keys(EXPECTED_REPLACEMENTS).sort())
    for (const [finding, reason] of Object.entries(EXPECTED_REPLACEMENTS))
      expect(reason.trim(), `the reason of ${finding}`).not.toBe("")
  })

  // A zone name from the Route 53 API ends in a dot.
  it.each([ZONE_NAME, `${ZONE_NAME}.`])(
    "keeps the certificate, the SES identity and the records of the zone path (zone %s)",
    (zoneName) => {
      // The released construct finds the zone name with a lookup at deploy
      // time; this construct takes it from the props. The value is the same.
      const lookedUp = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(lookedUp)
        if (!value || typeof value !== "object") return value
        const getAtt = (value as Record<string, unknown>)["Fn::GetAtt"]
        if (Array.isArray(getAtt) && getAtt[1] === "HostedZoneName")
          return ZONE_NAME
        return Object.fromEntries(
          Object.entries(value).map(([key, inner]) => [key, lookedUp(inner)]),
        )
      }
      const zonePath = new Set([
        "AWS::CertificateManager::Certificate",
        "AWS::SES::EmailIdentity",
        "AWS::Route53::RecordSet",
      ])
      const released = resources(
        (stack) => new ReleasedCtxPipe(stack, "CtxPipe", REQUIRED_PROPS.props),
      )
      const candidate = resources(
        (stack) =>
          new CtxPipe(
            stack,
            "CtxPipe",
            upgradedProps(stack, REQUIRED_PROPS.props, zoneName),
          ),
      )
      const kept = Object.entries(released).filter(([, resource]) =>
        zonePath.has(resource.Type),
      )

      // The certificate, the identity, the two alias records and three DKIM records.
      expect(kept).toHaveLength(7)
      for (const [logicalId, resource] of kept)
        expect(candidate[logicalId], logicalId).toEqual(lookedUp(resource))
    },
  )

  it("finds a changed logical id of a resource that holds data", () => {
    const found = upgrade(REQUIRED_PROPS, (ctxpipe) =>
      auroraCluster(ctxpipe).overrideLogicalId("RenamedDatabase"),
    )

    expect(found).toContain(
      "CtxPipeDataPlaneDatabaseF6608C64 (AWS::RDS::DBCluster) is deleted",
    )
  })

  it("finds a changed property that replaces a resource that holds data, and the resources that refer to it", () => {
    const found = upgrade(REQUIRED_PROPS, (ctxpipe) => {
      auroraCluster(ctxpipe).masterUsername = "renamed"
    })

    expect(unreviewed(found)).toEqual([
      "CtxPipeDataPlaneDatabaseF6608C64 (AWS::RDS::DBCluster) is replaced: MasterUsername",
      "CtxPipeDataPlaneDatabasewriter466CBE0A (AWS::RDS::DBInstance) is replaced: DBClusterIdentifier",
    ])
  })

  it("finds a resource that holds data and refers to a resource that is replaced under the same logical id", () => {
    const found = upgrade(REQUIRED_PROPS, (ctxpipe) => {
      const subnetGroup = ctxpipe.node
        .findChild("DataPlane")
        .node.findChild("Database")
        .node.findChild("Subnets").node.defaultChild as rds.CfnDBSubnetGroup
      subnetGroup.dbSubnetGroupName = "renamed"
    })

    expect(unreviewed(found)).toEqual([
      "CtxPipeDataPlaneDatabaseF6608C64 (AWS::RDS::DBCluster) is replaced: DBSubnetGroupName",
      "CtxPipeDataPlaneDatabasewriter466CBE0A (AWS::RDS::DBInstance) is replaced: DBClusterIdentifier",
    ])
  })
})
