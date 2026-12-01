#!/usr/bin/env node
import { CtxPipe, type CtxPipeProps, type CtxPipeSize } from "@ctxpipe/aws-cdk"
import * as cdk from "aws-cdk-lib"

const app = new cdk.App()

const stackName =
  (app.node.tryGetContext("stackName") as string | undefined) ??
  "CtxpipeSelfHostE2E"

const ctx = (key: string): unknown => app.node.tryGetContext(key)
const sizeContext = ctx("size")
const size =
  typeof sizeContext === "string" && sizeContext.length > 0
    ? (sizeContext as CtxPipeSize)
    : undefined

const models = {
  fast: String(ctx("modelFast") ?? ""),
  medium: String(ctx("modelMedium") ?? ""),
  high: String(ctx("modelHigh") ?? ""),
  embedding: String(ctx("modelEmbedding") ?? ""),
  // Optional: the model that reads the images of the knowledge plane.
  vision:
    typeof ctx("modelVision") === "string"
      ? String(ctx("modelVision"))
      : undefined,
}
// Bedrock has no decision model for the knowledge plane, so the construct
// requires one: synth fails without it. The plane's decisions go to
// `decisionProvider`, with the key of the Secrets Manager secret
// `decisionApiKeySecretArn`.
const decisionProvider = ctx("decisionProvider")
const decisionModel: CtxPipeProps["decisionModel"] =
  typeof decisionProvider === "string" && decisionProvider.length > 0
    ? {
        provider: decisionProvider as NonNullable<
          CtxPipeProps["decisionModel"]
        >["provider"],
        apiKey: cdk.SecretValue.secretsManager(
          String(ctx("decisionApiKeySecretArn") ?? ""),
        ),
      }
    : undefined

/** `CtxPipe` is a construct; AWS resources must live under a {@link cdk.Stack}. */
const stack = new cdk.Stack(app, stackName, {
  stackName,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
})

// A version before 4.0.0 requires `orgSlug` and `customDomain.hostedZoneId`.
// 4.0.0 ignores both, and takes `customDomain.hostedZone`. The release test
// deploys such a version (npm `latest`) with this app.
const orgSlug = ctx("orgSlug")
const hostedZoneId = String(ctx("hostedZoneId") ?? "")
const ctxPipeProps: CtxPipeProps = {
  ...(typeof orgSlug === "string" ? { orgSlug } : {}),
  size,
  modelProvider: { kind: "bedrock", models },
  decisionModel,
  customDomain: {
    domainName: String(ctx("domainName") ?? ""),
    hostedZone: cdk.aws_route53.HostedZone.fromHostedZoneAttributes(
      stack,
      "HostedZone",
      { hostedZoneId, zoneName: String(ctx("hostedZoneName") ?? "") },
    ),
    // A spread, so that the 4.0.0 type allows this 3.x prop.
    ...{ hostedZoneId },
  },
}

new CtxPipe(stack, "CtxPipe", ctxPipeProps)

// Only for an older version whose pinned Aurora minor AWS no longer offers
// for a new cluster (3.2.0 pins 16.4): the engine version of the cluster, for
// example `16.13`. AWS upgrades such a minor in place on an existing cluster,
// so a stack of that version runs a newer minor today.
const auroraEngineVersion = ctx("auroraEngineVersion")
if (typeof auroraEngineVersion === "string" && auroraEngineVersion.length > 0)
  for (const node of stack.node.findAll())
    if (node instanceof cdk.aws_rds.CfnDBCluster)
      node.engineVersion = auroraEngineVersion
