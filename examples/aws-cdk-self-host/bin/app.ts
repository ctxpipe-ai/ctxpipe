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
// Bedrock has no decision model for the knowledge plane. With
// `decisionProvider`, the plane's decisions go to that provider, with the key
// of the Secrets Manager secret `decisionApiKeySecretArn`.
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

const ctxPipeProps: CtxPipeProps = {
  size,
  modelProvider: { kind: "bedrock", models },
  decisionModel,
  customDomain: {
    domainName: String(ctx("domainName") ?? ""),
    hostedZoneId: String(ctx("hostedZoneId") ?? ""),
  },
}

/** `CtxPipe` is a construct; AWS resources must live under a {@link cdk.Stack}. */
const stack = new cdk.Stack(app, stackName, {
  stackName,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
})

new CtxPipe(stack, "CtxPipe", ctxPipeProps)
